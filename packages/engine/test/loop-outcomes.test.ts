import { assert, describe, it } from "@effect/vitest";
import { OperatorLogin } from "@usine/core/operator";
import { jsonKey } from "@usine/core/json-key";
import { GitHubLabelName } from "@usine/core/label";
import { type LoopLabelChange, LoopOutcome, OutcomeName } from "@usine/core/loop";
import { Effect, Layer, Option, Ref, Result } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { decideOutcome } from "../src/engine/outcome.ts";
import { LoopLabelRecords, LoopLabelWriter } from "../src/loop-labels/loop-labels.ts";
import { LoopLabelWriteError } from "../src/loop-labels/model.ts";
import {
  type AttemptPlan,
  conditionLayer,
  engineLayer,
  executorLayer,
  stepResult,
  stillMatches,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

const label = GitHubLabelName.make;
const outcomes = {
  passed: LoopOutcome.make({
    when: "You posted the review and it has no blocking finding.",
    add: [label("ready-to-merge")],
    remove: [label("agent-review-findings")],
  }),
  findings: LoopOutcome.make({
    when: "You posted a review with at least one blocking finding.",
    add: [label("agent-review-findings")],
  }),
  "head-moved": LoopOutcome.make({
    when: "The pull request's head is no longer the commit you were asked to review.",
    add: [label("ready-for-review")],
  }),
};

const names = [
  OutcomeName.make("passed"),
  OutcomeName.make("findings"),
  OutcomeName.make("head-moved"),
] as const;

const githubItem = (number: number) => jsonKey(["github", "basaltbytes/usine", number]);

describe("decideOutcome", () => {
  it("picks the outcome that the report's marker names", () => {
    const decision = decideOutcome(outcomes, "[usine:outcome findings]\nTwo findings.");
    assert(Option.isSome(decision));
    assert.deepStrictEqual(decision.value.outcomes, names);
    assert(Result.isSuccess(decision.value.picked));
    assert.strictEqual(decision.value.picked.success.name, "findings");
    assert.strictEqual(decision.value.picked.success.by, "marker");
  });

  it("picks no outcome for a report without a marker and names the loop's outcomes", () => {
    const decision = decideOutcome(outcomes, "Posted the review.");
    assert(Option.isSome(decision) && Result.isFailure(decision.value.picked));
    assert.strictEqual(decision.value.picked.failure.reason, "unmarked");
    const { message } = decision.value.picked.failure.failure;
    assert.include(message, "passed, findings, and head-moved");
    assert.include(message, "[usine:outcome passed]");
  });

  it("picks no outcome for a name that the loop doesn't declare", () => {
    const decision = decideOutcome(outcomes, "[usine:outcome approved] Looks good.");
    assert(Option.isSome(decision) && Result.isFailure(decision.value.picked));
    assert.strictEqual(decision.value.picked.failure.reason, "undeclared");
    const { message } = decision.value.picked.failure.failure;
    assert.include(message, '"approved"');
    assert.include(message, "passed, findings, and head-moved");
  });

  it("picks a loop's only outcome without a marker", () => {
    const decision = decideOutcome({ done: LoopOutcome.make({ when: "Done." }) }, "Finished.");
    assert(Option.isSome(decision) && Result.isSuccess(decision.value.picked));
    assert.strictEqual(decision.value.picked.success.name, "done");
    assert.strictEqual(decision.value.picked.success.by, "only-outcome");
  });

  it("returns None for a loop without outcomes", () => {
    decideOutcome({}, "[usine:outcome passed]").pipe(Option.isNone, assert);
  });
});

/**
 * Returns the label writer of a Loop that declares `outcomes`, which appends each applied change to
 * `log` and fails the first `failures` writes.
 */
const writerLayer = (log: Ref.Ref<ReadonlyArray<LoopLabelChange>>, failures = 0) =>
  Layer.effect(
    LoopLabelWriter,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(failures);
      return LoopLabelWriter.of({
        declared: () => Effect.succeedNone,
        outcomes: () => Effect.succeedSome(outcomes),
        apply: (_repository, _item, change) =>
          Effect.gen(function* () {
            const fail = yield* Ref.modify(remaining, (left) => [left > 0, Math.max(0, left - 1)]);
            if (fail) return yield* LoopLabelWriteError.make({ message: "GitHub returned 502" });
            yield* Ref.update(log, (entries) => [...entries, change]);
          }),
      });
    }),
  );

const changeOf = (name: keyof typeof outcomes) => ({
  add: outcomes[name].add,
  remove: outcomes[name].remove,
});

const run = <A, E>(
  report: string,
  failures: number,
  test: (
    log: Ref.Ref<ReadonlyArray<LoopLabelChange>>,
  ) => Effect.Effect<A, E, RunEngine | LoopLabelRecords>,
) =>
  withInstance((directory) =>
    Effect.gen(function* () {
      const log = yield* Ref.make<ReadonlyArray<LoopLabelChange>>([]);
      const plans = yield* Ref.make<ReadonlyArray<AttemptPlan>>([
        Effect.succeed(stepResult(report)),
      ]);
      return yield* test(log).pipe(
        Effect.provide(
          engineLayer(
            directory,
            executorLayer(plans),
            conditionLayer(stillMatches),
            writerLayer(log, failures),
          ),
        ),
      );
    }),
  );

describe("Outcomes that a Loop declares", () => {
  it.live("applies the labels of the report's outcome and succeeds with it", () =>
    run("[usine:outcome findings]\nPosted a review with two blocking findings.", 0, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const records = yield* LoopLabelRecords;
        const claimed = yield* engine.submit(submission({ number: 1, item: githubItem(7) }));
        assert(claimed._tag === "Claimed");
        const finished = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "Succeeded",
        );
        const changes = yield* Ref.get(log);
        assert.deepStrictEqual(
          changes.map(({ add, remove }) => ({ add, remove })),
          [changeOf("findings")],
        );
        assert.deepStrictEqual(
          Option.flatMap(finished.step.result, ({ outcome }) => outcome),
          Option.some(OutcomeName.make("findings")),
        );
        const [attempt] = finished.attempts;
        assert(attempt !== undefined);
        assert.deepStrictEqual(
          Option.flatMap(attempt.result, ({ outcome }) => outcome),
          Option.some(OutcomeName.make("findings")),
        );
        const recorded = yield* records.onItem(finished.itemKey, attempt.startedAt);
        assert.deepStrictEqual(
          recorded.map(({ moment, added }) => ({ moment, added })),
          [{ moment: "outcome" as const, added: outcomes.findings.add }],
        );
      }),
    ),
  );

  it.live(
    "fails a report without a marker, applies no label, and closes the run with the operator's pick",
    () =>
      run("Posted the review.", 0, (log) =>
        Effect.gen(function* () {
          const engine = yield* RunEngine;
          const claimed = yield* engine.submit(submission({ number: 2, item: githubItem(8) }));
          assert(claimed._tag === "Claimed");
          const failed = yield* waitFor(
            engine,
            claimed.runId,
            ({ run }) => run.state._tag === "Failed",
          );
          const beforePick = yield* Ref.get(log);
          assert.deepStrictEqual(beforePick, []);
          const state = failed.run.state;
          assert(state._tag === "Failed");
          assert.deepStrictEqual(state.pickableOutcomes, Option.some(names));
          const [attempt] = failed.attempts;
          assert(attempt !== undefined && Option.isSome(attempt.outcome));
          const ended = attempt.outcome.value;
          assert(ended._tag === "Failed" && ended.failure._tag === "AgentFailure");
          assert.include(ended.failure.message, "passed, findings, and head-moved");
          // The failed Attempt keeps the report for the operator's pick.
          assert.deepStrictEqual(
            Option.map(attempt.result, ({ message }) => message),
            Option.some("Posted the review."),
          );

          // An outcome that the Run doesn't offer is refused.
          const refused = yield* engine
            .pickOutcome(
              claimed.runId,
              attempt.id,
              OutcomeName.make("approved"),
              Option.none(),
            )
            .pipe(Effect.flip);
          assert.strictEqual(refused._tag, "RunOperationRejectedError");

          const operator = Option.some(OperatorLogin.make("octocat"));
          yield* engine.pickOutcome(
            claimed.runId,
            attempt.id,
            OutcomeName.make("passed"),
            operator,
          );
          const picked = yield* engine.inspect(claimed.runId);
          assert.strictEqual(picked.run.state._tag, "Succeeded");
          assert.deepStrictEqual(picked.resolvedFailureAttemptId, Option.some(attempt.id));
          assert.deepStrictEqual(
            Option.flatMap(picked.step.result, ({ outcome }) => outcome),
            Option.some(OutcomeName.make("passed")),
          );
          assert.deepStrictEqual(
            (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
            [changeOf("passed")],
          );
          // The Run is closed, so a second pick is refused.
          const again = yield* engine
            .pickOutcome(claimed.runId, attempt.id, OutcomeName.make("passed"), operator)
            .pipe(Effect.flip);
          assert.strictEqual(again._tag, "RunOperationRejectedError");
        }),
      ),
  );

  it.live("fails a report whose outcome the loop doesn't declare", () =>
    run("[usine:outcome approved]\nLooks good.", 0, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const claimed = yield* engine.submit(submission({ number: 3, item: githubItem(9) }));
        assert(claimed._tag === "Claimed");
        const failed = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const applied = yield* Ref.get(log);
        assert.deepStrictEqual(applied, []);
        const ended = Option.flatMap(Option.fromUndefinedOr(failed.attempts[0]), (attempt) =>
          attempt.outcome,
        );
        assert(Option.isSome(ended) && ended.value._tag === "Failed");
        assert.include(ended.value.failure._tag, "AgentFailure");
        assert(ended.value.failure._tag === "AgentFailure");
        assert.include(ended.value.failure.message, '"approved"');
        assert.include(ended.value.failure.message, "passed, findings, and head-moved");
      }),
    ),
  );

  it.live("fails with the outcomes to pick when GitHub refuses the outcome's labels", () =>
    run("[usine:outcome head-moved]\nThe head moved.", 1, (log) =>
      Effect.gen(function* () {
        const engine = yield* RunEngine;
        const records = yield* LoopLabelRecords;
        const claimed = yield* engine.submit(submission({ number: 4, item: githubItem(10) }));
        assert(claimed._tag === "Claimed");
        const failed = yield* waitFor(
          engine,
          claimed.runId,
          ({ run }) => run.state._tag === "Failed",
        );
        const state = failed.run.state;
        assert(state._tag === "Failed" && Option.isSome(state.pickableOutcomes));
        const [attempt] = failed.attempts;
        assert(attempt !== undefined);
        const refused = yield* records.failed([attempt.id]);
        assert.deepStrictEqual(
          refused.map(({ moment, failure }) => ({ moment, failure })),
          [{ moment: "outcome" as const, failure: Option.some("GitHub returned 502") }],
        );
        yield* engine.pickOutcome(
          claimed.runId,
          attempt.id,
          OutcomeName.make("head-moved"),
          Option.none(),
        );
        assert.deepStrictEqual(
          (yield* Ref.get(log)).map(({ add, remove }) => ({ add, remove })),
          [changeOf("head-moved")],
        );
        const picked = yield* engine.inspect(claimed.runId);
        assert.strictEqual(picked.run.state._tag, "Succeeded");
      }),
    ),
  );
});
