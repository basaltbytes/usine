import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import { Effect } from "effect";
import type { LoopControl } from "../loop-control/loop-control.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/**
 * Creates the steps that keep a Run from starting a new Attempt while its Loop is paused (#1414).
 * An Attempt that already runs isn't held.
 */
export const loopPauseHoldFor = (controls: LoopControl["Service"]) => {
  const isPaused = (runId: RunId, submission: Submission) =>
    controls
      .isPaused(submission.loop)
      .pipe(retryingStore(runId, "read whether the loop is paused"));

  /** Waits, before the Run reserves a slot for a new Attempt, until its Loop isn't paused. */
  const awaitUnpaused = Effect.fn("LoopPause.awaitUnpaused")(function* (
    runId: RunId,
    submission: Submission,
  ) {
    const fields = { runId, loop: submission.loop, itemKey: submission.itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    if (!(yield* isPaused(runId, submission))) return;
    yield* Effect.logInfo(
      "The Run starts no Attempt while its Loop is paused; it holds until the Loop is unpaused",
      fields,
    );
    yield* controls
      .awaitUnpaused(submission.loop)
      .pipe(retryingStore(runId, "wait until the loop is unpaused"));
    yield* Effect.logInfo("The Run's Loop was unpaused; the Run reserves a worker slot", fields);
  });

  /**
   * Returns whether the Loop paused while the Run waited for its slot on `worker`, in which case
   * the Run frees the slot and starts no Attempt.
   */
  const pausedAfterSlot = Effect.fn("LoopPause.pausedAfterSlot")(function* (
    runId: RunId,
    submission: Submission,
    worker: WorkerName,
  ) {
    const fields = { runId, worker, loop: submission.loop, itemKey: submission.itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    const paused = yield* isPaused(runId, submission);
    if (paused)
      yield* Effect.logInfo(
        "The Loop paused while the Run waited for a worker slot; the Run frees the slot and starts no Attempt until the Loop is unpaused",
        fields,
      );
    return paused;
  });

  return { awaitUnpaused, pausedAfterSlot } as const;
};
