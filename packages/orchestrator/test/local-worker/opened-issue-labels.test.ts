// @module-tag git
// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { LoadedInstance } from "@usine/config/instance";
import { Event } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { stubAttemptRuntime, StubStorage } from "@usine/durable/testing";
import { EffectApplications } from "@usine/engine/effects";
import { type RunEngine, Submission } from "@usine/engine/engine";
import { RunReader, type RunSnapshot } from "@usine/engine/run-reader";
import { GitHubApiError } from "@usine/github/github-app";
import { gitHubItemKey } from "@usine/github/item";
import { GitHubItemHistory } from "@usine/github/item-history";
import { GitHubItemWriter } from "@usine/github/item-writer";
import sentry from "@usine/plugin-sentry";
import { Effect, Layer, Option } from "effect";
import { RunGitHubChanges } from "../../src/operator/github-changes/github-changes.ts";
import { inlineFailures } from "../../src/operator/overview/effects.ts";
import { instanceWith } from "../plugins/support.ts";
import { fixedInstanceLayer } from "../support/current-instance.ts";
import { testAppLayer } from "../support/github-app.ts";
import { parsedLoop, testLoopEffects } from "../support/loop-labels.ts";
import { sentryIssue } from "../support/sentry.ts";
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
const sentryItem = ItemKey.make(jsonKey(["sentry", "acme", "1"]));
const noIssue = "Outcome real labels the issue that this run opened, and the run reported none.";

const openedIssue =
  "{ use: github.labels, on: [outcome.real], with: { target: opened_issue, add: [ready-for-agent] } }";

/** The source of a loop with the outcomes `real` and `noise`. `trigger` sets its stream. */
const loopSource = (trigger: string, effects: ReadonlyArray<string>) => `---
${trigger}
agent: responder
outcomes:
  real: { when: You opened an issue for a defect. }
  noise: { when: Nothing needs to change. }
effects: [${effects.join(", ")}]
---
Triage {{ item.title }}.`;

/**
 * Models how public reports say that GitHub adds a label that the repository lacks: a token that
 * can write issues creates it, and a token that can write only pull requests gets a 422. GitHub's
 * reference documents neither case.
 */
const fakeGitHub = (token: "issues" | "pull_requests", labels: ReadonlyArray<string>) => {
  const repositoryLabels = new Set(labels);
  const writes: Array<string> = [];
  const writer = Layer.succeed(GitHubItemWriter)({
    updateLabels: (on, item, { add }) =>
      Effect.suspend(() => {
        if (token === "pull_requests" && add.some((name) => !repositoryLabels.has(name)))
          return Effect.fail(
            GitHubApiError.make({
              operation: "update-item-labels",
              status: Option.some(422),
              message: "GitHub refused the label change",
            }),
          );
        for (const name of add) repositoryLabels.add(name);
        writes.push(`${on}#${item} +${add.join(" +")}`);
        return Effect.succeed(add);
      }),
  });
  return { writer, writes, repositoryLabels };
};

interface Scenario {
  readonly submission: Submission;
  readonly loop: string;
  readonly report: string;
  readonly github?: ReturnType<typeof fakeGitHub>;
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
    const { writer, writes } = scenario.github ?? fakeGitHub("issues", ["ready-for-agent", "done"]);
    const loop = yield* parsedLoop(scenario.submission.loop, scenario.loop);
    const instance = LoadedInstance.make({
      ...(yield* instanceWith([loop])),
      config: yield* config,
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
          const accepted = yield* engine.submit(scenario.submission);
          assert(accepted._tag === "Claimed");
          const snapshot = yield* waitFor(engine, accepted.runId, state);
          return yield* use({ engine, snapshot, writes });
        }),
    );
  });

const { permalink, ...issue } = sentryIssue();
const sentrySubmission = submission(1);
const sentryRun = {
  submission: Submission.make({
    ...sentrySubmission,
    source: Option.some(sentry.name),
    itemKey: sentryItem,
    event: Event.make({
      ...sentrySubmission.event,
      payload: { ...issue, url: permalink, episode: 0 },
    }),
  }),
  loop: loopSource(`trigger: { on: sentry.issue, if: 'true' }\nrepository: ${repository}`, [
    openedIssue,
  ]),
};

/** Returns the label changes that the run page's data shows, with what each one changed. */
const shownChanges = Effect.fn("test.shownChanges")(function* ({ run }: RunSnapshot) {
  const view = yield* Effect.flatMap(RunGitHubChanges, (changes) => changes.read([], run.id)).pipe(
    Effect.provide(
      RunGitHubChanges.layer.pipe(
        Layer.provide([
          Layer.mock(GitHubItemHistory)({ writerChanges: () => Effect.succeed([]) }),
          testAppLayer,
        ]),
      ),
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
  "leaves a label that the repository doesn't have to GitHub, which creates it",
  () => {
    const github = fakeGitHub("issues", []);
    return withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\n[usine:issue 7]", github },
      "Succeeded",
      ({ writes }) =>
        Effect.sync(() => {
          assert.deepStrictEqual(writes, ["acme/demo#7 +ready-for-agent"]);
          assert.deepStrictEqual([...github.repositoryLabels], ["ready-for-agent"]);
        }),
    );
  },
  LIVE_TEST_TIMEOUT,
);

it.live(
  "labels the issue of the stored report when the operator picks the outcome after a refusal",
  () => {
    const github = fakeGitHub("pull_requests", []);
    return withClosedRun(
      { ...sentryRun, report: "[usine:outcome real]\n[usine:issue 7]", github },
      "Failed",
      ({ engine, snapshot, writes }) =>
        Effect.gen(function* () {
          const { attempt, message } = yield* refusal(snapshot);
          assert.strictEqual(message, "GitHub refused the label change");
          assert.deepStrictEqual(writes, []);
          github.repositoryLabels.add("ready-for-agent");
          yield* engine.pickOutcome(snapshot.run.id, attempt.id, real, Option.none());
          const picked = yield* engine.inspect(snapshot.run.id);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(writes, ["acme/demo#7 +ready-for-agent"]);
        }),
    );
  },
  LIVE_TEST_TIMEOUT,
);

it.live(
  "labels the follow-up issue and the triggering issue of a GitHub issue loop separately",
  () =>
    withClosedRun(
      {
        submission: Submission.make({ ...submission(3), itemKey: gitHubItemKey(repository, 3) }),
        loop: loopSource("trigger: { on: github.issue, if: 'true' }", [
          "{ use: github.labels, on: [outcome.real], with: { add: [done] } }",
          openedIssue,
        ]),
        report: "[usine:outcome real]\n[usine:issue 7]",
      },
      "Succeeded",
      ({ snapshot, writes }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(writes, ["acme/demo#3 +done", "acme/demo#7 +ready-for-agent"]);
          const shown = yield* shownChanges(snapshot);
          assert.deepStrictEqual(
            shown.map(({ target }) => target),
            [gitHubItemKey(repository, 3), "7"],
          );
          const saved = yield* (yield* EffectApplications).history(
            snapshot.attempts.map(({ id }) => id),
          );
          assert.deepStrictEqual(
            saved.map(({ targetJson }) =>
              Option.map(targetJson, ({ key, stream }) => ({ key, stream })),
            ),
            [3, 7].map((number) =>
              Option.some({ key: gitHubItemKey(repository, number), stream: issueStream.name }),
            ),
          );
        }),
    ),
  LIVE_TEST_TIMEOUT,
);
