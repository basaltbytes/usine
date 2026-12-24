import { ChangeBus } from "@usine/core/changes";
import { LoopName } from "@usine/core/loop";
import { ActingMember } from "@usine/core/operator";
import { asc, eq } from "drizzle-orm";
import { Context, DateTime, Duration, Effect, Layer, Option, TxRef } from "effect";
import { memberActor } from "../activity/model.ts";
import { activityWrites } from "../activity/queries.ts";
import { RunDatabase } from "../database/database.ts";
import { loopRuntime } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { resubscribe } from "../loop-subscriptions/queries.ts";
import { changeTransaction } from "../store/changes.ts";
import { LoopRuntimeState } from "./model.ts";

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    effect.pipe(Effect.mapError((cause) => EnginePersistenceError.make({ operation, cause })));

/**
 * How often a wait for the unpause reads the Loop's state again, so a write through another
 * instance or process, such as a configuration commit that removes the Loop, ends it.
 */
const recheckEvery = Duration.minutes(1);

const makeLoopControl = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  // Counts the state changes this service wrote, so a Run held by a pause wakes on each of them.
  const writes = yield* TxRef.make(0);

  const stateFor = Effect.fn("LoopControl.stateFor")(function* (loop: LoopName) {
    yield* Effect.annotateCurrentSpan({ loop });
    const rows = yield* database
      .select({ loop: loopRuntime.loopName, paused: loopRuntime.paused })
      .from(loopRuntime)
      .where(eq(loopRuntime.loopName, loop))
      .limit(1)
      .execute();
    const stored = rows[0];
    return stored === undefined
      ? LoopRuntimeState.make({ loop, paused: false })
      : LoopRuntimeState.make(stored);
  }, persistence("read loop runtime state"));

  const states = Effect.fn("LoopControl.states")(function* () {
    const rows = yield* database
      .select({ loop: loopRuntime.loopName, paused: loopRuntime.paused })
      .from(loopRuntime)
      .orderBy(asc(loopRuntime.loopName))
      .execute();
    return rows.map((row) => LoopRuntimeState.make(row));
  }, persistence("list loop runtime states"));

  const write = Effect.fn("LoopControl.write")(function* (next: LoopRuntimeState) {
    yield* Effect.annotateCurrentSpan({ loop: next.loop });
    const member = yield* ActingMember;
    const written = yield* changeTransaction(
      database,
      bus,
    )((transaction, record) =>
      Effect.gen(function* () {
        const current = yield* stateFor(next.loop);
        if (current.paused === next.paused) return false;
        const now = yield* DateTime.now;
        if (!next.paused) yield* resubscribe(transaction, next.loop, now);
        yield* transaction
          .insert(loopRuntime)
          .values({ loopName: next.loop, paused: next.paused })
          .onConflictDoUpdate({
            target: loopRuntime.loopName,
            set: { paused: next.paused },
          })
          .execute();
        // A loop can span repositories, so its entries belong to the instance.
        yield* activityWrites(transaction, record).append({
          event: { type: next.paused ? "loop.paused" : "loop.resumed", details: {} },
          at: now,
          actor: memberActor(member),
          repository: Option.none(),
          itemKey: Option.none(),
          run: Option.none(),
          loop: Option.some(next.loop),
          onceKey: Option.none(),
        });
        yield* record({
          audience: { _tag: "Loop", loop: next.loop },
          target: { kind: "configuration", id: "instance" },
        });
        return true;
      }),
    ).pipe(persistence("write loop runtime state"));
    if (!written) {
      yield* Effect.logDebug("Loop runtime state was already set", {
        loop: next.loop,
        paused: next.paused,
      });
      return next;
    }
    yield* TxRef.update(writes, (count) => count + 1);
    yield* Effect.logInfo(next.paused ? "Loop paused" : "Loop unpaused", {
      loop: next.loop,
      paused: next.paused,
      member: Option.getOrNull(member),
    });
    return next;
  });

  const awaitUnpaused = Effect.fn("LoopControl.awaitUnpaused")(function* (loop: LoopName) {
    yield* Effect.annotateCurrentSpan({ loop });
    while (true) {
      // Read before the state, so a write between the two wakes the wait below.
      const seen = yield* TxRef.get(writes);
      if (!(yield* stateFor(loop)).paused) return;
      yield* Effect.tx(
        Effect.gen(function* () {
          if ((yield* TxRef.get(writes)) === seen) return yield* Effect.txRetry;
        }),
      ).pipe(Effect.timeoutOption(recheckEvery));
    }
  });

  return {
    awaitUnpaused,
    isPaused: Effect.fn("LoopControl.isPaused")(function* (loop: LoopName) {
      return (yield* stateFor(loop)).paused;
    }),
    pause: Effect.fn("LoopControl.pause")((loop: LoopName) =>
      write(LoopRuntimeState.make({ loop, paused: true })),
    ),
    states: states(),
    unpause: Effect.fn("LoopControl.unpause")((loop: LoopName) =>
      write(LoopRuntimeState.make({ loop, paused: false })),
    ),
  } as const;
});

/**
 * The service that records whether each Loop is paused, without changing Runs or Loop files. A
 * paused Loop opens no new Run and starts no Attempt; an Attempt that already runs finishes.
 */
export class LoopControl extends Context.Service<
  LoopControl,
  {
    /**
     * Waits until the Loop isn't paused. Returns at once if it isn't. Wakes on each pause or
     * unpause that this service writes, and reads the state again every minute, so a write
     * through another instance or process ends the wait within a minute.
     */
    readonly awaitUnpaused: (loop: LoopName) => Effect.Effect<void, EnginePersistenceError>;
    /** Returns whether the Loop is paused; a Loop without recorded state isn't paused. */
    readonly isPaused: (loop: LoopName) => Effect.Effect<boolean, EnginePersistenceError>;
    /** Pauses the Loop: it opens no new Run and starts no Attempt until it is unpaused. */
    readonly pause: (loop: LoopName) => Effect.Effect<LoopRuntimeState, EnginePersistenceError>;
    /** Reads the recorded runtime states by Loop name, omitting Loops without stored state. */
    readonly states: Effect.Effect<ReadonlyArray<LoopRuntimeState>, EnginePersistenceError>;
    /**
     * Lets the Loop open new Runs and start Attempts again. Its subscription starts again now, so
     * a stream without backfill skips the items that last changed while it was paused.
     */
    readonly unpause: (loop: LoopName) => Effect.Effect<LoopRuntimeState, EnginePersistenceError>;
  }
>()("@usine/engine/loop-control/loop-control/LoopControl") {
  /** Persists loop pause states in the supplied runtime database. */
  static readonly layer = Layer.effect(LoopControl, makeLoopControl);
}

export { LoopRuntimeState } from "./model.ts";
