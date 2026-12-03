import type { Attempt } from "@usine/core/attempt";
import { AgentFailure, InfraFailure } from "@usine/core/attempt/failure";
import { GitHubItemKey } from "@usine/core/item";
import {
  LoopLabelChange,
  type LoopLabelMoment,
  type LoopStageMoment,
  type OutcomeName,
} from "@usine/core/loop";
import type { StepResult } from "@usine/core/step/result";
import { DateTime, Effect, Exit, Option, Result, Schema } from "effect";
import type { LoopLabelRecords, LoopLabelWriter } from "../loop-labels/loop-labels.ts";
import { LoopLabelRecord } from "../loop-labels/model.ts";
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
} as const satisfies Record<OperatorStop, LoopLabelMoment>;

/** The Loop outcome that a successful report picked, with every outcome of the Loop. */
export interface PickedOutcome {
  readonly name: OutcomeName;
  readonly change: LoopLabelChange;
  /** The Loop's outcomes, which the operator can pick from if usine can't apply `change`. */
  readonly outcomes: readonly [OutcomeName, ...Array<OutcomeName>];
}

/** The Run fields that a Loop's label change reads. */
type LabeledRun = Pick<Submission, "loop" | "itemKey">;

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
export const loopLabelsFor = (
  writer: LoopLabelWriter["Service"],
  records: LoopLabelRecords["Service"],
  store: RunStore["Service"],
) => {
  /** Returns the change that the current definition of the Run's Loop declares for `moment`. */
  const declaredFor = Effect.fn("RunDriver.declaredLoopLabels")(function* (
    moment: LoopStageMoment,
    attempt: Attempt,
    submission: Submission,
  ) {
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      itemKey: submission.itemKey,
      moment,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const declared = yield* writer.declared(submission.loop, moment);
    if (Option.isNone(declared))
      yield* Effect.logInfo(
        "Changed no labels: the Run's Loop declares no label change for this moment",
        fields,
      );
    return declared;
  });

  /**
   * Applies `change` for `moment` to the Run's Item, then records it, and returns `true`. Returns
   * `false` without a change when the Run has no GitHub Item. Fails with the write's error after
   * recording it. Logs a record that can't be stored, since the labels already changed.
   */
  const apply = Effect.fn("RunDriver.applyLoopLabels")(function* (
    moment: LoopLabelMoment,
    change: LoopLabelChange,
    attempt: Attempt,
    submission: LabeledRun,
  ) {
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      itemKey: submission.itemKey,
      moment,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const labels = { ...fields, added: change.add, removed: change.remove };
    const item = Schema.decodeOption(GitHubItemKey)(submission.itemKey);
    if (Option.isNone(item)) {
      yield* Effect.logInfo(
        "Skipped the Loop's label change: the Run has no issue or pull request",
        labels,
      );
      return false;
    }
    const [, repository, number] = item.value;
    const at = yield* DateTime.now;
    const written = yield* writer.apply(repository, number, change).pipe(Effect.result);
    yield* records
      .record(
        LoopLabelRecord.make({
          runId: attempt.runId,
          attemptId: attempt.id,
          loop: submission.loop,
          repository,
          itemKey: submission.itemKey,
          moment,
          at,
          added: change.add,
          removed: change.remove,
          failure: Result.match(written, {
            onSuccess: () => Option.none(),
            onFailure: ({ message }) => Option.some(message),
          }),
        }),
      )
      .pipe(
        retryingStore(attempt.runId, "record the loop's label change"),
        Effect.catch((error) =>
          Effect.logWarning(
            "Could not record the Loop's label change; the run page shows it as the Agent's",
            { ...labels, errorTag: error._tag },
          ),
        ),
      );
    if (Result.isFailure(written)) {
      yield* Effect.logWarning("Could not apply the Loop's label change", {
        ...labels,
        message: written.failure.message,
      });
      return yield* written.failure;
    }
    yield* Effect.logInfo("Applied the Loop's label change", labels);
    return true;
  });

  /**
   * Applies the start change that the Run's Loop declares, before the Agent runs. Fails with an
   * `InfraFailure` when GitHub refuses it, so the Agent doesn't start.
   */
  const start = Effect.fn("RunDriver.applyStartLabels")(function* (
    attempt: Attempt,
    submission: Submission,
  ) {
    const declared = yield* declaredFor("start", attempt, submission);
    if (Option.isNone(declared)) return;
    yield* apply("start", declared.value, attempt, submission).pipe(
      Effect.mapError((error) =>
        InfraFailure.make({
          message: `Could not apply the loop's start labels, so the agent didn't start: ${error.message}`,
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

  /**
   * Reverts `change` when the Run doesn't record the result of `attempt`, for example because an
   * operator canceled the Run while usine wrote the change. Otherwise, a label that the change
   * adds, such as the trigger label, opens a Run. Logs a revert that fails.
   */
  const revertUnrecorded = Effect.fn("RunDriver.revertLoopLabels")(function* (
    moment: LoopLabelMoment,
    change: LoopLabelChange,
    attempt: Attempt,
    submission: Submission,
  ) {
    const fields = {
      runId: attempt.runId,
      attemptId: attempt.id,
      loop: submission.loop,
      itemKey: submission.itemKey,
      moment,
    };
    const reason = yield* discarded(attempt, "read the run after applying the loop's labels");
    if (Option.isNone(reason)) {
      yield* Effect.logInfo(
        "Kept the Loop's label change: the Attempt stays open, and finishing it applies the change again",
        fields,
      );
      return;
    }
    yield* Effect.logInfo(
      "Reverting the Loop's label change: the Run doesn't record this Attempt's result",
      { ...fields, reason: reason.value },
    );
    yield* apply(
      moment,
      LoopLabelChange.make({ add: change.remove, remove: change.add }),
      attempt,
      submission,
    );
  });

  /**
   * Runs `write`, which applies `change` and then records a result, and reverts `change` unless
   * `write` succeeds with a value for which `recorded` holds.
   */
  const commitAfter = <A>(
    moment: LoopLabelMoment,
    change: LoopLabelChange,
    attempt: Attempt,
    submission: Submission,
    write: Effect.Effect<A, RunStoreError>,
    recorded: (written: A) => boolean,
  ) =>
    write.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && recorded(exit.value)
          ? Effect.void
          : revertUnrecorded(moment, change, attempt, submission).pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not revert the Loop's label change", {
                  runId: attempt.runId,
                  attemptId: attempt.id,
                  loop: submission.loop,
                  moment,
                  errorTag: error._tag,
                }),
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
    const declared = yield* declaredFor(moment, attempt, submission);
    if (Option.isNone(declared)) return yield* commit(result, "UnlessUnmatched");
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
    const change = declared.value;
    // `apply` logs a refused change, and a refused change can follow an applied request, so the
    // Item may have changed anyway.
    return yield* commitAfter(
      moment,
      change,
      attempt,
      submission,
      apply(moment, change, attempt, submission).pipe(
        Effect.catch(() => Effect.void),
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
    const written = yield* commitAfter(
      "outcome",
      picked.change,
      attempt,
      submission,
      Effect.gen(function* () {
        const applied = yield* apply("outcome", picked.change, attempt, submission).pipe(
          Effect.result,
        );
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

  return { start, finish, apply } as const;
};
