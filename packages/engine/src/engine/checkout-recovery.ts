import { AttemptId, type StopReason } from "@usine/core/attempt";
import type { AttemptRecovery } from "@usine/core/attempt/salvage";
import { WorkerName } from "@usine/core/worker";
import { type Brand, Data, Effect, Option, Ref, Result, Schema, Semaphore } from "effect";
import { type StepExecutor, WorkerStartupChecks, type WorkerLease } from "../step-executor.ts";
import type { RunStore, SalvageCandidate } from "../store/store.ts";

/**
 * An error for an Attempt whose parent task couldn't be confirmed stopped. Its slot of `worker`,
 * and any checkout startup kept, stay kept, and the Run's next Attempt doesn't start.
 */
class ParentStopUnconfirmedError extends Schema.TaggedError<
  ParentStopUnconfirmedError,
  Brand.Brand<"@usine/engine/engine/checkout-recovery/ParentStopUnconfirmedError">
>("@usine/engine/internal/ParentStopUnconfirmedError")("ParentStopUnconfirmedError", {
  attemptId: AttemptId,
  worker: WorkerName,
  cause: Schema.Defect(),
}) {}

/** What startup reconciliation did with one persisted Attempt. */
type StartupVisit = Data.TaggedEnum<{
  /**
   * Recovery found the Attempt's leftovers and reconciled them, or kept them for its Run. A closed
   * Attempt's checkout is removed once its salvage is pushed or it has nothing to salvage; a
   * retained, partly pushed, or rejected salvage keeps it on the Worker. Either way, the next
   * startup visits the Attempt again.
   */
  Kept: {};
  /** Reconciliation failed and left the work on the Worker; the next startup visits it again. */
  Failed: {};
  /**
   * The Attempt left nothing on its Worker but stays tracked, because it is open or couldn't be
   * untracked; the next startup visits it again.
   */
  Empty: {};
  /** The closed Attempt left nothing on its Worker and is untracked, so later startups skip it. */
  Discarded: {};
  /** The closed Attempt's parent task isn't confirmed stopped; its checkout and a slot stay kept. */
  Unstopped: { readonly attempt: SalvageCandidate };
}>;
const StartupVisit = Data.taggedEnum<StartupVisit>();

/** What startup has to do on one configured Worker. */
export interface WorkerRecovery {
  readonly worker: WorkerName;
  /** The number of open Attempts whose checkout and slot startup kept for their Runs. */
  readonly live: number;
  /**
   * The Attempts to reconcile once the Worker's startup check ends. Startup already keeps a slot for
   * the closed ones whose parent task may still run.
   */
  readonly attempts: ReadonlyArray<SalvageCandidate>;
}

/** Who learns of the Attempts that `reconcileWorker` handled. */
export interface WorkerRecoveryObserver {
  /** Runs for an Attempt that stays kept until its Worker answers. */
  readonly settle: (attemptId: AttemptId) => Effect.Effect<void>;
  /** Runs for an Attempt that was visited, whatever the outcome. */
  readonly reconciled: (attemptId: AttemptId) => Effect.Effect<void>;
  /** Runs, before `reconciled`, for a closed Attempt whose parent task isn't confirmed stopped. */
  readonly unstopped: (attempt: SalvageCandidate) => Effect.Effect<void>;
}

/** Returns `map` without `key`. */
export const without = <K, V>(map: ReadonlyMap<K, V>, key: K): ReadonlyMap<K, V> => {
  const remaining = new Map(map);
  remaining.delete(key);
  return remaining;
};

/** The Worker slot of an Attempt whose parent task may still run. `release` runs at most once. */
interface Occupied extends WorkerLease {
  /** Whether startup kept the checkout, which `reconcile` reconciles once the parent task stops. */
  readonly checkoutKept: boolean;
  /** Held while `reconcile` runs, so that a cancel and startup don't reconcile the checkout at once. */
  readonly reconciling: Semaphore.Semaphore;
}

/**
 * Creates the checkout recovery steps that `RunDriver` uses at startup, on reattach, and on cancel.
 *
 * `atStartup` keeps the checkout, and occupies a Worker slot through `StepExecutor.occupy` (#177),
 * for each Attempt whose parent task is live or unreadable. `reconcileWorker` reconciles the
 * checkouts left on one Worker through `StepExecutor.recover`, once the Worker's startup check ends,
 * except those of live open Attempts, and keeps a closed Attempt whose parent task isn't confirmed
 * stopped. `acquired` hands a kept checkout and slot to the reattaching execution. `hold` keeps the slot of an Attempt whose parent task may still run after a cancel
 * or a failure (#475, #512). `reconcile` reconciles a kept checkout that the Run closes without
 * that hand-off (#180), and releases the slot once the parent task is confirmed stopped.
 */
export const checkoutRecoveryFor = Effect.fn("CheckoutRecovery.for")(function* (
  store: RunStore["Service"],
  executor: StepExecutor["Service"],
) {
  const checks = yield* WorkerStartupChecks;
  // The slots of Attempts whose parent task may still run, by Attempt.
  const kept = yield* Ref.make<ReadonlyMap<AttemptId, Occupied>>(new Map());

  /**
   * Reconciles `attempt`'s checkout. Stops tracking a closed Attempt whose recovery found nothing
   * left on its Worker, so later startups skip it. On failure, logs an error, leaves the checkout
   * on its Worker, and keeps tracking the Attempt. Returns what the visit did.
   */
  const recover = Effect.fn("CheckoutRecovery.recover")(function* (attempt: AttemptRecovery) {
    const fields = { attemptId: attempt.attemptId, worker: attempt.worker, open: attempt.open };
    yield* Effect.annotateCurrentSpan(fields);
    const recovered = yield* executor
      .recover(attempt, {
        salvage: (salvage) => store.recordSalvage(attempt.attemptId, salvage),
        comments: (comments) => store.recordComments(attempt.attemptId, comments),
        windows: store.attemptWindows(attempt.attemptId),
      })
      .pipe(Effect.result);
    if (Result.isFailure(recovered)) {
      yield* Effect.logError("Attempt salvage reconciliation failed; work retained", {
        ...fields,
        message: String(recovered.failure),
      });
      return StartupVisit.Failed();
    }
    if (recovered.success === "found") {
      yield* Effect.logInfo(
        "Reconciled the Attempt's leftovers on its Worker; it stays tracked for the next startup",
        fields,
      );
      return StartupVisit.Kept();
    }
    if (attempt.open) {
      yield* Effect.logInfo(
        "The open Attempt left nothing on its Worker; it stays tracked until its Run closes it",
        fields,
      );
      return StartupVisit.Empty();
    }
    const discarded = yield* store.discardClosedAttempt(attempt.attemptId).pipe(Effect.result);
    if (Result.isFailure(discarded)) {
      yield* Effect.logError(
        "Could not stop tracking a closed Attempt that left nothing on its Worker; the next startup visits it again",
        { ...fields, errorTag: discarded.failure._tag, message: discarded.failure.message },
      );
      return StartupVisit.Empty();
    }
    yield* Effect.logInfo(
      discarded.success
        ? "Stopped tracking a closed Attempt that left nothing on its Worker; later startups skip it"
        : "The Attempt left nothing on its Worker and was already untracked; later startups skip it",
      fields,
    );
    return StartupVisit.Discarded();
  });

  /**
   * Keeps `attempt`'s checkout and occupies a slot on its Worker, recording the lease in the same
   * uninterruptible step.
   */
  const keep = Effect.fn("CheckoutRecovery.keep")(function* (attempt: AttemptRecovery) {
    const reconciling = yield* Semaphore.make(1);
    yield* executor.occupy(attempt.worker, attempt.attemptId).pipe(
      Effect.flatMap((lease) =>
        Effect.cached(lease.release).pipe(
          Effect.map((release): Occupied => ({
            worker: lease.worker,
            kind: lease.kind,
            release,
            checkoutKept: true,
            reconciling,
          })),
        ),
      ),
      Effect.flatMap((occupied) =>
        Ref.update(kept, (leases) => new Map(leases).set(attempt.attemptId, occupied)),
      ),
      Effect.uninterruptible,
    );
  });

  /**
   * Keeps the checkout and a slot for `attempt` if its parent task is live or its liveness can't be
   * read, and returns whether it did. Sends no command to the Worker.
   */
  const keepLive = Effect.fn("CheckoutRecovery.keepLive")(function* (attempt: AttemptRecovery) {
    const fields = { attemptId: attempt.attemptId, worker: attempt.worker, open: attempt.open };
    yield* Effect.annotateCurrentSpan(fields);
    const live = yield* executor.isLive(attempt.attemptId).pipe(Effect.result);
    if (Result.isSuccess(live) && !live.success) return false;
    if (Result.isFailure(live))
      yield* Effect.logWarning(
        "Could not read whether an Attempt's parent task is live; its checkout and a slot of its Worker stay kept",
        { ...fields, errorTag: live.failure._tag, message: live.failure.message },
      );
    yield* keep(attempt);
    yield* Effect.logInfo(
      attempt.open
        ? "Occupied a slot on the Worker of an open Attempt kept for its Run to reattach"
        : "Occupied a slot on the Worker of a closed Attempt whose parent task may still run, until its stop is confirmed",
      fields,
    );
    return true;
  });

  /**
   * Reconciles a closed Attempt's checkout if its parent task is confirmed stopped. Otherwise
   * keeps the checkout and a slot, and returns `Unstopped` (#177).
   */
  const recoverClosed = Effect.fn("CheckoutRecovery.recoverClosed")(function* (
    attempt: SalvageCandidate,
  ) {
    const fields = { attemptId: attempt.attemptId, runId: attempt.runId, worker: attempt.worker };
    yield* Effect.annotateCurrentSpan(fields);
    // `recover` also stops the task, but its failure doesn't distinguish an unconfirmed stop from
    // a failed salvage.
    const stopped = yield* executor.interrupt(attempt.attemptId, "startup").pipe(Effect.result);
    if (Result.isSuccess(stopped)) return yield* recover(attempt);
    yield* Effect.logWarning(
      "Could not confirm that the parent task of a closed Attempt stopped; its checkout and a slot of its Worker stay kept, and no Attempt starts on its Item, until a reconcile confirms the stop",
      { ...fields, errorTag: stopped.failure._tag, message: stopped.failure.message },
    );
    yield* keep(attempt);
    return StartupVisit.Unstopped({ attempt });
  });

  /**
   * Keeps the checkout and a slot of each Attempt whose parent task is live, before any Run can
   * reserve that slot, and returns, per configured Worker, the Attempts that `reconcileWorker` has
   * to visit: all but the live open ones. Reaches no Worker.
   */
  const atStartup = Effect.fn("CheckoutRecovery.atStartup")(function* () {
    const configuredWorkers = yield* executor.workers;
    const configured = new Set(configuredWorkers);
    const candidates = yield* store.salvageCandidates;
    const reconcilable = candidates.filter(({ worker }) => configured.has(worker));
    const unconfigured = candidates.filter(({ worker }) => !configured.has(worker));
    if (unconfigured.length > 0) {
      yield* Effect.logWarning(
        "Attempts recorded on Workers that are not configured were not reconciled; their checkouts stay until those Workers are configured again or their leftovers are discarded",
        {
          attempts: unconfigured.length,
          workers: [...new Set(unconfigured.map(({ worker }) => worker))].sort().join(","),
        },
      );
    }
    yield* Effect.logInfo("Startup checkout reconciliation started", {
      attempts: reconcilable.length,
    });
    const live: Array<SalvageCandidate> = [];
    const remaining: Array<SalvageCandidate> = [];
    for (const attempt of reconcilable) {
      const kept = yield* keepLive(attempt);
      (attempt.open && kept ? live : remaining).push(attempt);
    }
    return [...configured].sort().map((worker): WorkerRecovery => ({
      worker,
      live: live.filter((attempt) => attempt.worker === worker).length,
      attempts: remaining.filter((attempt) => attempt.worker === worker),
    }));
  });

  /**
   * Keeps `attempts`, on a Worker that didn't answer its startup check, until it answers. Each slot
   * protects the Attempt's machine from `StepExecutor.sweep`.
   */
  const keepUntilAnswered = Effect.fn("CheckoutRecovery.keepUntilAnswered")(function* (
    { worker, attempts }: WorkerRecovery,
    observer: WorkerRecoveryObserver,
  ) {
    yield* Effect.annotateCurrentSpan({ worker, attempts: attempts.length });
    yield* Effect.logWarning(
      "The Worker didn't answer its startup check; its Attempts' checkouts stay, and no Attempt starts on their Items, until it answers",
      { worker, attempts: attempts.length },
    );
    for (const attempt of attempts) {
      if (!(yield* Ref.get(kept)).has(attempt.attemptId)) yield* keep(attempt);
      yield* observer.settle(attempt.attemptId);
    }
    yield* checks.answered(worker);
    yield* Effect.logInfo("Reconciling the checkouts of a Worker that answers again", {
      worker,
      attempts: attempts.length,
    });
  });

  /** Reconciles `attempt`, which startup kept, or returns `None` if a cancel already did. */
  const visitKept = (attempt: SalvageCandidate) =>
    reconcile(attempt.attemptId, "startup").pipe(
      // `confirmStop` logged why.
      Effect.catchTag("ParentStopUnconfirmedError", () =>
        Effect.succeedSome(StartupVisit.Unstopped({ attempt })),
      ),
    );

  /**
   * Waits for the startup check of a Worker, reconciles the Attempts there, then logs how many
   * Attempts startup visited, how many of them kept leftovers on the Worker, failed to reconcile,
   * or stay tracked with nothing left, and how many it stopped tracking.
   */
  const reconcileWorker = Effect.fn("CheckoutRecovery.reconcileWorker")(function* (
    recovery: WorkerRecovery,
    observer: WorkerRecoveryObserver,
  ) {
    const { worker, live, attempts } = recovery;
    yield* Effect.annotateCurrentSpan({ worker, attempts: attempts.length });
    const keptAtStartup = yield* Ref.get(kept);
    const answered = attempts.length === 0 || (yield* checks.ended(worker));
    if (!answered) yield* keepUntilAnswered(recovery, observer);
    const visits: Array<StartupVisit> = [];
    // The Runs on an Attempt's Item wait for its visit, so a retry starts only after the previous
    // Attempt's work is recorded. A failed recovery leaves the checkout on disk.
    for (const [index, attempt] of attempts.entries()) {
      const visit =
        !answered || keptAtStartup.has(attempt.attemptId)
          ? yield* visitKept(attempt)
          : yield* (attempt.open ? recover(attempt) : recoverClosed(attempt)).pipe(Effect.asSome);
      if (Option.isSome(visit)) {
        visits.push(visit.value);
        if (visit.value._tag === "Unstopped") yield* observer.unstopped(visit.value.attempt);
      }
      yield* observer.reconciled(attempt.attemptId);
      if ((index + 1) % 50 === 0)
        yield* Effect.logInfo("Startup checkout reconciliation progressed", {
          worker,
          completed: index + 1,
          attempts: attempts.length,
        });
    }
    const count = (...tags: ReadonlyArray<StartupVisit["_tag"]>) =>
      visits.filter((visit) => tags.includes(visit._tag)).length;
    yield* Effect.logInfo("Startup checkout reconciliation finished on a Worker", {
      worker,
      visited: live + visits.length,
      kept: live + count("Kept", "Unstopped"),
      failed: count("Failed"),
      empty: count("Empty"),
      discarded: count("Discarded"),
    });
  });

  /**
   * Returns the slot that startup occupied with the checkout it kept for `attemptId`, or `None`.
   * Until the execution acquires the checkout, the slot's `release` does nothing; `reconcile`
   * frees it.
   */
  const reattachSlot = Effect.fn("CheckoutRecovery.reattachSlot")(function* (attemptId: AttemptId) {
    const occupied = Option.filter(
      Option.fromUndefinedOr((yield* Ref.get(kept)).get(attemptId)),
      ({ checkoutKept }) => checkoutKept,
    );
    return Option.map(occupied, (entry): WorkerLease => ({
      worker: entry.worker,
      kind: entry.kind,
      release: Ref.get(kept).pipe(
        Effect.flatMap((leases) =>
          leases.get(attemptId) === entry
            ? Effect.logInfo(
                "The slot startup occupied stays kept with the checkout no execution acquired, until the Attempt's parent task is confirmed stopped",
                { attemptId, worker: entry.worker },
              )
            : entry.release,
        ),
      ),
    }));
  });

  /**
   * Hands the kept checkout of `attemptId` to its execution; the Run then releases the slot when
   * the Attempt ends. Does nothing for other Attempts.
   */
  const acquired = Effect.fn("CheckoutRecovery.acquired")(function* (attemptId: AttemptId) {
    const handedOver = yield* Ref.modify(kept, (leases) =>
      leases.get(attemptId)?.checkoutKept === true
        ? [true, without(leases, attemptId)]
        : [false, leases],
    );
    if (handedOver)
      yield* Effect.logInfo(
        "The reattached Attempt's execution acquired the checkout startup kept; its executor releases the checkout from here, and its Run the slot once the Attempt ends",
        { attemptId },
      );
  });

  /**
   * Keeps `lease` as the slot of `attemptId`, an Attempt whose parent task may still run, until
   * `reconcile` confirms that the task stopped. If the Attempt already has a slot here, releases
   * `lease` instead.
   */
  const hold = Effect.fn("CheckoutRecovery.hold")(function* (
    attemptId: AttemptId,
    lease: WorkerLease,
  ) {
    const fields = { attemptId, worker: lease.worker };
    yield* Effect.annotateCurrentSpan(fields);
    const release = yield* Effect.cached(lease.release);
    const reconciling = yield* Semaphore.make(1);
    const held = yield* Ref.modify(kept, (leases) =>
      leases.has(attemptId)
        ? [false, leases]
        : [
            true,
            new Map(leases).set(attemptId, {
              worker: lease.worker,
              kind: lease.kind,
              release,
              checkoutKept: false,
              reconciling,
            }),
          ],
    );
    if (held) {
      yield* Effect.logInfo(
        "The Attempt keeps its Run's slot until its parent task is confirmed stopped",
        fields,
      );
      return;
    }
    yield* Effect.logDebug(
      "The Attempt already has a slot kept until its parent task is confirmed stopped; releasing its Run's lease",
      fields,
    );
    yield* release;
  }, Effect.uninterruptible);

  /**
   * Stops the parent task of `attemptId` for `reason`. Fails with `ParentStopUnconfirmedError` if
   * the stop isn't confirmed.
   */
  const confirmStop = Effect.fn("CheckoutRecovery.confirmStop")(function* (
    attemptId: AttemptId,
    occupied: Occupied,
    reason: StopReason,
  ) {
    const fields = {
      attemptId,
      worker: occupied.worker,
      checkoutKept: occupied.checkoutKept,
      reason,
    };
    yield* Effect.annotateCurrentSpan(fields);
    const stopped = yield* executor.interrupt(attemptId, reason).pipe(Effect.result);
    if (Result.isSuccess(stopped)) return;
    const failure = { ...fields, errorTag: stopped.failure._tag, message: stopped.failure.message };
    yield* occupied.checkoutKept
      ? Effect.logWarning(
          "Could not confirm that the parent task of an Attempt its Run does not reattach stopped; its checkout and its Worker's slot stay, and the Run starts no next Attempt until the stop is confirmed",
          failure,
        )
      : Effect.logWarning(
          "Could not confirm that the parent task of a closed Attempt stopped; its Worker's slot stays taken, and no Attempt starts on its Item, until a reconcile confirms the stop",
          failure,
        );
    return yield* ParentStopUnconfirmedError.make({
      attemptId,
      worker: occupied.worker,
      cause: stopped.failure,
    });
  });

  /**
   * Reconciles the checkout startup kept for `attemptId`, whose parent task is confirmed stopped, and
   * returns what the visit did.
   */
  const recoverKept = Effect.fn("CheckoutRecovery.recoverKept")(function* (attemptId: AttemptId) {
    const found = yield* store.salvageCandidate(attemptId).pipe(Effect.result);
    if (Result.isFailure(found)) {
      yield* Effect.logError(
        "Could not read the Attempt whose checkout startup kept; the checkout stays until the next startup",
        { attemptId, errorTag: found.failure._tag },
      );
      return StartupVisit.Failed();
    }
    if (Option.isNone(found.success)) {
      yield* Effect.logWarning(
        "The leftovers of the Attempt whose checkout startup kept were discarded; the checkout stays",
        { attemptId },
      );
      return StartupVisit.Kept();
    }
    const attempt = found.success.value;
    const fields = { attemptId, worker: attempt.worker, open: attempt.open };
    yield* Effect.annotateCurrentSpan(fields);

    if (!(yield* executor.workers).includes(attempt.worker)) {
      yield* Effect.logWarning(
        "The Worker of the Attempt whose checkout startup kept is no longer configured; the checkout stays until it is configured again or its leftovers are discarded",
        fields,
      );
      return StartupVisit.Kept();
    }
    // The Run doesn't reattach the Attempt, so reconcile even if `isLive` still reports it, as for
    // an unharvested parent report.
    yield* Effect.logInfo(
      "Reconciling the checkout startup kept for an Attempt that was not reattached",
      fields,
    );
    return yield* recover(attempt);
  });

  /**
   * Stops the parent task of `attemptId` for `reason` if a slot is kept for it, then reconciles a
   * checkout startup kept and releases the slot. Returns what the reconcile did, or `None` if no
   * slot or no checkout is kept. Fails with `ParentStopUnconfirmedError` and keeps both if the stop
   * isn't confirmed. `reconciled` runs with the release if this call reconciled the checkout.
   */
  const reconcile = Effect.fn("CheckoutRecovery.reconcile")(function* (
    attemptId: AttemptId,
    reason: StopReason,
    reconciled: Effect.Effect<void> = Effect.void,
  ) {
    yield* Effect.annotateCurrentSpan({ attemptId, reason });
    const notKept = Effect.logDebug("No slot kept for the Attempt awaits its parent task's stop", {
      attemptId,
    }).pipe(Effect.as(Option.none<StartupVisit>()));

    const occupied = (yield* Ref.get(kept)).get(attemptId);
    if (occupied === undefined) return yield* notKept;
    return yield* occupied.reconciling.withPermit(
      Effect.gen(function* () {
        if ((yield* Ref.get(kept)).get(attemptId) !== occupied) return yield* notKept;
        // The parent task must stop before the reconcile, the next Attempt, or the slot's release.
        yield* confirmStop(attemptId, occupied, reason);
        const visit = occupied.checkoutKept
          ? yield* recoverKept(attemptId).pipe(Effect.asSome)
          : Option.none<StartupVisit>();
        // Removed only after reconciling, so a cancel during the reconcile reconciles again and the
        // slot stays taken while the parent task can still run (#177).
        yield* Ref.update(kept, (leases) => without(leases, attemptId)).pipe(
          Effect.andThen(occupied.release),
          Effect.andThen(occupied.checkoutKept ? reconciled : Effect.void),
          Effect.uninterruptible,
        );
        yield* Effect.logInfo(
          "Released the slot kept for an Attempt whose parent task is confirmed stopped",
          { attemptId, worker: occupied.worker, checkoutKept: occupied.checkoutKept },
        );
        return visit;
      }),
    );
  });

  return { atStartup, reconcileWorker, reattachSlot, acquired, hold, reconcile } as const;
});
