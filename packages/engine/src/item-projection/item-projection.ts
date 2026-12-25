import { itemTarget, projectionTarget } from "./target.ts";
import { ChangeBus, type ChangeTarget, type ScopedChange } from "@usine/core/changes";
import type { PluginName, StreamName } from "@usine/core/plugin";
import type { ItemKey } from "@usine/core/item";
import type { RepositoryName } from "@usine/core/repository";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { distinctFrom } from "../database/dialect.ts";
import { RunDatabase } from "../database/database.ts";
import { itemProjections } from "../database/schema.ts";
import { type EnginePersistenceError, persistence } from "../engine/error.ts";
import { activityWrites } from "../activity/queries.ts";
import { boardMoveWrites } from "../board-moves/queries.ts";
import { EffectApplications } from "../effects/applications.ts";
import { changeTransaction } from "../store/changes.ts";
import { ItemActivity, labelWritesReader, noItemChanges } from "./activity.ts";
import { ItemProjection } from "./model.ts";

const ItemProjectionRow = Schema.Struct(ItemProjection.fields);

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ItemProjectionRow));
const decodeUnsettled = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      itemKey: ItemProjection.fields.itemKey,
      payload: ItemProjection.fields.payload,
    }),
  ),
);
const encodePayload = Schema.encodeEffect(Schema.JsonObject);
const encodeGoneAt = Schema.encodeEffect(ItemProjectionRow.fields.goneAt);

/** The options for listing Item projections, newest first. */
export interface ItemProjectionListOptions {
  readonly source?: PluginName;
  /** The maximum number of projections to return, ordered by ordinal descending. */
  readonly limit: number;
}

const projectionSelection = {
  itemKey: itemProjections.itemKey,
  repository: itemProjections.repository,
  source: itemProjections.source,
  stream: itemProjections.stream,
  settledAt: itemProjections.settledAt,
  ordinal: itemProjections.ordinal,
  contentHash: itemProjections.contentHash,
  payload: itemProjections.payloadJson,
  goneAt: itemProjections.goneAt,
};

const makeReader = Effect.gen(function* () {
  const database = yield* RunDatabase;
  return {
    target: (id: ItemKey) => itemTarget(database, id).pipe(persistence("read item target")),
    get: Effect.fn("ItemProjectionReader.get")(function* (itemKey: ItemKey) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const rows = yield* database
        .select(projectionSelection)
        .from(itemProjections)
        .where(eq(itemProjections.itemKey, itemKey))
        .execute();
      const [row] = yield* decodeRows(rows, { onExcessProperty: "error" });
      return Option.map(Option.fromNullishOr(row), (stored) => ItemProjection.make(stored));
    }, persistence("read item projection")),
    list: Effect.fn("ItemProjectionReader.list")(function* (
      repository: RepositoryName,
      options: ItemProjectionListOptions,
    ) {
      yield* Effect.annotateCurrentSpan({
        repository,
        source: options.source,
        limit: options.limit,
      });
      const rows = yield* database
        .select(projectionSelection)
        .from(itemProjections)
        .where(
          and(
            eq(itemProjections.repository, repository),
            options.source === undefined ? undefined : eq(itemProjections.source, options.source),
          ),
        )
        .orderBy(desc(itemProjections.ordinal))
        .limit(options.limit)
        .execute();

      return (yield* decodeRows(rows, { onExcessProperty: "error" })).map((row) =>
        ItemProjection.make(row),
      );
    }, persistence("list item projections")),
    unsettled: Effect.fn("ItemProjectionReader.unsettled")(function* (
      source: PluginName,
      stream: StreamName,
      repository: Option.Option<RepositoryName>,
    ) {
      yield* Effect.annotateCurrentSpan({ repository, source });
      const rows = yield* database
        .select({ itemKey: itemProjections.itemKey, payload: itemProjections.payloadJson })
        .from(itemProjections)
        .where(
          and(
            Option.isSome(repository)
              ? eq(itemProjections.repository, repository.value)
              : isNull(itemProjections.repository),
            eq(itemProjections.source, source),
            eq(itemProjections.stream, stream),
            isNull(itemProjections.goneAt),
            isNull(itemProjections.settledAt),
          ),
        )
        .orderBy(asc(itemProjections.ordinal))
        .execute();
      return yield* decodeUnsettled(rows, { onExcessProperty: "error" });
    }, persistence("list unsettled item projections")),
  } as const;
});

const projectionChange = (id: ItemKey, repository: RepositoryName | null): ScopedChange => ({
  audience: repository === null ? { _tag: "Readers" } : { _tag: "Repository", repository },
  target: projectionTarget(id, repository),
});

const makeWriter = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const activity = yield* ItemActivity;
  const labelWrites = yield* labelWritesReader(database);
  return {
    upsert: Effect.fn("ItemProjectionWriter.upsert")(function* (item: ItemProjection) {
      yield* Effect.annotateCurrentSpan({
        repository: item.repository,
        item: item.ordinal,
        itemKey: item.itemKey,
      });
      const goneAt = yield* encodeGoneAt(item.goneAt);
      const payloadJson = yield* encodePayload(item.payload);
      const values = {
        repository: Option.getOrNull(item.repository),
        source: item.source,
        stream: item.stream,
        ordinal: item.ordinal,
        settledAt: Option.getOrNull(Option.map(item.settledAt, DateTime.formatIso)),
        contentHash: item.contentHash,
        payloadJson,
        goneAt,
      };
      const eventsBetween = yield* activity.prepare(item);
      const changed = yield* changeTransaction(
        database,
        bus,
      )((transaction, record) =>
        Effect.gen(function* () {
          const [stored] = yield* transaction
            .select(projectionSelection)
            .from(itemProjections)
            .where(eq(itemProjections.itemKey, item.itemKey))
            .execute();
          const written = yield* transaction
            .insert(itemProjections)
            .values({ itemKey: item.itemKey, ...values })
            .onConflictDoUpdate({
              target: itemProjections.itemKey,
              set: values,
              setWhere: sql`${itemProjections.contentHash} != ${item.contentHash} OR ${distinctFrom(itemProjections.goneAt, sql`${goneAt}`)}
            OR ${distinctFrom(itemProjections.settledAt, sql`${values.settledAt}`)}
            OR ${distinctFrom(itemProjections.repository, sql`${values.repository}`)}
            OR ${itemProjections.ordinal} != ${item.ordinal} OR ${itemProjections.stream} != ${item.stream} OR ${itemProjections.source} != ${item.source}`,
            })
            .returning({ itemKey: itemProjections.itemKey })
            .execute();
          if (written.length === 0) return false;
          const { events, boardMoveLabels } = yield* decodeRows(
            stored === undefined ? [] : [stored],
          ).pipe(
            Effect.flatMap(([previous]) =>
              eventsBetween({
                previous: Option.map(Option.fromUndefinedOr(previous), (row) =>
                  ItemProjection.make(row),
                ),
                current: item,
                labelWrites: (since) => labelWrites(item.itemKey, since),
              }),
            ),
            Effect.catchTag("SchemaError", (error) =>
              Effect.logWarning(
                "The stored item doesn't decode; it is replaced without activity entries",
                { itemKey: item.itemKey, message: error.message },
              ).pipe(Effect.as(noItemChanges)),
            ),
          );
          const { append } = activityWrites(transaction, record);
          for (const event of events)
            yield* append({
              ...event,
              repository: item.repository,
              itemKey: Option.some(item.itemKey),
            });
          const { see } = boardMoveWrites(transaction, record);
          yield* Effect.forEach(boardMoveLabels, see, { discard: true });
          yield* record(projectionChange(item.itemKey, Option.getOrNull(item.repository)));
          return true;
        }),
      );
      if (!changed) {
        yield* Effect.logDebug("Item projection already matched the observed snapshot", {
          repository: item.repository,
          item: item.ordinal,
          contentHash: item.contentHash,
        });
        return false;
      }
      yield* Effect.logDebug("Item projection updated from trigger polling", {
        repository: item.repository,
        item: item.ordinal,
        source: item.source,
        contentHash: item.contentHash,
      });
      return true;
    }, persistence("write item projection")),
    markGone: Effect.fn("ItemProjectionWriter.markGone")(function* (
      itemKey: ItemKey,
      goneAt: DateTime.Utc,
    ) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const goneAtJson = yield* goneAt.pipe(Option.some, encodeGoneAt);
      const marked = yield* database
        .update(itemProjections)
        .set({ goneAt: goneAtJson })
        .where(and(eq(itemProjections.itemKey, itemKey), isNull(itemProjections.goneAt)))
        .returning({ itemKey: itemProjections.itemKey, repository: itemProjections.repository })
        .execute();
      if (marked.length === 0) {
        yield* Effect.logDebug("Item projection already gone or never stored", { itemKey });
        return false;
      }
      yield* bus.publish(marked.map(({ repository }) => projectionChange(itemKey, repository)));
      yield* Effect.logInfo("Item projection marked gone from GitHub", {
        itemKey,
        goneAt: DateTime.formatIso(goneAt),
      });
      return true;
    }, persistence("mark item projection gone")),
  } as const;
});

/**
 * Reads the latest stored item snapshots, including items with no run, without fetching from
 * GitHub.
 */
export class ItemProjectionReader extends Context.Service<
  ItemProjectionReader,
  {
    readonly target: (id: ItemKey) => Effect.Effect<ChangeTarget, EnginePersistenceError>;
    /** Returns the stored projection of the Item `itemKey`, or `None` if no trigger observed it. */
    readonly get: (
      itemKey: ItemKey,
    ) => Effect.Effect<Option.Option<ItemProjection>, EnginePersistenceError>;
    /** Returns up to `limit` projections in descending ordinal order, optionally restricted to one source. */
    readonly list: (
      repository: RepositoryName,
      options: ItemProjectionListOptions,
    ) => Effect.Effect<ReadonlyArray<ItemProjection>, EnginePersistenceError>;
    /**
     * Returns keys and stored payloads for items with no settlement time or gone marker,
     * lowest ordinal first, without a limit.
     */
    readonly unsettled: (
      source: PluginName,
      stream: StreamName,
      repository: Option.Option<RepositoryName>,
    ) => Effect.Effect<
      ReadonlyArray<Pick<ItemProjection, "itemKey" | "payload">>,
      EnginePersistenceError
    >;
  }
>()("@usine/engine/item-projection/item-projection/ItemProjectionReader") {
  /** Reads item snapshots from the supplied runtime database. */
  static readonly layer = Layer.effect(ItemProjectionReader, makeReader);
}

/**
 * Stores observed item snapshots and records when GitHub no longer returns an item, independently
 * of run history.
 */
export class ItemProjectionWriter extends Context.Service<
  ItemProjectionWriter,
  {
    /** Stores `item`, clearing `goneAt` for an observed snapshot. Returns whether the stored projection changed. */
    readonly upsert: (item: ItemProjection) => Effect.Effect<boolean, EnginePersistenceError>;
    /**
     * Records that GitHub no longer has the Item, keeping its last payload. Returns whether a
     * stored projection was marked; an Item already gone keeps its first `goneAt`.
     */
    readonly markGone: (
      itemKey: ItemKey,
      goneAt: DateTime.Utc,
    ) => Effect.Effect<boolean, EnginePersistenceError>;
  }
>()("@usine/engine/item-projection/item-projection/ItemProjectionWriter") {
  /**
   * Writes item snapshots to the supplied runtime database, invalidating operator projections on
   * changes.
   */
  static readonly layer = Layer.effect(ItemProjectionWriter, makeWriter).pipe(
    Layer.provide(EffectApplications.layer),
  );
}

export {
  ItemActivity,
  type ItemChanges,
  type ItemEvent,
  type ItemObservation,
  type LabelWrite,
  noItemChanges,
} from "./activity.ts";
export { ItemContentHash, ItemProjection } from "./model.ts";
