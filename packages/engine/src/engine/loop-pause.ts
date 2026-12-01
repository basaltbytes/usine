import type { RunId } from "@usine/core/run";
import type { WorkerName } from "@usine/core/worker";
import { Effect } from "effect";
import type { LoopControl } from "../loop-control/loop-control.ts";
import type { CapacityTurn, ProviderCapacity } from "./capacity/capacity.ts";
import { retryingStore } from "./store-retry.ts";
import type { Submission } from "./submission.ts";

/**
 * Creates the steps that keep a Run from starting a new Attempt while its Loop is paused (#1414).
 * An Attempt that already runs isn't held. A held Run leaves the capacity group it waits for or
 * tests, so Runs of other Loops in that group don't wait for the unpause. An operator retry that
 * ended the Run's capacity wait still applies after the unpause.
 */
export const loopPauseHoldFor = (
  controls: LoopControl["Service"],
  capacity: Pick<ProviderCapacity["Service"], "leave" | "force">,
) => {
  const isPaused = (runId: RunId, submission: Submission) =>
    controls
      .isPaused(submission.loop)
      .pipe(retryingStore(runId, "read whether the loop is paused"));

  /** Forces the Run's next capacity turn again when an operator retry forced the held one. */
  const keepForcedTurn = Effect.fn("LoopPause.keepForcedTurn")(function* (
    runId: RunId,
    turn: CapacityTurn,
  ) {
    if (turn !== "Forced") return;
    yield* Effect.logInfo(
      "An operator retry ended the held Run's capacity wait; it ends the Run's next wait too",
      { runId },
    );
    yield* capacity.force(runId);
  });

  /**
   * Waits, before the Run reserves a slot for a new Attempt, until its Loop isn't paused. Returns
   * whether the Run waited, in which case it left its capacity group and waits for its turn again.
   * A `Forced` turn carries over to that wait.
   */
  const awaitUnpaused = Effect.fn("LoopPause.awaitUnpaused")(function* (
    runId: RunId,
    submission: Submission,
    turn: CapacityTurn,
  ) {
    const fields = { runId, loop: submission.loop, itemKey: submission.itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    if (!(yield* isPaused(runId, submission))) return false;
    yield* Effect.logInfo(
      "The Run starts no Attempt while its Loop is paused; it leaves its capacity group and holds until the Loop is unpaused",
      fields,
    );
    yield* capacity.leave(runId);
    yield* controls
      .awaitUnpaused(submission.loop)
      .pipe(retryingStore(runId, "wait until the loop is unpaused"));
    yield* Effect.logInfo(
      "The Run's Loop was unpaused; the Run waits for its capacity turn, then reserves a worker slot",
      fields,
    );
    yield* keepForcedTurn(runId, turn);
    return true;
  });

  /**
   * Returns whether the Loop paused while the Run waited for its slot on `worker`, in which case
   * the Run frees the slot and starts no Attempt. A `Forced` turn carries over to the Run's next
   * capacity wait.
   */
  const pausedAfterSlot = Effect.fn("LoopPause.pausedAfterSlot")(function* (
    runId: RunId,
    submission: Submission,
    worker: WorkerName,
    turn: CapacityTurn,
  ) {
    const fields = { runId, worker, loop: submission.loop, itemKey: submission.itemKey };
    yield* Effect.annotateCurrentSpan(fields);
    const paused = yield* isPaused(runId, submission);
    if (!paused) return false;
    yield* Effect.logInfo(
      "The Loop paused while the Run waited for a worker slot; the Run frees the slot and starts no Attempt until the Loop is unpaused",
      fields,
    );
    yield* keepForcedTurn(runId, turn);
    return true;
  });

  return { awaitUnpaused, pausedAfterSlot } as const;
};
