// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { LoopFile } from "@usine/config/loop";
import { DeclaredEffect, GITHUB_LABELS } from "@usine/core/effect";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { StreamName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { EffectApplications } from "@usine/engine/effects";
import { type RunEngine, Submission } from "@usine/engine/engine";
import { RunReader, type RunSnapshot } from "@usine/engine/run-reader";
import { GitHubApiError } from "@usine/github/github-app";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import { Effect, Layer, Option } from "effect";
import { RunGitHubChanges } from "../../src/operator/github-changes/github-changes.ts";
import { inlineFailures } from "../../src/operator/overview/effects.ts";
import { instanceWith, pongLoop } from "../plugins/support.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { testLoopEffects } from "../support/loop-labels.ts";
import { issueStream } from "../support/streams.ts";
import {
  config,
  gitHubFixture,
  LIVE_TEST_TIMEOUT,
  submission,
  waitFor,
  withLocalEngine,
} from "./support.ts";

const repository = RepositoryName.make("acme/demo");
const real = OutcomeName.make("real");
const noise = OutcomeName.make("noise");
const sentryItem = ItemKey.make(jsonKey(["sentry", "1"]));
const noIssue = "Outcome real labels the issue that this run opened, and the run reported none.";

const labels = (add: string, target: "item" | "opened_issue") =>
  DeclaredEffect.make({
    use: GITHUB_LABELS,
    on: ["outcome.real"],
    with: { add: [add], target },
  });
const openedIssue = labels("ready-for-agent", "opened_issue");

interface Scenario {
  readonly stream: StreamName;
  readonly itemKey: ItemKey;
  readonly effects: ReadonlyArray<DeclaredEffect>;
  readonly report: string;
  /** How many label writes GitHub refuses before it accepts one. */
  readonly refusals?: number;
}

/**
 * Runs `use` on the closed run of a loop whose agent ends with `scenario.report`, over the engine,
 * the worker scheduler and the harvest. `writes` collects the labels that GitHub accepted.
 */
const withClosedRun = <A, E, R>(
  scenario: Scenario,
  state: "Succeeded" | "Failed",
  use: (options: {
    readonly engine: RunEngine["Service"];
    readonly snapshot: RunSnapshot;
    readonly writes: ReadonlyArray<string>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const writes: Array<string> = [];
    let refusals = scenario.refusals ?? 0;
    const input = submission(1);
    const loop = LoopFile.make({
      ...pongLoop(scenario.stream),
      name: input.loop,
      outcomes: Option.some({
        real: { when: "You opened an issue for a defect.", charge: true },
        noise: { when: "Nothing needs to change.", charge: true },
      }),
      effects: scenario.effects,
    });
    const instance = LoadedInstance.make({
      ...(yield* instanceWith([loop])),
      config: yield* config,
    });
    const writer = Layer.succeed(GitHubItemWriter)({
      updateLabels: (on, item, { add }) =>
        Effect.suspend(() => {
          if (refusals > 0) {
            refusals--;
            return Effect.fail(
              GitHubApiError.make({
                operation: "update-item-labels",
                status: Option.some(422),
                message: "GitHub refused the label change",
              }),
            );
          }
          writes.push(`${on}#${item} +${add.join(" +")}`);
          return Effect.succeed([]);
        }),
    });
    return yield* withLocalEngine(
      {
        labels: testLoopEffects.pipe(Layer.provide([fixedInstanceLayer(instance), writer])),
        platform: Layer.merge(
          NodeServices.layer,
          gitHubFixture().pipe(Layer.provide(NodeServices.layer)),
        ),
        attemptRuntime: stubAttemptRuntime(new StubStorage(), () =>
          Effect.succeed(scenario.report),
        ),
      },
      ({ engine }) =>
        Effect.gen(function* () {
          const accepted = yield* engine.submit(
            Submission.make({ ...input, itemKey: scenario.itemKey }),
          );
          assert(accepted._tag === "Claimed");
          const snapshot = yield* waitFor(engine, accepted.runId, state);
          return yield* use({ engine, snapshot, writes });
        }),
    );
  });

const sentryRun = {
  stream: StreamName.make("sentry.issue"),
  itemKey: sentryItem,
  effects: [openedIssue],
};

/** Returns the label changes that the run page's data shows, with what each one changed. */
const shownChanges = Effect.fn("test.shownChanges")(function* ({ run }: RunSnapshot) {
  const view = yield* Effect.flatMap(RunGitHubChanges, (changes) => changes.read([], run.id)).pipe(
    Effect.provide(
      RunGitHubChanges.layer.pipe(Layer.provide([Layer.mock(GitHubItemHistory)({}), testAppLayer])),
    ),
  );
  return view.attempts.flatMap(({ changes }) =>
    changes.flatMap((change) =>
      change._tag === "LoopLabelsChanged"
        ? [{ target: change.target, added: change.added.map(({ name }) => name) }]
        : [],
    ),
  );
});

/** Returns the only attempt of a failed run with the label refusal that Needs attention shows. */
const refusal = Effect.fn("test.refusal")(function* ({ attempts }: RunSnapshot) {
  assert.strictEqual(attempts.length, 1);
  const [attempt] = attempts;
  assert(attempt !== undefined);
  const rows = yield* (yield* EffectApplications).failed([attempt.id]);
  return { attempt, message: inlineFailures(rows).labelChangeFailure?.message };
});

it.live(
  "labels the one issue that a Sentry run opened and records it as a fact",
  () =>
    withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\nOpened an issue.\n[usine:issue 7]" },
      "Succeeded",
      ({ snapshot, writes }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(writes, ["acme/demo#7 +ready-for-agent"]);
          const origin = yield* (yield* RunReader).issueOrigin(repository, 7);
          assert.deepStrictEqual(
            origin,
            Option.some({ runId: snapshot.run.id, itemKey: sentryItem }),
          );
          const shown = yield* shownChanges(snapshot);
          assert.deepStrictEqual(shown, [
            { target: "7", added: [GitHubLabelName.make("ready-for-agent")] },
          ]);
        }),
    ),
  LIVE_TEST_TIMEOUT,
);

it.live(
  "labels every issue that the run opened, not only the first",
  () =>
    withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\n[usine:issue 7]\n[usine:issue 10]" },
      "Succeeded",
      ({ snapshot, writes }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(writes, [
            "acme/demo#7 +ready-for-agent",
            "acme/demo#10 +ready-for-agent",
          ]);
          const shown = yield* shownChanges(snapshot);
          assert.deepStrictEqual(
            shown.map(({ target }) => target),
            ["7", "10"],
          );
        }),
    ),
  LIVE_TEST_TIMEOUT,
);

it.live(
  "fails instead of succeeding silently when the outcome needs an issue and the run reported none",
  () =>
    withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\nFound a defect." },
      "Failed",
      ({ engine, snapshot, writes }) =>
        Effect.gen(function* () {
          const { attempt, message } = yield* refusal(snapshot);
          assert.strictEqual(message, noIssue);
          assert.deepStrictEqual(
            Option.map(attempt.result, (result) => result.message),
            Option.some("[usine:outcome real]\nFound a defect."),
          );
          const again = yield* engine
            .pickOutcome(snapshot.run.id, attempt.id, real, Option.none())
            .pipe(Effect.flip);
          assert(again._tag === "OutcomeLabelsRefusedError");
          assert.include(again.message, noIssue);
          yield* engine.pickOutcome(snapshot.run.id, attempt.id, noise, Option.none());
          const picked = yield* engine.inspect(snapshot.run.id);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(writes, []);
        }),
    ),
  LIVE_TEST_TIMEOUT,
);

it.live(
  "labels the issue of the stored report when the operator picks the outcome after a refusal",
  () =>
    withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\n[usine:issue 7]", refusals: 1 },
      "Failed",
      ({ engine, snapshot, writes }) =>
        Effect.gen(function* () {
          const { attempt, message } = yield* refusal(snapshot);
          assert.strictEqual(message, "GitHub refused the label change");
          assert.deepStrictEqual(writes, []);
          yield* engine.pickOutcome(snapshot.run.id, attempt.id, real, Option.none());
          const picked = yield* engine.inspect(snapshot.run.id);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(writes, ["acme/demo#7 +ready-for-agent"]);
        }),
    ),
  LIVE_TEST_TIMEOUT,
);

it.live(
  "labels the follow-up issue and the triggering issue of a GitHub issue loop separately",
  () =>
    withClosedRun(
      {
        stream: issueStream.name,
        itemKey: gitHubItemKey(repository, 3),
        effects: [labels("done", "item"), openedIssue],
        report: "[usine:outcome real]\n[usine:issue 7]",
      },
      "Succeeded",
      ({ writes }) =>
        Effect.sync(() =>
          assert.deepStrictEqual(writes, ["acme/demo#3 +done", "acme/demo#7 +ready-for-agent"]),
        ),
    ),
  LIVE_TEST_TIMEOUT,
);
