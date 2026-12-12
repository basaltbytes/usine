import { numberIn, labelApply } from "./label-writer.ts";
import { assert, describe, it } from "@effect/vitest";
import {
  CiLabelMutation,
  CiMissingLoopLabels,
  CiPolicy,
  PullRequestNotFound,
} from "@usine/core/ci";
import { Event } from "@usine/core/event";
import { PullRequestNumber } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import {
  LoopGreenLabels,
  LoopLabelChange,
  LoopName,
  LoopOutcome,
  OutcomeName,
} from "@usine/core/loop";
import { CommitSha } from "@usine/core/repository";
import { PullRequest, StepResult } from "@usine/core/step/result";
import { Effect, Layer, Option, Ref } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { Submission } from "../src/engine/submission.ts";
import { LoopLabelWriter } from "../src/loop-labels/loop-labels.ts";
import {
  type AttemptPlan,
  conditionLayer,
  engineLayer,
  executorLayer,
  stillMatches,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const label = GitHubLabelName.make;
const START = CommitSha.make("a".repeat(40));
const PUSHED = CommitSha.make("b".repeat(40));
const policy = CiPolicy.make({ fixLoop: LoopName.make("fix"), timeoutSeconds: 3600 });
const nothingToFix = LoopOutcome.make({
  when: "CI has nothing to fix.",
  add: [label("ready-for-review")],
});

/** The Loop's labels for a passed CI: one change on the Run's item and one on the pull request. */
const green = LoopGreenLabels.make({
  remove: [label("agent-in-progress")],
  pullRequest: Option.some(LoopLabelChange.make({ add: [label("ready-for-review")] })),
});

/** Returns the result of an Attempt that reports `message` and pushed pull request 815 at `head`. */
const atHead = (message: string, head: CommitSha) =>
  StepResult.make({
    message,
    facts: [
      PullRequest.make({
        number: 815,
        url: new URL("https://github.com/basaltbytes/usine/pull/815"),
        head: Option.some(head),
      }),
    ],
  });

/** Returns a Submission of a Loop with a CI policy for GitHub item `number`, started at `head`. */
const ciSubmission = (number: number, head: Option.Option<CommitSha>) => {
  const submitted = submission({
    number: 1,
    item: jsonKey(["github", "basaltbytes/usine", number]),
  });
  return Submission.make({
    ...submitted,
    event: Event.make({
      ...submitted.event,
      payload: Option.match(head, {
        onNone: () => ({ number }),
        onSome: (headRefOid) => ({ number, headRefOid }),
      }),
    }),
    ciPolicy: Option.some(policy),
  });
};

/**
 * Runs `test` on an engine whose one Attempt ends with `result` and whose Loop declares `green`
 * and `outcomes`, or isn't configured when `configured` is `unconfigured`. Each label change that
 * usine applies is appended to the log.
 */
const run = <A, E>(
  result: StepResult,
  outcomes: Option.Option<Record<string, LoopOutcome>>,
  test: (log: Ref.Ref<ReadonlyArray<LoopLabelChange>>) => Effect.Effect<A, E, RunEngine>,
  configured: "configured" | "unconfigured" = "configured",
) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([Effect.succeed(result)]);
      const writer = Layer.succeed(LoopLabelWriter)({
        declared: () => Effect.succeedNone,
        outcomes: () => Effect.succeed(outcomes),
        onGreen: () =>
          configured === "configured" ? Effect.succeedSome(green) : Effect.succeedNone,
        numberIn,
        apply: labelApply((_repository, _item, change) =>
          Ref.update(log, (changes) => [...changes, change]),
        ),
      });
      return yield* test(log).pipe(
        Effect.provide(
          engineLayer(directory, executorLayer(plans), conditionLayer(stillMatches), writer),
        ),
      );
    }),
  );

describe("CI on the head that an Attempt pushed", () => {
  it.live(
    "waits on a new head with the inherited labels, then the Loop's, and ignores an outcome marker",
    () =>
      run(
        atHead("[usine:outcome nothing-to-fix]\nPushed a fix.", PUSHED),
        Option.some({ "nothing-to-fix": nothingToFix }),
        (log) =>
          Effect.gen(function* () {
            const engine = yield* RunEngine;
            const inherited = CiLabelMutation.make({
              item: PullRequestNumber.make(3),
              add: [label("tested")],
              remove: [],
            });
            const claimed = yield* engine.submit(
              Submission.make({ ...ciSubmission(815, Option.some(START)), ciOnGreen: [inherited] }),
            );
            assert(claimed._tag === "Claimed");
            const waiting = yield* waitFor(
              engine,
              claimed.runId,
              ({ run }) => run.state._tag === "AwaitingCi",
            );
            assert(waiting.run.state._tag === "AwaitingCi");
            const { handoff } = waiting.run.state;
            assert.strictEqual(handoff.head, PUSHED);
            assert.strictEqual(handoff.loopLabels, "recorded");
            assert.deepStrictEqual(handoff.onGreen, [
              inherited,
              CiLabelMutation.make({
                item: PullRequestNumber.make(815),
                add: [],
                remove: [label("agent-in-progress")],
              }),
              CiLabelMutation.make({
                item: PullRequestNumber.make(815),
                add: [label("ready-for-review")],
                remove: [],
              }),
            ]);
            const applied = yield* Ref.get(log);
            assert.deepStrictEqual(applied, []);
            assert.deepStrictEqual(
              Option.flatMap(waiting.step.result, ({ outcome }) => outcome),
              Option.none(),
            );
          }),
      ),
  );

  it.live("records the issue's and the pull request's changes for an issue loop", () =>
    run(atHead("Opened a pull request.", PUSHED), Option.none(), () =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const claimed = yield* engine.submit(ciSubmission(12, Option.none()));
        assert(claimed._tag === "Claimed");
        const waiting = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "AwaitingCi",
        );
        assert(waiting.run.state._tag === "AwaitingCi");
        assert.deepStrictEqual(waiting.run.state.handoff.onGreen, [
          CiLabelMutation.make({
            item: PullRequestNumber.make(12),
            add: [],
            remove: [label("agent-in-progress")],
          }),
          CiLabelMutation.make({
            item: PullRequestNumber.make(815),
            add: [label("ready-for-review")],
            remove: [],
          }),
        ]);
      }),
    ),
  );

  it.live("records that the Loop's labels are missing when the Loop isn't configured", () =>
    run(
      atHead("Pushed a fix.", PUSHED),
      Option.none(),
      () =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const inherited = CiLabelMutation.make({
            item: PullRequestNumber.make(3),
            add: [label("tested")],
            remove: [],
          });
          const claimed = yield* engine.submit(
            Submission.make({ ...ciSubmission(815, Option.some(START)), ciOnGreen: [inherited] }),
          );
          assert(claimed._tag === "Claimed");
          const waiting = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "AwaitingCi",
          );
          assert(waiting.run.state._tag === "AwaitingCi");
          assert.strictEqual(waiting.run.state.handoff.loopLabels, "unconfigured");
          assert.deepStrictEqual(waiting.run.state.handoff.onGreen, [inherited]);
        }),
      "unconfigured",
    ),
  );

  it.live.each([{ reason: "unconfigured" as const }, { reason: "unrecorded" as const }])(
    "keeps a fix's inherited labels missing when its source wait lacked them ($reason)",
    ({ reason }) =>
      run(atHead("Pushed a fix.", PUSHED), Option.none(), () =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const development = LoopName.make("development");
          const claimed = yield* engine.submit(
            Submission.make({
              ...ciSubmission(815, Option.some(START)),
              ciInheritedMissingLabels: Option.some(
                CiMissingLoopLabels.make({ loop: development, reason }),
              ),
            }),
          );
          assert(claimed._tag === "Claimed");
          const waiting = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "AwaitingCi",
          );
          assert(waiting.run.state._tag === "AwaitingCi");
          const { handoff } = waiting.run.state;
          assert.strictEqual(handoff.loopLabels, reason);
          assert.deepStrictEqual(handoff.missingLabelsOf, Option.some(development));
          assert.strictEqual(handoff.onGreen.length, 2);
        }),
      ),
  );

  it.live(
    "picks the only outcome of a Loop without a CI policy from an unmarked report at the same head",
    () =>
      run(
        atHead("Reviewed the pull request.", START),
        Option.some({ "nothing-to-fix": nothingToFix }),
        (log) =>
          Effect.gen(function* () {
            const engine = yield* RunEngine;
            const claimed = yield* engine.submit(
              Submission.make({
                ...ciSubmission(815, Option.some(START)),
                ciPolicy: Option.none(),
              }),
            );
            assert(claimed._tag === "Claimed");
            const finished = yield* waitFor(
              engine,
              claimed.runId,
              ({ run }) => run.state._tag === "Succeeded" || run.state._tag === "Failed",
            );
            assert.strictEqual(finished.run.state._tag, "Succeeded");
            assert.deepStrictEqual(
              Option.flatMap(finished.step.result, ({ outcome }) => outcome),
              Option.some(OutcomeName.make("nothing-to-fix")),
            );
            assert.deepStrictEqual(
              (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
              [{ add: nothingToFix.add, remove: [] }],
            );
          }),
      ),
  );

  it.live.each([
    { checkout: "on the pull request's branch", result: atHead("unused", START) },
    {
      checkout: "detached and unchanged",
      result: StepResult.make({
        message: "unused",
        facts: [],
        unverifiedHandoff: Option.some(
          PullRequestNotFound.make({ branch: Option.none(), head: START }),
        ),
      }),
    },
  ])(
    "applies the marked outcome without a CI wait when the head didn't move ($checkout)",
    ({ result }) =>
      run(
        StepResult.make({ ...result, message: "[usine:outcome nothing-to-fix]\nCI is green." }),
        Option.some({ "nothing-to-fix": nothingToFix }),
        (log) =>
          Effect.gen(function* () {
            const engine = yield* RunEngine;
            const claimed = yield* engine.submit(ciSubmission(815, Option.some(START)));
            assert(claimed._tag === "Claimed");
            const finished = yield* waitFor(
              engine,
              claimed.runId,
              ({ run }) => run.state._tag === "Succeeded",
            );
            assert.deepStrictEqual(
              Option.flatMap(finished.step.result, ({ outcome }) => outcome),
              Option.some(OutcomeName.make("nothing-to-fix")),
            );
            assert.deepStrictEqual(
              (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
              [{ add: nothingToFix.add, remove: [] }],
            );
          }),
      ),
  );

  it.live.each([
    {
      loop: "whose only outcome the report doesn't name",
      outcomes: Option.some({ "nothing-to-fix": nothingToFix }),
      detail: "[usine:outcome nothing-to-fix]",
      pickable: Option.some([OutcomeName.make("nothing-to-fix")] as const),
    },
    {
      loop: "without outcomes",
      outcomes: Option.none(),
      detail: "declares no outcome",
      pickable: Option.none<readonly [OutcomeName]>(),
    },
  ])(
    "fails an Attempt that pushed no commit and ended without an outcome, on a Loop $loop",
    ({ outcomes, detail, pickable }) =>
      run(atHead("CI looks fine.", START), outcomes, (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(ciSubmission(815, Option.some(START)));
          assert(claimed._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          assert(failed.run.state._tag === "Failed");
          assert.deepStrictEqual(failed.run.state.pickableOutcomes, pickable);
          const outcome = Option.getOrNull(failed.attempts[0]?.outcome ?? Option.none());
          assert(outcome?._tag === "Failed" && outcome.failure._tag === "AgentFailure");
          assert.include(outcome.failure.message, `The attempt pushed no commit`);
          assert.include(outcome.failure.message, START);
          assert.include(outcome.failure.message, detail);
          const applied = yield* Ref.get(log);
          assert.deepStrictEqual(applied, []);
        }),
      ),
  );
});
