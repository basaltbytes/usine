import { InstanceScope } from "@usine/core/access";
import {
  ActivityActor,
  ActivityCategory,
  ActivityEvent,
  ActivitySequence,
  activityCategory,
  isActivityFailure,
} from "@usine/core/activity";
import type { ChangeAudience } from "@usine/core/changes";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { StreamName } from "@usine/core/plugin";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { type DateTime, Effect, Option, Schema } from "effect";
import type { RunDatabaseClient } from "../database/database.ts";
import { jsonArrayValues, jsonExtract, jsonObject, startsWith } from "../database/dialect.ts";
import { activity, itemProjections, runs, triggerEvents } from "../database/schema.ts";
import type { RecordChange } from "../store/changes.ts";
import { encodeDateTime } from "../store/codec.ts";
import type {
  ActivityDraft,
  ActivityEntry,
  ActivityPage,
  ActivityQuery,
  ActivityScope,
} from "./model.ts";

const ActivityRow = Schema.Struct({
  sequence: ActivitySequence,
  category: ActivityCategory,
  failed: Schema.Boolean,
  at: Schema.DateTimeUtcFromString,
  repository: Schema.OptionFromNullOr(RepositoryName),
  itemKey: Schema.OptionFromNullOr(ItemKey),
  run: Schema.OptionFromNullOr(RunId),
  loop: Schema.OptionFromNullOr(LoopName),
  actor: Schema.OptionFromNullOr(ActivityActor),
  event: ActivityEvent,
  stream: Schema.NullOr(StreamName),
  shown: Schema.fromJsonString(Schema.Struct({ title: Schema.Json, url: Schema.Json })),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ActivityRow));

/** Returns the writes of the activity log that run on the caller's transaction. */
export const activityWrites = (
  database: RunDatabaseClient,
  record: RecordChange = () => Effect.void,
) => {
  /** Stores the entry and records its change, which reaches readers once the transaction commits. */
  const append = Effect.fn("ActivityLog.append")(function* (draft: ActivityDraft) {
    const { event } = draft;
    const repository = Option.getOrNull(draft.repository);
    const fields = {
      type: event.type,
      repository,
      itemKey: Option.getOrNull(draft.itemKey),
      runId: Option.getOrNull(draft.run),
      loop: Option.getOrNull(draft.loop),
    };
    yield* Effect.annotateCurrentSpan(fields);
    const [stored] = yield* database
      .insert(activity)
      .values({
        type: event.type,
        category: activityCategory(event.type),
        failed: isActivityFailure(event),
        at: encodeDateTime(draft.at),
        repository,
        itemKey: fields.itemKey,
        runId: fields.runId,
        loopName: fields.loop,
        actorJson: Option.getOrNull(draft.actor),
        detailsJson: event.details,
        onceKey: Option.getOrNull(draft.onceKey),
      })
      .onConflictDoNothing({ target: activity.onceKey })
      .returning({ sequence: activity.sequence })
      .execute();
    if (stored === undefined) {
      yield* Effect.logInfo("Activity entry skipped; the log already has the event", fields);
      return;
    }
    const audience: ChangeAudience =
      repository === null ? InstanceScope.make() : { _tag: "Repository", repository };
    yield* record({ audience, target: { kind: "activity-entry", id: String(stored.sequence) } });
    yield* Effect.logDebug("Activity entry stored", { ...fields, sequence: stored.sequence });
  });

  /** Appends an event of a stored run, with the run's repository, item, and loop. */
  const appendForRun = Effect.fn("ActivityLog.appendForRun")(function* (
    runId: RunId,
    entry: Pick<ActivityDraft, "event" | "at" | "actor">,
  ) {
    yield* Effect.annotateCurrentSpan({ runId });
    const [subject] = yield* database
      .select({
        repository: runs.repository,
        itemKey: triggerEvents.itemKey,
        loop: runs.loopName,
      })
      .from(runs)
      .innerJoin(triggerEvents, eq(triggerEvents.eventId, runs.eventId))
      .where(eq(runs.runId, runId))
      .execute();
    // The write that caused the event fails for an unknown run, so there is nothing to log.
    if (subject === undefined) return;
    yield* append({
      ...entry,
      repository: Option.some(subject.repository),
      itemKey: Option.some(subject.itemKey),
      run: Option.some(runId),
      loop: Option.some(subject.loop),
      onceKey: Option.none(),
    });
  });

  return { append, appendForRun } as const;
};

const inRepositories = (column: SQLWrapper, repositories: ReadonlyArray<RepositoryName>) =>
  sql`lower(${column}) in (${jsonArrayValues(repositories.map(canonicalRepositoryName))})`;

/** Returns the join to the entry's stored item that `scope` shows, and the item's key in the row. */
const readableItem = (scope: ActivityScope) => {
  const stored = eq(itemProjections.itemKey, activity.itemKey);
  if (scope._tag === "Instance") return { on: stored, itemKey: activity.itemKey };
  const readable = or(
    isNull(itemProjections.repository),
    inRepositories(itemProjections.repository, scope.repositories),
  );
  // The joined key is null for an item that the scope hides.
  return { on: and(stored, readable), itemKey: itemProjections.itemKey };
};

const conditions = (query: ActivityQuery) => {
  const { cursor, scope } = query;
  return and(
    cursor._tag === "Before" ? lt(activity.sequence, cursor.sequence) : undefined,
    cursor._tag === "After" ? gt(activity.sequence, cursor.sequence) : undefined,
    scope._tag === "Repositories"
      ? inRepositories(activity.repository, scope.repositories)
      : undefined,
    ...Option.toArray(query.categories).map((categories) =>
      inArray(activity.category, [...categories]),
    ),
    ...Option.toArray(query.project).map(({ name, repositories }) =>
      or(
        inRepositories(activity.repository, repositories),
        and(isNull(activity.repository), startsWith(activity.loopName, `${name}/`)),
      ),
    ),
    ...Option.toArray(query.itemKey).map((itemKey) =>
      and(eq(activity.itemKey, itemKey), isNotNull(readableItem(scope).itemKey)),
    ),
    ...Option.toArray(query.run).map((runId) => eq(activity.runId, runId)),
    ...Option.toArray(query.failed).map((failed) => eq(activity.failed, failed)),
  );
};

/** Reads one page. Every condition is in the query, so a hidden entry never shortens the page. */
export const readActivity = Effect.fn("ActivityLog.read")(function* (
  database: RunDatabaseClient,
  query: ActivityQuery,
) {
  const item = readableItem(query.scope);
  const rows = yield* database
    .select({
      sequence: activity.sequence,
      type: activity.type,
      category: activity.category,
      failed: activity.failed,
      at: activity.at,
      repository: activity.repository,
      itemKey: item.itemKey,
      run: activity.runId,
      loop: activity.loopName,
      actor: activity.actorJson,
      details: activity.detailsJson,
      stream: itemProjections.stream,
      shown: jsonObject([
        ["title", jsonExtract(itemProjections.payloadJson, "$.title")],
        ["url", jsonExtract(itemProjections.payloadJson, "$.url")],
      ]),
    })
    .from(activity)
    .leftJoin(itemProjections, item.on)
    .where(conditions(query))
    .orderBy(query.cursor._tag === "After" ? asc(activity.sequence) : desc(activity.sequence))
    .limit(query.limit + 1)
    .execute();
  const decoded = yield* decodeRows(
    rows.slice(0, query.limit).map(({ type, details, ...row }) => ({
      ...row,
      event: { type, details },
    })),
    { onExcessProperty: "error" },
  );
  const entries = decoded.map(({ stream, shown, ...row }): ActivityEntry => ({
    ...row,
    item: stream === null ? Option.none() : Option.some({ stream, ...shown }),
  }));
  const page: ActivityPage = { entries, more: rows.length > query.limit };
  return page;
});

/** Deletes the entries of events before `before` and returns how many. */
export const sweepActivity = Effect.fn("ActivityLog.delete")(function* (
  database: RunDatabaseClient,
  before: DateTime.Utc,
) {
  const deleted = yield* database
    .delete(activity)
    .where(lt(activity.at, encodeDateTime(before)))
    .returning({ sequence: activity.sequence })
    .execute();
  return deleted.length;
});
