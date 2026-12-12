import { alias } from "drizzle-orm/sqlite-core";
import type { AttemptId } from "@usine/core/attempt";
import { EffectKey, GITHUB_LABELS } from "@usine/core/effect";
import type { ItemKey } from "@usine/core/item";
import { LoopLabelChange } from "@usine/core/loop";
import { and, asc, eq, gt, gte, inArray, ne, notExists } from "drizzle-orm";
import { Array as Arr, Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { effectApplications as table } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { LoopLabelRecord } from "./model.ts";

export type Application = typeof table.$inferSelect;
export const latestApplications = (rows: ReadonlyArray<Application>) => [
  ...new Map(rows.map((row) => [row.applicationKey, row])).values(),
];
export const labelRecord = Effect.fn("EffectApplications.labelRecord")(function* (
  row: Application,
) {
  if (row.targetKey === null || row.effect !== GITHUB_LABELS) return Option.none<LoopLabelRecord>();
  const { add, remove } = yield* Schema.decodeUnknownEffect(LoopLabelChange)(row.argsJson);
  const at = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(row.startedAt);
  return Option.some(
    LoopLabelRecord.make({
      runId: row.runId,
      attemptId: row.attemptId,
      loop: row.loopName,
      repository: row.repository,
      itemKey: row.targetKey,
      moment: row.moment,
      at,
      added: row.reverts === null ? add : remove,
      removed: row.reverts === null ? remove : add,
      failure: Option.fromNullOr(row.failure),
    }),
  );
});
const persist = Effect.mapError((cause: unknown) =>
  EnginePersistenceError.make({ operation: "read or write effect applications", cause }),
);
const make = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const history = Effect.fn("EffectApplications.history")(function* (
    ids: ReadonlyArray<AttemptId>,
  ) {
    if (ids.length === 0) return [];
    return yield* database
      .select()
      .from(table)
      .where(inArray(table.attemptId, [...ids]))
      .orderBy(asc(table.applicationId))
      .execute();
  }, persist);
  const labels = (rows: ReadonlyArray<Application>) =>
    Effect.forEach(rows, labelRecord).pipe(Effect.map(Arr.getSomes));
  const newer = alias(table, "newer_application");
  return {
    history,
    // Failed deliveries can outlive the overview's window of recent closed runs.
    failures: database
      .select()
      .from(table)
      .where(
        and(
          eq(table.state, "failed"),
          notExists(
            database
              .select({ id: newer.applicationId })
              .from(newer)
              .where(
                and(
                  eq(newer.applicationKey, table.applicationKey),
                  gt(newer.applicationId, table.applicationId),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(table.applicationId))
      .execute()
      .pipe(persist, Effect.withSpan("EffectApplications.failures")),
    record: Effect.fn("EffectApplications.record")(function* (change: LoopLabelRecord) {
      const at = encodeDateTime(change.at);
      yield* database
        .insert(table)
        .values({
          runId: change.runId,
          attemptId: change.attemptId,
          loopName: change.loop,
          repository: change.repository,
          applicationKey: EffectKey.make(`import:${change.attemptId}:${change.moment}:${at}`),
          origin: "driver",
          effect: GITHUB_LABELS,
          targetKey: change.itemKey,
          moment: change.moment,
          argsJson: { add: change.added, remove: change.removed },
          state: Option.isSome(change.failure) ? "failed" : "applied",
          failure: Option.getOrNull(change.failure),
          startedAt: at,
          endedAt: at,
        })
        .execute();
    }, persist),
    onItem: Effect.fn("EffectApplications.onItem")(function* (
      itemKey: ItemKey,
      since: DateTime.Utc,
    ) {
      const rows = yield* database
        .select()
        .from(table)
        .where(
          and(
            eq(table.targetKey, itemKey),
            eq(table.effect, GITHUB_LABELS),
            ne(table.state, "pending"),
            gte(table.startedAt, encodeDateTime(since)),
          ),
        )
        .orderBy(asc(table.startedAt), asc(table.applicationId))
        .execute();
      return yield* labels(rows);
    }, persist),
    failed: Effect.fn("EffectApplications.failed")(function* (ids: ReadonlyArray<AttemptId>) {
      const rows = yield* history(ids);
      return yield* labels(
        latestApplications(rows)
          .filter((row) => row.state === "failed")
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      );
    }, persist),
  };
});

export class EffectApplications extends Context.Service<
  EffectApplications,
  {
    readonly failures: Effect.Effect<ReadonlyArray<Application>, EnginePersistenceError>;
    readonly history: (
      attempts: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<ReadonlyArray<Application>, EnginePersistenceError>;
    readonly record: (change: LoopLabelRecord) => Effect.Effect<void, EnginePersistenceError>;
    readonly onItem: (
      item: ItemKey,
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<LoopLabelRecord>, EnginePersistenceError>;
    readonly failed: (
      ids: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<ReadonlyArray<LoopLabelRecord>, EnginePersistenceError>;
  }
>()("@usine/engine/effects/applications/EffectApplications") {
  static readonly layer = Layer.effect(EffectApplications, make);
}
