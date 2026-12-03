import type { Attempt } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import { GitHubItemKey } from "@usine/core/item";
import type { LoopLabelChange, LoopLabelMoment } from "@usine/core/loop";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import type { LoopLabelRecords, LoopLabelWriter } from "../loop-labels/loop-labels.ts";
import { LoopLabelRecord } from "../loop-labels/model.ts";
import type { RunStore } from "../store/store.ts";
import { type AttemptResult, discardedSuccess } from "./lifecycle.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/** Returns the moment of a result that stops the Agent for the operator, or `None`. */
const stopMoment = (result: AttemptResult): Option.Option<LoopLabelMoment> => {
  if (Result.isSuccess(result)) return Option.none();
  switch (result.failure._tag) {
    case "QuestionFailure":
      return Option.some("question");
    case "BlockedFailure":
      return Option.some("blocked");
    default:
      return Option.none();
  }
};

/**
 * Returns the effects that apply the changes that a Run's Loop declares to the Run's Item when an
 * Attempt starts and before a question or blocker is recorded.
 */
export const loopLabelsFor = (
  writer: LoopLabelWriter["Service"],
  records: LoopLabelRecords["Service"],
  store: RunStore["Service"],
) => {
  /** Returns the change that the current definition of the Run's Loop declares for `moment`. */
  const declaredFor = Effect.fn("RunDriver.declaredLoopLabels")(function* (
    moment: LoopLabelMoment,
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

  /**
   * Applies the change that the Run's Loop declares for the question or blocker of `result`,
   * before the store records it, unless the Run won't record that result. Returns whether usine
   * wrote to the Item, even if GitHub refused it, so the store suppresses the state after it.
   * A refused change is recorded and logged; the Attempt keeps its question or blocker.
   */
  const beforeStop = Effect.fn("RunDriver.applyStopLabels")(function* (
    attempt: Attempt,
    result: AttemptResult,
    submission: Submission,
  ) {
    const moment = stopMoment(result);
    if (Option.isNone(moment)) return false;
    const declared = yield* declaredFor(moment.value, attempt, submission);
    if (Option.isNone(declared)) return false;
    const current = yield* store
      .snapshot(attempt.runId)
      .pipe(retryingStore(attempt.runId, "read the run before applying the loop's stop labels"));
    const discarded = discardedSuccess(current, attempt.id);
    if (Option.isSome(discarded)) {
      yield* Effect.logInfo(
        "Changed no labels: the Run doesn't record this Attempt's question or blocker",
        {
          runId: attempt.runId,
          attemptId: attempt.id,
          loop: submission.loop,
          moment: moment.value,
          reason: discarded.value,
        },
      );
      return false;
    }
    // A refused change can follow an applied request, so the Item may have changed anyway.
    return yield* apply(moment.value, declared.value, attempt, submission).pipe(
      Effect.orElseSucceed(() => true),
    );
  });

  return { start, beforeStop } as const;
};
