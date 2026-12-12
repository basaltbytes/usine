import {
  FactoryDepth,
  type FactoryEvent,
  FactoryEventCursor,
  type FactoryEventSequence,
  FactoryEventSchema,
  type FactoryEventKind,
  NeedClosed,
  NeedOpened,
  type NeedSnapshot,
  factorySource,
} from "@usine/core/factory-event";
import { jsonKey } from "@usine/core/json-key";
import { ItemRef, sourceItemKey } from "@usine/core/item";
import { and, desc, eq, gt, inArray, like, lt, ne, or, not, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase, type RunDatabaseClient } from "./database/database.ts";
import { cursors, factoryEvents as rows, runs, triggerEvents } from "./database/schema.ts";
import type { RunStoreError } from "./engine/error.ts";
import { persistence } from "./store/codec.ts";

const tags = {
  "run.closed": "RunClosed",
  "need.opened": "NeedOpened",
  "need.closed": "NeedClosed",
} as const;
const decode = Effect.fn("FactoryEvents.decode")(function* (row: typeof rows.$inferSelect) {
  const { kind, sequence, depth, recordedAt, baseline, payloadJson } = row;
  const event = yield* Schema.decodeUnknownEffect(FactoryEventSchema)({
    ...payloadJson,
    _tag: tags[kind],
    sequence,
    depth,
    recordedAt,
  });
  return { event, kind, baseline, payload: payloadJson };
});

const marker = "factory:watching-needs";
const closed = alias(rows, "closed");
const stillOpen = (db: RunDatabaseClient) =>
  notExists(
    db
      .select({ sequence: closed.sequence })
      .from(closed)
      .where(and(eq(closed.kind, "need.closed"), eq(closed.subjectKey, rows.subjectKey))),
  );
const origin = Effect.fn("FactoryEvents.origin")(function* (
  db: RunDatabaseClient,
  need: typeof NeedSnapshot.Type,
) {
  const fallback = {
    depth: FactoryDepth.make(1),
    subject: need.subject,
    itemKey: Option.match(need.subject, {
      onSome: (subject) => subject.key,
      onNone: () => sourceItemKey(factorySource, ["need", need.id]),
    }),
  };
  if (Option.isNone(need.run)) return fallback;
  const runId = need.run.value;
  yield* Effect.annotateCurrentSpan({ runId, need: need.id });
  const [row] = yield* db
    .select({
      depth: triggerEvents.factoryDepth,
      subject: triggerEvents.subjectJson,
      itemKey: triggerEvents.itemKey,
    })
    .from(runs)
    .innerJoin(triggerEvents, eq(runs.eventId, triggerEvents.eventId))
    .where(eq(runs.runId, runId))
    .execute();
  if (row === undefined) {
    yield* Effect.logWarning("Could not find the run for a need", { runId, need: need.id });
    return fallback;
  }
  const subject = yield* Schema.decodeUnknownEffect(Schema.OptionFromNullOr(ItemRef))(row.subject);
  return { depth: FactoryDepth.make(row.depth + 1), subject, itemKey: row.itemKey };
});
const tail = (db: RunDatabaseClient) =>
  db
    .select({ sequence: rows.sequence })
    .from(rows)
    .orderBy(desc(rows.sequence))
    .limit(1)
    .execute()
    .pipe(
      Effect.map((entries) => entries[0]?.sequence ?? 0),
      Effect.flatMap(Schema.decodeUnknownEffect(FactoryEventCursor)),
    );
const make = Effect.gen(function* () {
  const db = yield* RunDatabase;
  const latest = tail(db).pipe(persistence("read factory event tail"));
  const after = Effect.fn("FactoryEvents.after")(function* (
    sequence: FactoryEventCursor,
    kinds: ReadonlyArray<FactoryEventKind>,
  ) {
    yield* Effect.annotateCurrentSpan({ sequence });
    const batch = yield* db
      .select()
      .from(rows)
      .where(and(gt(rows.sequence, sequence), inArray(rows.kind, [...kinds])))
      .orderBy(rows.sequence)
      .limit(100)
      .execute();
    return yield* Effect.forEach(batch, decode);
  }, persistence("read factory events"));
  const current = Effect.fn("FactoryEvents.current")(function* (
    sequence: FactoryEventSequence,
    kind: "run.closed" | "need.opened",
  ) {
    yield* Effect.annotateCurrentSpan({ sequence, kind });
    const [row] = yield* db
      .select()
      .from(rows)
      .where(
        and(
          eq(rows.sequence, sequence),
          eq(rows.kind, kind),
          kind === "need.opened" ? stillOpen(db) : undefined,
        ),
      )
      .execute();
    return Option.fromUndefinedOr(row?.payloadJson);
  }, persistence("recheck a factory event"));
  const reconcile = Effect.fn("FactoryEvents.reconcile")(function* (
    needs: ReadonlyArray<typeof NeedSnapshot.Type>,
  ) {
    const now = yield* DateTime.now;
    const recordedAt = DateTime.formatIso(now);
    yield* db.transaction((tx) =>
      Effect.gen(function* () {
        const [watching] = yield* tx
          .select()
          .from(cursors)
          .where(eq(cursors.cursorKey, marker))
          .execute();
        const baseline = watching === undefined;
        const opened = yield* tx
          .select()
          .from(rows)
          .where(and(eq(rows.kind, "need.opened"), stillOpen(tx)))
          .execute();
        const pending = new Map(needs.map((need) => [jsonKey([need.id, need.revision]), need]));
        const remaining = [];
        for (const { payloadJson, subjectKey, depth, baseline } of opened) {
          const payload = yield* Schema.decodeUnknownEffect(NeedClosed)(payloadJson);
          if (!pending.delete(jsonKey([payload.id, payload.revision])))
            remaining.push({ subjectKey, depth, baseline, payloadJson: payload });
        }
        const episode = pending.size > 0 ? yield* tail(tx) : 0;
        for (const need of pending.values()) {
          const subjectKey = jsonKey([need.id, need.revision, episode]);
          const { depth, ...item } = yield* origin(tx, need);
          const payloadJson = yield* Schema.encodeEffect(NeedOpened)({ ...need, ...item });
          yield* tx
            .insert(rows)
            .values({ kind: "need.opened", subjectKey, payloadJson, depth, baseline, recordedAt })
            .onConflictDoNothing()
            .execute();
        }
        for (const closing of remaining) {
          yield* tx
            .insert(rows)
            .values({ kind: "need.closed", ...closing, recordedAt })
            .onConflictDoNothing()
            .execute();
        }
        if (baseline)
          yield* tx
            .insert(cursors)
            .values({ cursorKey: marker, valueJson: true })
            .onConflictDoNothing()
            .execute();
        yield* Effect.logDebug("Compared factory needs", {
          baseline,
          needs: needs.length,
          opened: pending.size,
          closed: remaining.length,
        });
      }),
    );
  }, persistence("record need changes"));
  const prune = Effect.fn("FactoryEvents.prune")(function* (keep: ReadonlySet<string>) {
    const known = yield* db
      .select({ key: cursors.cursorKey })
      .from(cursors)
      .where(like(cursors.cursorKey, "factory-events:%"))
      .execute();
    for (const { key } of known)
      if (!keep.has(key)) {
        yield* Effect.logInfo("Removed a factory listener cursor", { key });
        yield* db.delete(cursors).where(eq(cursors.cursorKey, key)).execute();
      }
  }, persistence("remove obsolete listener cursors"));
  const sweep = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const before = DateTime.formatIso(DateTime.subtract(now, { days: 30 }));
    yield* db
      .delete(rows)
      .where(and(lt(rows.recordedAt, before), or(ne(rows.kind, "need.opened"), not(stillOpen(db)))))
      .execute();
    yield* Effect.logInfo("Expired factory events", { before });
  }).pipe(persistence("expire factory events"), Effect.withSpan("FactoryEvents.sweep"));
  const unwatch = db
    .delete(cursors)
    .where(eq(cursors.cursorKey, marker))
    .returning({ key: cursors.cursorKey })
    .execute()
    .pipe(
      Effect.flatMap((removed) =>
        removed.length > 0 ? Effect.logInfo("Stopped watching needs", { marker }) : Effect.void,
      ),
      persistence("stop watching needs"),
    );
  return { after, latest, current, reconcile, unwatch, prune, sweep };
});
interface OutboxRow {
  readonly event: FactoryEvent;
  readonly kind: FactoryEventKind;
  readonly baseline: boolean;
  readonly payload: Schema.JsonObject;
}

export class FactoryEvents extends Context.Service<
  FactoryEvents,
  {
    readonly latest: Effect.Effect<FactoryEventCursor, RunStoreError>;
    readonly after: (
      sequence: FactoryEventCursor,
      kinds: ReadonlyArray<FactoryEventKind>,
    ) => Effect.Effect<ReadonlyArray<OutboxRow>, RunStoreError>;
    readonly current: (
      sequence: FactoryEventSequence,
      kind: "run.closed" | "need.opened",
    ) => Effect.Effect<Option.Option<Schema.JsonObject>, RunStoreError>;
    readonly reconcile: (
      needs: ReadonlyArray<typeof NeedSnapshot.Type>,
    ) => Effect.Effect<void, RunStoreError>;
    readonly unwatch: Effect.Effect<void, RunStoreError>;
    readonly prune: (keep: ReadonlySet<string>) => Effect.Effect<void, RunStoreError>;
    readonly sweep: Effect.Effect<void, RunStoreError>;
  }
>()("@usine/engine/factory-events/FactoryEvents") {
  static readonly layer = Layer.effect(FactoryEvents, make);
}
