import type { AttemptId } from "@usine/core/attempt";
import type { ItemKey } from "@usine/core/item";
import { Cause, Deferred, Effect, Option, Ref, type Scope } from "effect";
import type { RunStoreError } from "./error.ts";
import { type WorkerRecovery, type WorkerRecoveryObserver, without } from "./checkout-recovery.ts";
import type { SalvageCandidate } from "../store/store.ts";

/** An Attempt that startup reconciles once its Worker's startup check ends. */
interface Pending {
  readonly itemKey: ItemKey;
  /** Completes once the Attempt is reconciled, or kept because its Worker didn't answer. */
  readonly settled: Deferred.Deferred<void>;
  /** Completes once the Attempt is reconciled. */
  readonly reconciled: Deferred.Deferred<void>;
}

/**
 * The startup reconciliation of this process. A defect on a Worker ends the reconciliation there, and
 * each wait below for an Attempt that it left, now or later, dies with that defect.
 */
interface StartupRecovery {
  /**
   * Keeps the checkout and a Worker slot (#177) of each Attempt whose parent task is live or
   * unreadable, then starts the reconciliation of the Attempts that no Run reattaches, one fiber per
   * Worker, without waiting for any Worker.
   */
  readonly start: Effect.Effect<void, RunStoreError>;
  /** Completes once `start` has kept the live Attempts and listed the others. */
  readonly listed: Effect.Effect<void>;
  /** Completes once every Attempt is reconciled, or kept because its Worker didn't answer. */
  readonly settled: Effect.Effect<void>;
  /** Completes once each Attempt on `itemKey` is reconciled or kept, as `settled` does for all. */
  readonly settledOn: (itemKey: ItemKey) => Effect.Effect<void>;
  /**
   * Ends the waits for an Attempt that was reconciled, by startup or by a Run that closed it before
   * its Worker answered. Does nothing for an Attempt that no wait is for.
   */
  readonly reconciled: (attemptId: AttemptId) => Effect.Effect<void>;
  /**
   * Completes once a Run on `itemKey` can continue: each Attempt there is reconciled, or
   * `reattaches` returns true, because a reattachment starts no parent task and needs no salvage.
   */
  readonly admits: <E>(
    itemKey: ItemKey,
    reattaches: Effect.Effect<boolean, E>,
  ) => Effect.Effect<void, E>;
}

/**
 * Runs the startup reconciliation of `checkouts` in the background, for all Workers at once, and
 * lets each Run wait for the Attempts on its own Item. `unstopped` receives each closed Attempt
 * whose parent task isn't confirmed stopped.
 */
export const startupRecoveryFor = Effect.fn("StartupRecovery.for")(function* (
  checkouts: {
    readonly atStartup: () => Effect.Effect<ReadonlyArray<WorkerRecovery>, RunStoreError>;
    readonly reconcileWorker: (
      recovery: WorkerRecovery,
      observer: WorkerRecoveryObserver,
    ) => Effect.Effect<void>;
  },
  unstopped: (attempt: SalvageCandidate) => Effect.Effect<void>,
): Effect.fn.Return<StartupRecovery, never, Scope.Scope> {
  const scope = yield* Effect.scope;
  const pending = yield* Ref.make<ReadonlyMap<AttemptId, Pending>>(new Map());
  const listed = yield* Deferred.make<void>();
  const settled = yield* Deferred.make<void>();
  // The first defect that ended the reconciliation on a Worker, which can come after `settled`.
  const defect = yield* Ref.make(Option.none<Cause.Cause<never>>());

  const settle = (attemptId: AttemptId) =>
    Ref.get(pending).pipe(
      Effect.flatMap((attempts) => {
        const attempt = attempts.get(attemptId);
        return attempt === undefined
          ? Effect.void
          : Effect.asVoid(Deferred.succeed(attempt.settled, undefined));
      }),
    );

  const reconciled = (attemptId: AttemptId) =>
    Effect.gen(function* () {
      const attempt = (yield* Ref.get(pending)).get(attemptId);
      if (attempt === undefined) return;
      yield* Ref.update(pending, (attempts) => without(attempts, attemptId));
      yield* Deferred.succeed(attempt.settled, undefined);
      yield* Deferred.succeed(attempt.reconciled, undefined);
    });

  /** Ends the waits for the Attempts of a Worker that aren't reconciled, with the defect in `cause`. */
  const abandon = Effect.fn("StartupRecovery.abandon")(function* (
    { worker, attempts }: WorkerRecovery,
    cause: Cause.Cause<never>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    yield* Ref.update(
      defect,
      Option.orElseSome(() => cause),
    );
    // An Attempt that was kept has already completed its `settled`, so a later wait gets a new one.
    const failed = yield* Deferred.make<void>();
    yield* Deferred.failCause(failed, cause);
    const ids = new Set(attempts.map(({ attemptId }) => attemptId));
    const abandoned = yield* Ref.modify(pending, (current) => {
      const left = [...current].filter(([attemptId]) => ids.has(attemptId));
      const held = left.map(
        ([attemptId, attempt]) => [attemptId, { ...attempt, settled: failed }] as const,
      );
      return [left.map(([, attempt]) => attempt), new Map([...current, ...held])];
    });
    yield* Effect.logError(
      "Startup reconciliation stopped on a Worker on an unexpected error; until the next start, no Attempt starts on the Items of its remaining Attempts, and no sweep removes a machine that one of them may need",
      { worker, attempts: abandoned.length, cause },
    );
    yield* Effect.forEach(
      abandoned,
      ({ settled, reconciled }) =>
        Effect.all([Deferred.failCause(settled, cause), Deferred.failCause(reconciled, cause)]),
      { discard: true },
    );
  });

  const start = Effect.gen(function* () {
    const workers = yield* checkouts.atStartup();
    const attempts = workers.flatMap(({ attempts }) => attempts);
    const entries = yield* Effect.forEach(attempts, ({ attemptId, itemKey }) =>
      Effect.all([Deferred.make<void>(), Deferred.make<void>()]).pipe(
        Effect.map(
          ([settled, reconciled]) => [attemptId, { itemKey, settled, reconciled }] as const,
        ),
      ),
    );
    yield* Ref.set(pending, new Map(entries));
    yield* Effect.forEach(
      workers,
      (recovery) =>
        checkouts.reconcileWorker(recovery, { settle, reconciled, unstopped }).pipe(
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : abandon(recovery, cause),
          ),
          Effect.forkIn(scope),
        ),
      { discard: true },
    );
    yield* Effect.forEach(entries, ([, attempt]) => Deferred.await(attempt.settled), {
      discard: true,
    }).pipe(Deferred.into(settled), Effect.forkIn(scope));
    yield* Deferred.succeed(listed, undefined);
  }).pipe(Effect.withSpan("StartupRecovery.start"));

  const onItem = (itemKey: ItemKey) =>
    Deferred.await(listed).pipe(
      Effect.andThen(Ref.get(pending)),
      Effect.map((attempts) =>
        [...attempts.values()].filter((attempt) => attempt.itemKey === itemKey),
      ),
    );

  return {
    start,
    listed: Deferred.await(listed),
    settled: Deferred.await(settled).pipe(
      Effect.andThen(Ref.get(defect)),
      Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: Effect.failCause })),
    ),
    settledOn: (itemKey) =>
      onItem(itemKey).pipe(
        Effect.flatMap(Effect.forEach(({ settled }) => Deferred.await(settled), { discard: true })),
      ),
    reconciled,
    admits: Effect.fn("StartupRecovery.admits")(function* (itemKey, reattaches) {
      const attempts = yield* onItem(itemKey);
      if (attempts.length === 0 || (yield* reattaches)) return;
      yield* Effect.logInfo(
        "The Run waits until startup has reconciled the earlier Attempts on its Item",
        { itemKey, attempts: attempts.length },
      );
      yield* Effect.forEach(attempts, ({ reconciled }) => Deferred.await(reconciled), {
        discard: true,
      });
    }),
  };
});
