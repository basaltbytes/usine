import {
  FactoryEventSchema,
  type FactoryEventKind,
  NeedClosed,
  NeedOpened,
  RunClosed,
} from "@usine/core/factory-event";
import { jsonKey } from "@usine/core/json-key";
import { ItemRef } from "@usine/core/item";
import type { RunId } from "@usine/core/run";
import { and, desc, eq, gt, inArray, like, lt, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase, type RunDatabaseClient } from "./database/database.ts";
import { cursors, factoryEvents as rows, runs, triggerEvents } from "./database/schema.ts";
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

export const recordClosure = Effect.fn("FactoryEvents.recordClosure")(function* (
  database: RunDatabaseClient,
  payload: typeof RunClosed.Type,
  depth: number,
) {
  const payloadJson = yield* Schema.encodeEffect(RunClosed)(payload);
  const { id, closedAt } = payloadJson.run;
  yield* Effect.annotateCurrentSpan({ id, depth });
  yield* database
    .insert(rows)
    .values({
      kind: "run.closed",
      subjectKey: jsonKey([id, closedAt]),
      payloadJson,
      depth,
      recordedAt: closedAt,
    })
    .onConflictDoNothing()
    .execute();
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
const origin = Effect.fn("FactoryEvents.origin")(function* (db: RunDatabaseClient, runId: RunId) {
  const [row] = yield* db
    .select({ depth: triggerEvents.factoryDepth, subject: triggerEvents.subjectJson })
    .from(runs)
    .innerJoin(triggerEvents, eq(runs.eventId, triggerEvents.eventId))
    .where(eq(runs.runId, runId))
    .execute();
  const subject = yield* Schema.decodeUnknownEffect(Schema.OptionFromNullOr(ItemRef))(
    row?.subject ?? null,
  );
  return { depth: (row?.depth ?? 0) + 1, subject };
});
const make = Effect.gen(function* () {
  const db = yield* RunDatabase;
  const latest = db
    .select({ sequence: rows.sequence })
    .from(rows)
    .orderBy(desc(rows.sequence))
    .limit(1)
    .execute()
    .pipe(
      Effect.map((entries) => entries[0]?.sequence ?? 0),
      persistence("read factory event tail"),
    );
  const after = Effect.fn("FactoryEvents.after")(function* (
    sequence: number,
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
    sequence: number,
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
    needs: ReadonlyArray<typeof NeedOpened.Type>,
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
        const remaining = new Map(opened.map((row) => [row.subjectKey, row]));
        for (const need of needs) {
          const subjectKey = jsonKey([need.id, need.revision]);
          if (remaining.delete(subjectKey)) continue;
          const { depth, subject } = Option.isSome(need.run)
            ? yield* origin(tx, need.run.value)
            : { depth: 1, subject: need.subject };
          const payloadJson = yield* Schema.encodeEffect(NeedOpened)({ ...need, subject });
          yield* tx
            .insert(rows)
            .values({ kind: "need.opened", subjectKey, payloadJson, depth, baseline, recordedAt })
            .onConflictDoNothing()
            .execute();
        }
        for (const { payloadJson, subjectKey, depth } of remaining.values()) {
          const payload = yield* Schema.decodeUnknownEffect(NeedClosed)(payloadJson);
          yield* tx
            .insert(rows)
            .values({
              kind: "need.closed",
              subjectKey,
              payloadJson: payload,
              depth,
              baseline,
              recordedAt,
            })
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
          closed: remaining.size,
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
    yield* db.delete(rows).where(lt(rows.recordedAt, before)).execute();
    yield* Effect.logInfo("Expired factory events", { before });
  }).pipe(persistence("expire factory events"), Effect.withSpan("FactoryEvents.sweep"));
  const unwatch = db
    .delete(cursors)
    .where(eq(cursors.cursorKey, marker))
    .execute()
    .pipe(Effect.asVoid, persistence("stop watching needs"));
  return { after, latest, current, reconcile, unwatch, prune, sweep };
});
export class FactoryEvents extends Context.Service<FactoryEvents, Effect.Success<typeof make>>()(
  "@usine/engine/factory-events/FactoryEvents",
) {
  static readonly layer = Layer.effect(FactoryEvents, make);
}
