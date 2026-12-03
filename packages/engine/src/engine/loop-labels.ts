import type { Attempt } from "@usine/core/attempt";
import { GitHubItemKey } from "@usine/core/item";
import type { LoopLabelMoment } from "@usine/core/loop";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import type { LoopLabelRecords, LoopLabelWriter } from "../loop-labels/loop-labels.ts";
import { LoopLabelRecord } from "../loop-labels/model.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/**
 * Returns the effect that applies the change that the Run's Loop declares for a moment to the
 * Run's Item and records it.
 */
export const loopLabelsFor = (
  writer: LoopLabelWriter["Service"],
  records: LoopLabelRecords["Service"],
) => {
  /**
   * Applies the change that the current definition of the Run's Loop declares for `moment` to
   * the Run's Item, then records it. Succeeds without a change when the Loop declares none or the
   * Run has no GitHub Item. Fails with the write's error after recording it. Logs a record that
   * can't be stored, since the labels already changed.
   */
  const apply = Effect.fn("RunDriver.applyLoopLabels")(function* (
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
    if (Option.isNone(declared)) {
      yield* Effect.logDebug("The Run's Loop declares no label change for this moment", fields);
      return;
    }
    const change = declared.value;
    const labels = { ...fields, added: change.add, removed: change.remove };
    const item = Schema.decodeOption(GitHubItemKey)(submission.itemKey);
    if (Option.isNone(item)) {
      yield* Effect.logInfo(
        "Skipped the Loop's label change: the Run has no issue or pull request",
        labels,
      );
      return;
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
  });

  return { apply } as const;
};
