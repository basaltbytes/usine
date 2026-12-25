import { Context, Deferred, type Duration, Effect, Layer, Option, TxRef } from "effect";

interface Work {
  /** Set once the handover begins: no further turn starts. */
  readonly closing: boolean;
  /** Set once the handover ends: no further call starts. */
  readonly closed: boolean;
  readonly turns: number;
  readonly calls: number;
}

/**
 * The supervisor work of this process that a restart waits for: running turns, and the calls that
 * members allowed. The host ends it with `finish` before it closes the runtime. A turn that didn't
 * start stays queued, and one that `finish` cuts runs again after the next start.
 */
export class SupervisorHandover extends Context.Service<
  SupervisorHandover,
  {
    /**
     * Completes once turns and calls can start. It waits while the host can still replace this
     * process and its database with an earlier version, which would run them again.
     */
    readonly released: Effect.Effect<void>;
    /**
     * Runs a turn. Returns `None` without running it once the handover began, and interrupts it and
     * returns `None` when the handover reaches its limit first.
     */
    readonly turn: <A, E, R>(run: Effect.Effect<A, E, R>) => Effect.Effect<Option.Option<A>, E, R>;
    /** Runs an allowed call. Once the handover ended, never starts it, until interrupted. */
    readonly call: <A, E, R>(run: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /**
     * Starts no further turn, and waits at most `limit` for the running turns and calls. Then cuts
     * the turns that still run. Calls that still run go on until the runtime closes.
     */
    readonly finish: (limit: Duration.Input) => Effect.Effect<void>;
  }
>()("@usine/orchestrator/conversation/handover/SupervisorHandover") {
  /** Provides the handover of a process whose turns and calls can start once `released` completes. */
  static readonly layer = (released: Effect.Effect<void> = Effect.void) =>
    Layer.effect(SupervisorHandover, makeHandover(released));
}

const makeHandover = Effect.fn("SupervisorHandover.make")(function* (
  released: Effect.Effect<void>,
) {
  const work = yield* TxRef.make<Work>({ closing: false, closed: false, turns: 0, calls: 0 });
  /** Completed when the handover reaches its limit, which cuts the running turns. */
  const cut = yield* Deferred.make<void>();

  /** Runs `run` counted under `kind`, unless `refused` says that it can't start. */
  const counted = <A, E, R>(
    kind: "turns" | "calls",
    refused: (current: Work) => boolean,
    run: Effect.Effect<A, E, R>,
  ) =>
    Effect.acquireUseRelease(
      TxRef.modify(work, (current) =>
        refused(current) ? [false, current] : [true, { ...current, [kind]: current[kind] + 1 }],
      ),
      (started) => (started ? Effect.asSome(run) : Effect.succeedNone),
      (started) =>
        started
          ? TxRef.update(work, (current) => ({ ...current, [kind]: current[kind] - 1 }))
          : Effect.void,
    );

  const close = TxRef.update(work, (current) => ({ ...current, closed: true }));
  /** Closes in the transaction that finds nothing running, so that no call starts in between. */
  const closeOnceIdle = Effect.gen(function* () {
    const { turns, calls } = yield* TxRef.get(work);
    if (turns > 0 || calls > 0) return yield* Effect.txRetry;
    yield* close;
  });

  return {
    released,
    turn: <A, E, R>(run: Effect.Effect<A, E, R>) =>
      counted(
        "turns",
        ({ closing }) => closing,
        Effect.raceFirst(Effect.asSome(run), Deferred.await(cut).pipe(Effect.as(Option.none<A>()))),
      ).pipe(Effect.map(Option.flatten)),
    call: <A, E, R>(run: Effect.Effect<A, E, R>) =>
      counted("calls", ({ closed }) => closed, run).pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
      ),
    finish: Effect.fn("SupervisorHandover.finish")(function* (limit: Duration.Input) {
      yield* TxRef.update(work, (current) => ({ ...current, closing: true }));
      const { turns, calls } = yield* TxRef.get(work);
      yield* Effect.logInfo("Supervisor handover started; no further turn starts", {
        turns,
        calls,
      });
      const finished = yield* closeOnceIdle.pipe(Effect.tx, Effect.timeoutOption(limit));
      if (Option.isSome(finished))
        return yield* Effect.logInfo("Supervisor handover completed; every turn ended");
      yield* close;
      const left = yield* TxRef.get(work);
      yield* Deferred.succeed(cut, undefined);
      yield* Effect.logWarning(
        "Supervisor handover reached its limit; the next start runs the cut turns again",
        { turns: left.turns, calls: left.calls },
      );
    }),
  };
});
