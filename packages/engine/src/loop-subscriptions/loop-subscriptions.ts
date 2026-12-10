import type { LoopName } from "@usine/core/loop";
import { eq, inArray, sql } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { loopSubscriptions } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { LoopSubscription } from "./model.ts";

const SubscriptionRow = Schema.Struct({
  loop: LoopSubscription.fields.loop,
  key: Schema.NullOr(Schema.String),
  since: Schema.DateTimeUtcFromString,
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(SubscriptionRow));

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

/** A Loop that the core reads as subscribed, with the key of its trigger. */
export interface SubscribedTrigger {
  readonly loop: LoopName;
  readonly key: string;
}

const columns = {
  loop: loopSubscriptions.loopName,
  key: loopSubscriptions.key,
  since: loopSubscriptions.since,
};

const makeLoopSubscriptions = Effect.gen(function* () {
  const database = yield* RunDatabase;

  const read = (loops: ReadonlyArray<LoopName>) =>
    Effect.gen(function* () {
      const rows = yield* database
        .select(columns)
        .from(loopSubscriptions)
        .where(inArray(loopSubscriptions.loopName, [...loops]))
        .execute();
      return yield* decodeRows(rows, { onExcessProperty: "error" });
    });

  const subscribe = Effect.fn("LoopSubscriptions.subscribe")(function* (
    triggers: ReadonlyArray<SubscribedTrigger>,
  ) {
    yield* Effect.annotateCurrentSpan({ loops: triggers.length });
    if (triggers.length === 0) return [];
    const stored = new Map(
      (yield* read(triggers.map(({ loop }) => loop))).map((row) => [row.loop, row]),
    );
    const now = yield* DateTime.now;
    const subscriptions: Array<LoopSubscription> = [];
    for (const { loop, key } of triggers) {
      const previous = stored.get(loop);
      if (previous !== undefined && previous.key === key) {
        subscriptions.push(LoopSubscription.make({ loop, key, since: previous.since }));
        continue;
      }
      // A key that an unpause left unknown keeps the unpause's time; a changed key moves it.
      const written = yield* database
        .insert(loopSubscriptions)
        .values({ loopName: loop, key, since: encodeDateTime(now) })
        .onConflictDoUpdate({
          target: loopSubscriptions.loopName,
          set: {
            key,
            since: sql`CASE WHEN ${loopSubscriptions.key} IS NULL THEN ${loopSubscriptions.since} ELSE excluded.since END`,
          },
        })
        .returning(columns)
        .execute();
      const [row] = yield* decodeRows(written, { onExcessProperty: "error" });
      if (row === undefined) {
        return yield* Effect.die(`The subscription of loop ${loop} returned no row`);
      }
      const subscription = LoopSubscription.make({ loop, key, since: row.since });
      subscriptions.push(subscription);
      const fields = { loop, since: DateTime.formatIso(subscription.since) };
      if (previous === undefined) {
        yield* Effect.logInfo("Loop subscribed to its stream", fields);
      } else if (previous.key === null) {
        yield* Effect.logInfo("Recorded the trigger of a Loop subscribed at its unpause", fields);
      } else {
        yield* Effect.logInfo("Loop's trigger changed; its subscription starts again", fields);
      }
    }
    return subscriptions;
  }, persistence("subscribe loops"));

  const since = Effect.fn("LoopSubscriptions.since")(function* (loop: LoopName) {
    yield* Effect.annotateCurrentSpan({ loop });
    const rows = yield* database
      .select(columns)
      .from(loopSubscriptions)
      .where(eq(loopSubscriptions.loopName, loop))
      .limit(1)
      .execute();
    const [row] = yield* decodeRows(rows, { onExcessProperty: "error" });
    return Option.map(Option.fromUndefinedOr(row), ({ since }) => since);
  }, persistence("read loop subscription"));

  return { subscribe, since } as const;
});

/**
 * The service that records when each Loop last became subscribed to its stream: when it was
 * created, when its trigger key last changed, and when it was last unpaused, whichever is latest.
 * `LoopControl.unpause` moves `since` too.
 */
export class LoopSubscriptions extends Context.Service<
  LoopSubscriptions,
  {
    /**
     * Records each Loop of `triggers` as subscribed with its trigger key, and returns their
     * subscriptions in the same order. `since` becomes now for a Loop without a subscription and
     * for one whose key changed; an unpause's `since` stays when it recorded no key.
     */
    readonly subscribe: (
      triggers: ReadonlyArray<SubscribedTrigger>,
    ) => Effect.Effect<ReadonlyArray<LoopSubscription>, EnginePersistenceError>;
    /** Returns when the Loop last became subscribed, or `None` if it never was. */
    readonly since: (
      loop: LoopName,
    ) => Effect.Effect<Option.Option<DateTime.Utc>, EnginePersistenceError>;
  }
>()("@usine/engine/loop-subscriptions/loop-subscriptions/LoopSubscriptions") {
  /** Stores Loop subscriptions in the supplied runtime database. */
  static readonly layer = Layer.effect(LoopSubscriptions, makeLoopSubscriptions);
}

export { LoopSubscription } from "./model.ts";
