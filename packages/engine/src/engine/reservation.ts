import type { Agent } from "@usine/core/agent";
import type { AttemptId } from "@usine/core/attempt";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import type { RunId } from "@usine/core/run";
import { Deferred, Effect, Option, Ref } from "effect";
import type { StepExecutor, WorkerLease } from "../step-executor.ts";
import type { RunStore } from "../store/store.ts";
import { without } from "./checkout-recovery.ts";
import type { RunStoreError } from "./error.ts";
import { type OpenAttempt, reattaching } from "./open-attempt.ts";
import { retryingStore } from "./store-retry.ts";
import { Submission } from "./submission.ts";

/** The Worker slot of a Run's next Attempt. */
interface ReservedSlot {
  readonly lease: WorkerLease;
  /** The agent that the slot was reserved for. */
  readonly agent: Agent;
  /** Reads the Run's open Attempt, now that the Run has the slot. */
  readonly open: Effect.Effect<Option.Option<OpenAttempt>, RunStoreError>;
}

/** The steps that reserve the Worker slot of a Run's next Attempt. */
interface Reservations {
  /**
   * Returns the slot for the Run's next Attempt. A reattaching Run uses the slot startup occupied
   * or waits for one on the Attempt's Worker, and `reread` reads its open Attempt again after that
   * wait. Only the wait, through `restore`, is interruptible.
   */
  readonly slotFor: (
    runId: RunId,
    submission: Submission,
    open: Option.Option<OpenAttempt>,
    reread: ReservedSlot["open"],
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<ReservedSlot, RunStoreError | AttemptFailure>;
  /**
   * Runs `reserve`, which reads the Run's agent, and returns its result, or `None` if `amended`
   * ends the wait. `reserve` registers the release of its slot in the caller's scope, so a slot
   * that arrives as the wait ends is released too.
   */
  readonly unlessAmended: <A, E, R>(
    runId: RunId,
    reserve: Effect.Effect<A, E, R>,
  ) => Effect.Effect<Option.Option<A>, E, R>;
  /** Ends the Run's wait for a slot, if any, after an operator retry amended the Run. */
  readonly amended: (runId: RunId) => Effect.Effect<void>;
}

/**
 * Creates the steps that reserve a slot for the agent that the Run's next Attempt runs. An operator
 * retry can change that agent, also while the Run waits for the slot, but the Run's submission
 * keeps the agent that the Run opened with.
 */
export const reservationsFor = Effect.fnUntraced(function* (
  store: Pick<RunStore["Service"], "snapshot">,
  executor: Pick<StepExecutor["Service"], "reserve">,
  checkouts: {
    readonly reattachSlot: (attemptId: AttemptId) => Effect.Effect<Option.Option<WorkerLease>>;
  },
): Effect.fn.Return<Reservations> {
  // The Runs that wait for a slot, each with the signal that an operator retry amended it.
  const waiting = yield* Ref.make<ReadonlyMap<RunId, Deferred.Deferred<void>>>(new Map());

  const slotFor: Reservations["slotFor"] = Effect.fn("RunDriver.slot")(
    function* (runId, submission, open, reread, restore) {
      yield* Effect.annotateCurrentSpan({ runId });
      const { agent } = yield* store
        .snapshot(runId)
        .pipe(retryingStore(runId, "read the agent of the next attempt"));
      const found = Effect.succeed(open);
      const reattached = reattaching(open);
      if (Option.isSome(reattached)) {
        const occupied = yield* checkouts.reattachSlot(reattached.value.id);
        if (Option.isSome(occupied)) {
          yield* Effect.logInfo(
            "The Run reattaches its open Attempt in the slot startup occupied on its Worker",
            { runId, attemptId: reattached.value.id, worker: occupied.value.worker },
          );
          return { lease: occupied.value, agent, open: found };
        }
      }
      const lease = yield* restore(
        executor.reserve(
          runId,
          Submission.make({ ...submission, agent }),
          Option.map(reattached, ({ worker }) => worker),
        ),
      );
      // The parent task can stop during the wait, so read it again before reattaching.
      return { lease, agent, open: Option.isSome(reattached) ? reread : found };
    },
  );

  const unlessAmended: Reservations["unlessAmended"] = (runId, reserve) =>
    Effect.gen(function* () {
      const signal = yield* Deferred.make<void>();
      // Registered before `reserve` reads the agent, so no change is missed in between.
      yield* Ref.update(waiting, (current) => new Map(current).set(runId, signal));
      return yield* Effect.raceFirst(
        Effect.asSome(reserve),
        Deferred.await(signal).pipe(Effect.andThen(Effect.succeedNone)),
      );
    }).pipe(Effect.ensuring(Ref.update(waiting, (current) => without(current, runId))));

  const amended = Effect.fn("RunDriver.amended")(function* (runId: RunId) {
    yield* Effect.annotateCurrentSpan({ runId });
    const signal = (yield* Ref.get(waiting)).get(runId);
    if (signal === undefined) {
      yield* Effect.logDebug(
        "The amended Run waits for no worker slot; its next reservation reads its agent",
        { runId },
      );
      return;
    }
    yield* Deferred.succeed(signal, undefined);
    yield* Effect.logInfo(
      "An operator retry amended the Run while it waited for a worker slot; it reserves again for its current agent",
      { runId },
    );
  });

  return { slotFor, unlessAmended, amended };
});
