import { EffectMoment } from "@usine/core/effect";
import type { Attempt } from "@usine/core/attempt";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import { type OutcomeName } from "@usine/core/loop";
import type { StepResult } from "@usine/core/step/result";
import { Effect, Exit, Option, Result } from "effect";
import type { EffectRunner, LoopEffects, TemplateRun } from "../effects/effects.ts";
import type { AppliedEffects } from "../effects/runner.ts";
import type { RunStore } from "../store/store.ts";
import type { RunStoreError } from "./error.ts";
import {
  type AttemptResult,
  discardedSuccess,
  type FinishDecision,
  type OperatorStop,
  operatorStop,
  RejectedCompletion,
  resultStop,
  type StopSuppression,
} from "./lifecycle.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/** The moment of each operator stop. */
const STOP_MOMENTS = {
  question: "question",
  blocker: "blocked",
} as const satisfies Record<OperatorStop, EffectMoment>;

/** The Loop outcome that a successful report picked, with every outcome of the Loop. */
export interface PickedOutcome {
  readonly name: OutcomeName;

  /** The Loop's outcomes, which the operator can pick from if usine can't apply `change`. */
  readonly outcomes: readonly [OutcomeName, ...Array<OutcomeName>];
}

/**
 * Records the result of an Attempt and returns the decision. `suppression` is the rule for a
 * question or blocker.
 */
type Commit = (
  result: AttemptResult,
  suppression: StopSuppression,
) => Effect.Effect<FinishDecision, RunStoreError>;

/**
 * Returns the effects that apply the changes that a Run's Loop declares to the Run's Item when an
 * Attempt starts and when its question or blocker is recorded.
 */
export const effectsFor = (
  writer: LoopEffects["Service"],
  runner: EffectRunner["Service"],
  store: RunStore["Service"],
) => {
  const prepare = Effect.fn("RunDriver.prepareEffects")(function* (
    moment: EffectMoment,
    attempt: Attempt,
    submission: Submission,
    outcome: Option.Option<OutcomeName> = Option.none(),
    pullRequest: TemplateRun["pullRequest"] = Option.none(),
  ) {
    const run: TemplateRun = {
      ...submission,
      id: attempt.runId,
      attempt: attempt.id,
      pullRequest,
      handoff: Option.none(),
    };
    const context = yield* writer.context(run, moment, outcome);
    const declared = yield* writer.declared(run, context, false);
    const entries = Option.getOrElse(declared, () => []);
    const applied: AppliedEffects = [];
    return {
      declared,
      entries,
      run,
      context,
      applied,
      apply: runner.apply(entries, run, context, "driver", applied),
    };
  });
  const start = Effect.fn("RunDriver.startEffects")(function* (
    attempt: Attempt,
    submission: Submission,
  ) {
    const prepared = yield* prepare("start", attempt, submission);
    yield* prepared.apply.pipe(
      Effect.mapError((error) =>
        InfraFailure.make({
          message: `Could not apply the loop's start labels or effects, so the agent didn't start: ${error.message}`,
          cause: error,
        }),
      ),
    );
  });

  /** Reads the Run of `attempt` and returns why it doesn't record the Attempt's result, or `None`. */
  const discarded = (attempt: Attempt, operation: string) =>
    store.snapshot(attempt.runId).pipe(
      retryingStore(attempt.runId, operation),
      Effect.map((current) => discardedSuccess(current, attempt.id)),
    );

  const commitAfter = <A>(
    prepared: Effect.Success<ReturnType<typeof prepare>>,
    attempt: Attempt,
    write: Effect.Effect<A, RunStoreError>,
    recorded: (value: A) => boolean,
  ) =>
    write.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && recorded(exit.value)
          ? Effect.void
          : Effect.gen(function* () {
              const reason = yield* discarded(
                attempt,
                "check whether the run recorded the attempt",
              );
              if (Option.isNone(reason)) return;
              yield* runner.revert(prepared.applied, prepared.run, prepared.context);
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not revert effects", { runId: attempt.runId, error }),
              ),
            ),
      ),
    );
  /**
   * For a question or blocker, first applies the change that the Run's Loop declares for it, so
   * the suppression that `commit` starts covers the Item's state after the change, unless the Run
   * won't record the result. A refused change is recorded and logged; the Attempt keeps its
   * question or blocker.
   */
  const finishStop = Effect.fn("RunDriver.finishWithStopLabels")(function* (
    stop: OperatorStop,
    attempt: Attempt,
    result: AttemptResult,
    submission: Submission,
    commit: Commit,
  ) {
    const moment = STOP_MOMENTS[stop];
    const prepared = yield* prepare(moment, attempt, submission);
    if (prepared.entries.length === 0) return yield* commit(result, "UnlessUnmatched");
    const reason = yield* discarded(attempt, "read the run before applying the loop's stop labels");
    if (Option.isSome(reason)) {
      yield* Effect.logInfo(
        "Changed no labels: the Run doesn't record this Attempt's question or blocker",
        {
          runId: attempt.runId,
          attemptId: attempt.id,
          loop: submission.loop,
          moment,
          reason: reason.value,
        },
      );
      return yield* commit(result, "UnlessUnmatched");
    }
    return yield* commitAfter(
      prepared,
      attempt,
      prepared.apply.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Stop effect refused", { runId: attempt.runId, error }),
        ),
        Effect.andThen(commit(result, "AfterLoopLabelChange")),
      ),
      (decision) => Option.isSome(operatorStop(decision, result)),
    );
  });

  /**
   * For a success with the Loop outcome `picked`, first applies the outcome's labels, unless the
   * Run won't record the success. When GitHub refuses them, records a failure that keeps the
   * report and offers the Loop's outcomes to the operator instead.
   */
  const finishOutcome = Effect.fn("RunDriver.finishWithOutcomeLabels")(function* (
    picked: PickedOutcome,
    attempt: Attempt,
    result: StepResult,
    submission: Submission,
    commit: Commit,
  ) {
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      itemKey: submission.itemKey,
      outcome: picked.name,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const succeeded = Result.succeed(result);
    const reason = yield* discarded(attempt, "read the run before applying the outcome's labels");
    if (Option.isSome(reason)) {
      yield* Effect.logInfo("Changed no labels: the Run doesn't record this Attempt's success", {
        ...fields,
        reason: reason.value,
      });
      return yield* commit(succeeded, "UnlessUnmatched");
    }
    // The write and the commit share one guard, so a cancel during the write also reverts it.
    const prepared = yield* prepare("outcome", attempt, submission, Option.some(picked.name));
    const written = yield* commitAfter(
      prepared,
      attempt,
      Effect.gen(function* () {
        const applied = yield* prepared.apply.pipe(Effect.result);
        if (Result.isSuccess(applied)) {
          yield* Effect.logInfo("Applied the outcome's labels; the Run succeeds with it", fields);
          const decision = yield* commit(succeeded, "UnlessUnmatched");
          return { decision, recorded: decision._tag === "RunSucceeded" };
        }
        yield* Effect.logWarning(
          "The Attempt fails: usine couldn't apply its outcome's labels; the operator can pick the outcome again",
          { ...fields, message: applied.failure.message },
        );
        const decision = yield* commit(
          Result.fail(
            new RejectedCompletion({
              failure: AgentFailure.make({
                message: `usine couldn't apply the labels of outcome ${picked.name}: ${applied.failure.message}`,
              }),
              result,
              outcomes: picked.outcomes,
            }),
          ),
          "UnlessUnmatched",
        );
        // Earlier label requests may have applied; the failed Run keeps them for the operator.
        return { decision, recorded: decision._tag === "RunFailed" };
      }),
      ({ recorded }) => recorded,
    );
    return written.decision;
  });

  /**
   * Records `result` with `commit`, after applying the Loop's label change for it: the change of a
   * question or blocker, or the labels of `picked`, the outcome of a success. When the Run doesn't
   * record the result after the change, because another operation closed it during the write,
   * reverts the change.
   */
  const finish = Effect.fn("RunDriver.finishWithLoopLabels")(function* (
    attempt: Attempt,
    result: AttemptResult,
    picked: Option.Option<PickedOutcome>,
    submission: Submission,
    commit: Commit,
  ) {
    const stop = resultStop(result);
    if (Option.isSome(stop))
      return yield* finishStop(stop.value, attempt, result, submission, commit);
    if (Result.isSuccess(result) && Option.isSome(picked))
      return yield* finishOutcome(picked.value, attempt, result.success, submission, commit);
    return yield* commit(result, "UnlessUnmatched");
  });

  return { start, finish, prepare } as const;
};
