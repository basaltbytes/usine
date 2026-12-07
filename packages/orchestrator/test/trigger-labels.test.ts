import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { Harness } from "@usine/core/agent/brain";
import { jsonKey } from "@usine/core/json-key";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { RunId } from "@usine/core/run";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { ItemProjection } from "@usine/engine/item-projection";
import { ExpressionEngine } from "@usine/expression/expression-engine";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import {
  EntityTag,
  GitHubPolling,
  PollCursor,
  RepositoryLabelCatalog,
  RepositoryNotModified,
} from "@usine/github/polling";
import { Effect, Layer, Option, Result, Schema } from "effect";
import type { LoopEvaluationFailure } from "../src/polling/evaluation-failures.ts";
import {
  evaluateItem,
  evaluateTrigger,
  evaluateTriggerOnEach,
} from "../src/polling/loop-evaluation.ts";
import { PollingTriggers } from "../src/polling-triggers.ts";
import { boardRepository, resolveTriggerLoop } from "../src/trigger-submission.ts";
import {
  memoryCursorStore,
  pollingTestLayer,
  repositoryLabelProjectionReaderLayer,
  unmovedBaseRefHead,
} from "./support/polling.ts";
import { appIdentityKind } from "./support/github-app.ts";

interface Item {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  /** The item's label names, or `invalid` for labels that don't decode. */
  readonly labels: ReadonlyArray<string> | "invalid";
}

// Each label carries a label event, so an `if:` can read `item.labelEvents` for its labels only.
const payload = ({ number, state, labels }: Item) =>
  labels === "invalid"
    ? { number, state, labels: { totalCount: 1, nodes: [{ name: " padded " }] }, labelEvents: {} }
    : {
        number,
        state,
        labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
        labelEvents: Object.fromEntries(
          labels.map((name) => [name, { actor: null, createdAt: "2026-12-01T10:00:00Z" }]),
        ),
      };

/**
 * Parses an issue Loop named `develop` with `trigger` and returns an instance that runs it on a
 * repository whose Board has the lanes "Ready", for the label `ready`, and "Doing", for `doing`.
 */
const instanceWith = (trigger: string) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [
        {
          name: "acme/demo",
          lanes: [
            { name: "Ready", sources: [{ label: "ready" }] },
            { name: "Doing", sources: [{ label: "doing" }] },
          ],
        },
      ],
    });
    const parser = yield* ConfigParser;
    const loop = yield* parser.parseLoopFile(
      InstancePath.make("loops/develop.md"),
      `---\ntrigger:\n  on: issue\n${trigger}agent: developer\n---\nImplement issue {{ item.number }}.`,
    );
    const agent = yield* Schema.decodeEffect(AgentFile)({
      name: "developer",
      harness: Harness.make("codex"),
      model: "gpt-5.6-sol",
      effort: "high",
      persona: "Implement the issue.",
    });
    return LoadedInstance.make({
      config,
      agents: [agent],
      invalidAgents: [],
      loops: [loop],
      quarantinedLoops: [],
      warnings: [],
    });
  }).pipe(Effect.provide(ConfigParser.layer.pipe(Layer.provideMerge(MarcbachmannCelLayer))));

const ConditionContext = Schema.Struct({ item: Schema.Struct({ number: Schema.Int }) });

/**
 * Runs `evaluateItem` on each of `items` against an issue Loop with `trigger`, and returns the
 * numbers of the items it opened a run for, the lane of each of those runs, its evaluation failures, each item's `evaluateTrigger`
 * verdict, the preview's `evaluateTriggerOnEach` results, and the numbers of the items on which
 * the preview evaluated `if:`.
 */
const evaluated = (trigger: string, items: ReadonlyArray<Item>) =>
  Effect.gen(function* () {
    const instance = yield* instanceWith(trigger);
    const repository = instance.config.repos[0] ?? assert.fail("missing repository");
    const loop = instance.loops[0] ?? assert.fail("missing loop");
    const resolved = yield* resolveTriggerLoop(instance, loop);
    const submissions: Array<Submission> = [];
    const engine = Layer.succeed(RunEngine)({
      awaitingCi: Effect.succeed([]),
      settleCi: () => Effect.void,
      resolveFailure: () => Effect.void,
      pickOutcome: () => Effect.void,
      intervene: () => Effect.void,
      approve: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
      discardLeftovers: () => Effect.die("unused"),
      inspect: () => Effect.die("unused"),
      reconcile: Effect.die("unused"),
      admitCiFixes: Effect.die("unused"),
      drain: Effect.void,
      waitForUpgrade: () => Effect.void,
      cancelUpgrade: Effect.void,
      upgradeDrain: Effect.succeedNone,
      capacityWaits: Effect.succeed([]),
      retry: () => Effect.die("unused"),
      runAgain: () => Effect.die("unused"),
      revoke: () => Effect.succeed([]),
      transcript: () => Effect.die("unused"),
      submit: (submission) =>
        Effect.sync(() => {
          submissions.push(submission);
          return Claimed.make({
            eventId: submission.event.id,
            runId: RunId.make(submission.event.id),
          });
        }),
    });
    const failures: Array<LoopEvaluationFailure> = [];
    const verdicts: Array<string> = [];
    for (const item of items) {
      const projection = yield* Schema.decodeEffect(ItemProjection)({
        repository: repository.name,
        source: "issue",
        number: item.number,
        itemKey: `acme/demo/${item.number}`,
        contentHash: String(item.number).padStart(64, "0"),
        payload: payload(item),
      });
      const cycle = yield* evaluateItem(
        repository,
        boardRepository(instance.config, repository.name),
        [resolved],
        { projection, cycleGeneration: CycleGeneration.make(0) },
      ).pipe(Effect.provide([engine, appIdentityKind]));
      failures.push(...cycle.failures);
      const verdict = yield* Effect.result(evaluateTrigger(loop, repository, payload(item)));
      verdicts.push(Result.isSuccess(verdict) ? verdict.success : verdict.failure._tag);
    }
    const expressions = yield* ExpressionEngine;
    const conditionContexts: Array<Schema.JsonObject> = [];
    const previewed = yield* evaluateTriggerOnEach(loop, repository, items.map(payload)).pipe(
      Effect.provideService(ExpressionEngine, {
        ...expressions,
        evaluateBooleanEach: (source, environment, contexts) => {
          conditionContexts.push(...contexts);
          return expressions.evaluateBooleanEach(source, environment, contexts);
        },
      }),
    );
    return {
      opened: submissions.map(({ task }) => Number(task.replace(/\D/gu, ""))),
      lanes: submissions.map(({ lane }) => Option.getOrNull(lane)),
      failures,
      verdicts,
      previewed,
      previewConditionItems: yield* Effect.forEach(conditionContexts, (context) =>
        Schema.decodeUnknownEffect(ConditionContext)(context).pipe(
          Effect.map(({ item }) => item.number),
        ),
      ),
    };
  }).pipe(
    Effect.provide(
      Layer.merge(
        ConfigParser.layer.pipe(Layer.provideMerge(MarcbachmannCelLayer)),
        repositoryLabelProjectionReaderLayer,
      ),
    ),
  );

/**
 * Returns the numbers of the `items` that `trigger` opens runs for and of the items the preview
 * matches, after checking that no item failed to evaluate.
 */
const matchedItems = (trigger: string, items: ReadonlyArray<Item>) =>
  Effect.gen(function* () {
    const { opened, failures, previewed } = yield* evaluated(trigger, items);
    assert.deepStrictEqual(failures, []);
    return {
      opened,
      previewed: items.flatMap((item, index) => {
        const result = previewed[index] ?? assert.fail("missing preview result");
        assert(Result.isSuccess(result));
        return result.success ? [item.number] : [];
      }),
    };
  });

describe("trigger labels", () => {
  it.effect.each([
    {
      name: "label without if",
      trigger: "  label: a\n",
      items: [
        { number: 1, state: "OPEN", labels: ["a"] },
        { number: 2, state: "OPEN", labels: [] },
        { number: 3, state: "OPEN", labels: ["b"] },
      ],
      matched: [1],
    },
    {
      name: "a label list matches any of its labels",
      trigger: "  label: [a, b]\n",
      items: [
        { number: 1, state: "OPEN", labels: ["b"] },
        { number: 2, state: "OPEN", labels: ["c"] },
      ],
      matched: [1],
    },
    {
      name: "without stops the match",
      trigger: "  label: a\n  without: [c]\n",
      items: [
        { number: 1, state: "OPEN", labels: ["a", "c"] },
        { number: 2, state: "OPEN", labels: ["a", "d"] },
      ],
      matched: [2],
    },
    {
      name: "labels compare ignoring case",
      trigger: "  label: A\n  without: [C]\n",
      items: [
        { number: 1, state: "OPEN", labels: ["a"] },
        { number: 2, state: "OPEN", labels: ["a", "c"] },
      ],
      matched: [1],
    },
    {
      name: "labels on the item compare ignoring case",
      trigger: "  label: ready-for-review\n  without: [blocked]\n",
      items: [
        { number: 1, state: "OPEN", labels: ["Ready-For-Review"] },
        { number: 2, state: "OPEN", labels: ["Ready-For-Review", "Blocked"] },
      ],
      matched: [1],
    },
    {
      name: "results keep the item order when unlabelled items come between labelled ones",
      trigger: "  label: a\n  if: 'item.state == \"OPEN\"'\n",
      items: [
        { number: 1, state: "OPEN", labels: [] },
        { number: 2, state: "OPEN", labels: ["a"] },
        { number: 3, state: "CLOSED", labels: [] },
        { number: 4, state: "CLOSED", labels: ["a"] },
        { number: 5, state: "OPEN", labels: ["b"] },
        { number: 6, state: "OPEN", labels: ["a"] },
      ],
      matched: [2, 6],
    },
    {
      name: "if is not evaluated on an item without the label",
      // Reading a missing map key fails, so this `if:` fails on every item without label `a`.
      trigger: '  label: a\n  if: \'item.labelEvents["a"].createdAt != ""\'\n',
      items: [
        { number: 1, state: "OPEN", labels: [] },
        { number: 2, state: "OPEN", labels: ["a"] },
        { number: 3, state: "OPEN", labels: ["b"] },
      ],
      matched: [2],
    },
    {
      name: "label, without, and if must all hold",
      trigger: "  label: a\n  without: [c]\n  if: 'item.state == \"OPEN\"'\n",
      items: [
        { number: 1, state: "OPEN", labels: ["a"] },
        { number: 2, state: "CLOSED", labels: ["a"] },
        { number: 3, state: "OPEN", labels: ["a", "c"] },
        { number: 4, state: "OPEN", labels: ["b"] },
      ],
      matched: [1],
    },
    {
      name: "an if that reads labels behaves as before",
      trigger:
        '  if: \'item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "a")\'\n',
      items: [
        { number: 1, state: "OPEN", labels: ["a"] },
        { number: 2, state: "OPEN", labels: ["A"] },
        { number: 3, state: "CLOSED", labels: ["a"] },
      ],
      matched: [1],
    },
  ] satisfies ReadonlyArray<{
    readonly name: string;
    readonly trigger: string;
    readonly items: ReadonlyArray<Item>;
    readonly matched: ReadonlyArray<number>;
  }>)("$name, in runs and in the preview", ({ trigger, items, matched }) =>
    Effect.gen(function* () {
      const { opened, previewed } = yield* matchedItems(trigger, items);
      assert.deepStrictEqual(opened, matched);
      assert.deepStrictEqual(previewed, matched);
    }),
  );

  it.effect("submits each run with the lane that has one of the item's labels", () =>
    Effect.gen(function* () {
      const { opened, lanes } = yield* evaluated("  if: 'true'\n", [
        { number: 1, state: "OPEN", labels: ["bug", "Doing"] },
        { number: 2, state: "OPEN", labels: ["ready"] },
        { number: 3, state: "OPEN", labels: ["bug"] },
      ]);
      assert.deepStrictEqual(opened, [1, 2, 3]);
      // Label names match without regard to case; an item with no lane's label has no lane.
      assert.deepStrictEqual(lanes, ["Doing", "Ready", null]);
    }),
  );

  it.effect("reports which check rejected each item", () =>
    Effect.gen(function* () {
      const { verdicts } = yield* evaluated(
        "  label: a\n  without: [c]\n  if: 'item.state == \"OPEN\"'\n",
        [
          { number: 1, state: "OPEN", labels: ["b"] },
          { number: 2, state: "OPEN", labels: ["a", "c"] },
          { number: 3, state: "CLOSED", labels: ["a"] },
          { number: 4, state: "OPEN", labels: ["a"] },
        ],
      );
      assert.deepStrictEqual(verdicts, [
        "missing-label",
        "excluded-label",
        "condition-false",
        "matched",
      ]);
    }),
  );

  it.effect("evaluates the preview's if only on the items with the trigger's labels", () =>
    Effect.gen(function* () {
      const { previewConditionItems } = yield* evaluated(
        "  label: a\n  without: [c]\n  if: 'item.state == \"OPEN\"'\n",
        [
          { number: 1, state: "OPEN", labels: [] },
          { number: 2, state: "OPEN", labels: ["a"] },
          { number: 3, state: "OPEN", labels: ["a", "c"] },
          { number: 4, state: "CLOSED", labels: ["A"] },
        ],
      );
      assert.deepStrictEqual(previewConditionItems, [2, 4]);
    }),
  );

  it.effect("records a Loop failure for labels that don't decode instead of matching", () =>
    Effect.gen(function* () {
      const { opened, failures, previewed } = yield* evaluated(
        "  without: [c]\n  if: 'item.state == \"OPEN\"'\n",
        [
          { number: 1, state: "OPEN", labels: "invalid" },
          { number: 2, state: "OPEN", labels: [] },
        ],
      );
      assert.deepStrictEqual(opened, [2]);
      assert.deepStrictEqual(
        failures.map(({ stage, expression, errorTag }) => ({ stage, expression, errorTag })),
        [{ stage: "labels", expression: Option.none(), errorTag: "InvalidItemLabelsError" }],
      );
      const [invalid, valid] = previewed;
      assert(invalid !== undefined && Result.isFailure(invalid));
      assert.strictEqual(invalid.failure._tag, "InvalidItemLabelsError");
      assert.deepStrictEqual(valid, Result.succeed(true));
    }),
  );
});

describe("poll watch key", () => {
  it.effect(
    "re-polls from scratch when trigger labels change, and not for a trigger without them",
    () =>
      Effect.gen(function* () {
        const condition = 'item.state == "OPEN"';
        const conditionOnly = yield* instanceWith(`  if: '${condition}'\n`);
        const labelled = yield* instanceWith(`  label: a\n  if: '${condition}'\n`);
        const excluding = yield* instanceWith(
          `  label: a\n  without: [blocked]\n  if: '${condition}'\n`,
        );
        const cursors = memoryCursorStore();
        const seen: Array<Option.Option<EntityTag>> = [];
        const github: GitHubPolling["Service"] = {
          itemLabels: () => Effect.die("unused item labels"),
          baseRefHead: unmovedBaseRefHead,
          missingIssues: () => Effect.succeed([]),
          labels: () =>
            Effect.succeed(RepositoryLabelCatalog.make({ entityTag: Option.none(), labels: [] })),
          changes: (_repository, cursor) =>
            Effect.sync(() => {
              seen.push(cursor.entityTag);
              return RepositoryNotModified.make({
                cursor: PollCursor.make({
                  entityTag: Option.some(EntityTag.make(`W/"${seen.length}"`)),
                  watermark: cursor.watermark,
                }),
                nextPollAt: Option.none(),
              });
            }),
          snapshot: () => Effect.die("no changed item"),
        };
        yield* Effect.gen(function* () {
          const polling = yield* PollingTriggers;
          yield* polling.poll(conditionOnly);
          // A trigger without labels keeps the watch key written before `label` and `without`.
          const stored = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ watches: Schema.Array(Schema.String) }),
          )(cursors.stored.get("github-poll:acme/demo"));
          assert.deepStrictEqual(stored.watches, [jsonKey(["develop", "issue", condition])]);
          yield* polling.poll(conditionOnly);
          yield* polling.poll(labelled);
          yield* polling.poll(labelled);
          yield* polling.poll(excluding);
          yield* polling.poll(excluding);
        }).pipe(Effect.provide(pollingTestLayer(github, [], undefined, undefined, cursors.store)));
        assert.deepStrictEqual(seen, [
          Option.none(),
          Option.some(EntityTag.make('W/"1"')),
          // Adding `label` resets the cursor, so open items with the label are evaluated.
          Option.none(),
          Option.some(EntityTag.make('W/"3"')),
          // Changing only `without` resets it too, so open items it no longer excludes are evaluated.
          Option.none(),
          Option.some(EntityTag.make('W/"5"')),
        ]);
      }),
  );
});
