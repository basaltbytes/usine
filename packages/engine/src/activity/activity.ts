import { ChangeBus } from "@usine/core/changes";
import { Context, DateTime, Duration, Effect, Layer, Schedule } from "effect";
import { RunDatabase } from "../database/database.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { changeTransaction } from "../store/changes.ts";
import {
  ACTIVITY_RETENTION,
  type ActivityDraft,
  type ActivityPage,
  type ActivityQuery,
} from "./model.ts";
import { activityWrites, readActivity, sweepActivity } from "./queries.ts";

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

const makeActivityLog = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  return {
    append: Effect.fn("ActivityLog.appendAlone")(function* (draft: ActivityDraft) {
      yield* Effect.annotateCurrentSpan({ type: draft.event.type });
      yield* changeTransaction(
        database,
        bus,
      )((transaction, record) => activityWrites(transaction, record).append(draft));
    }, persistence("append activity entry")),
    page: Effect.fn("ActivityLog.page")(function* (query: ActivityQuery) {
      yield* Effect.annotateCurrentSpan({ cursor: query.cursor._tag, limit: query.limit });
      return yield* readActivity(database, query);
    }, persistence("read activity log")),
    sweep: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const before = DateTime.subtractDuration(now, ACTIVITY_RETENTION);
      yield* Effect.annotateCurrentSpan({ before: DateTime.formatIso(before) });
      const deleted = yield* sweepActivity(database, before);
      yield* Effect.logInfo("Deleted expired activity entries", {
        deleted,
        before: DateTime.formatIso(before),
      });
      return deleted;
    }).pipe(Effect.withSpan("ActivityLog.sweep"), persistence("sweep activity log")),
  } as const;
});

/**
 * The log of what the factory did: one immutable entry for each event, numbered in the order in
 * which usine stored them. A store that records an event as part of its own change appends the
 * entry in that change's transaction, so neither exists without the other.
 */
export class ActivityLog extends Context.Service<
  ActivityLog,
  {
    /** Appends the entry of an event that no stored change records, in a transaction of its own. */
    readonly append: (draft: ActivityDraft) => Effect.Effect<void, EnginePersistenceError>;
    readonly page: (query: ActivityQuery) => Effect.Effect<ActivityPage, EnginePersistenceError>;
    /** Deletes the entries of events older than `ACTIVITY_RETENTION` and returns how many. */
    readonly sweep: Effect.Effect<number, EnginePersistenceError>;
  }
>()("@usine/engine/activity/activity/ActivityLog") {
  /** Stores the log in the supplied runtime database. */
  static readonly layer = Layer.effect(ActivityLog, makeActivityLog);
}

/** Sweeps the log at startup and once a day. */
export const activityRetentionLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const log = yield* ActivityLog;
    yield* log.sweep.pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not delete expired activity entries; the next sweep tries again", {
          operation: error.operation,
          errorTag: error._tag,
        }),
      ),
      Effect.repeat(Schedule.spaced(Duration.days(1))),
      Effect.forkScoped,
    );
  }),
);

export {
  ACTIVITY_RETENTION,
  mergedOnceKey,
  type ActivityCursor,
  type ActivityDraft,
  type ActivityEntry,
  type ActivityItem,
  type ActivityPage,
  type ActivityQuery,
  type ActivityScope,
} from "./model.ts";
