import { assert, describe, it } from "@effect/vitest";
import { AgentFile } from "@usine/config/agent";
import { UsineConfig } from "@usine/config/factory";
import { InstancePath } from "@usine/config/file";
import { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { Harness } from "@usine/core/agent/brain";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { RunId } from "@usine/core/run";
import { Claimed, RunEngine, type Submission } from "@usine/engine/engine";
import { ItemProjection } from "@usine/engine/item-projection";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect, Layer, Result, Schema } from "effect";
import { evaluateItem, evaluateTriggerOnEach } from "../src/polling/loop-evaluation.ts";
import { resolveTriggerLoop } from "../src/trigger-submission.ts";

interface Item {
  readonly number: number;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: ReadonlyArray<string>;
}

const payload = ({ number, state, labels }: Item) => ({
  number,
  state,
  labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
});

/**
 * Opens a run for each of `items` that `trigger` matches through `evaluateItem`, and returns the
 * numbers of those items and of the items the preview's `evaluateTriggerOnEach` matches.
 */
const matchedItems = (trigger: string, items: ReadonlyArray<Item>) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeEffect(UsineConfig)({
      version: 1,
      repos: [{ name: "acme/demo" }],
    });
    const repository = config.repos[0] ?? assert.fail("missing repository");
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
    const instance = LoadedInstance.make({
      config,
      agents: [agent],
      invalidAgents: [],
      loops: [loop],
      quarantinedLoops: [],
      warnings: [],
    });
    const resolved = yield* resolveTriggerLoop(instance, loop);
    const submissions: Array<Submission> = [];
    const engine = Layer.succeed(RunEngine)({
      awaitingCi: Effect.succeed([]),
      settleCi: () => Effect.void,
      resolveFailure: () => Effect.void,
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
    for (const item of items) {
      const projection = yield* Schema.decodeEffect(ItemProjection)({
        repository: repository.name,
        source: "issue",
        number: item.number,
        itemKey: `acme/demo/${item.number}`,
        contentHash: String(item.number).padStart(64, "0"),
        payload: payload(item),
      });
      const cycle = yield* evaluateItem(repository, [resolved], {
        projection,
        cycleGeneration: CycleGeneration.make(0),
      }).pipe(Effect.provide(engine));
      assert.deepStrictEqual(cycle.failures, []);
    }
    const previewed = yield* evaluateTriggerOnEach(loop, repository, items.map(payload));
    return {
      opened: submissions.map(({ task }) => Number(task.replace(/\D/gu, ""))),
      previewed: items.flatMap((item, index) => {
        const result = previewed[index] ?? assert.fail("missing preview result");
        assert(Result.isSuccess(result));
        return result.success ? [item.number] : [];
      }),
    };
  }).pipe(Effect.provide(ConfigParser.layer.pipe(Layer.provideMerge(MarcbachmannCelLayer))));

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
});
