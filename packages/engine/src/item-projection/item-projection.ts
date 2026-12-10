import { ChangeBus } from "@usine/core/changes";
import { type ItemKey, ItemNumber } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { distinctFrom, jsonExtract } from "../database/dialect.ts";
import { RunDatabase } from "../database/database.ts";
import { itemProjections } from "../database/schema.ts";
import { EnginePersistenceError } from "../engine/error.ts";
import { ItemContentHash, ItemProjection, ItemProjectionSource } from "./model.ts";

const ItemProjectionRow = Schema.Struct({
  itemKey: ItemProjection.fields.itemKey,
  repository: RepositoryName,
  source: ItemProjectionSource,
  number: ItemNumber,
  contentHash: ItemContentHash,
  payload: Schema.JsonObject,
  goneAt: ItemProjection.fields.goneAt,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ItemProjectionRow));
const decodeItemKeys = Schema.decodeUnknownEffect(Schema.Array(ItemProjection.fields.itemKey));
const encodePayload = Schema.encodeEffect(Schema.JsonObject);
const encodeGoneAt = Schema.encodeEffect(ItemProjectionRow.fields.goneAt);

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, EnginePersistenceError, R> =>
    Effect.mapError(effect, (cause) => EnginePersistenceError.make({ operation, cause }));

/** The options for listing Item projections, newest first. */
export interface ItemProjectionListOptions {
  /** The maximum number of projections to return, ordered by item number descending. */
  readonly limit: number;
}

const projectionSelection = {
  itemKey: itemProjections.itemKey,
  repository: itemProjections.repository,
  source: itemProjections.source,
  number: itemProjections.itemNumber,
  contentHash: itemProjections.contentHash,
  payload: itemProjections.payloadJson,
  goneAt: itemProjections.goneAt,
};

const makeReader = Effect.gen(function* () {
  const database = yield* RunDatabase;
  return {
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
      yield* Effect.annotateCurrentSpan({ repository, limit: options.limit });
      const rows = yield* database
        .select(projectionSelection)
        .from(itemProjections)
        .where(eq(itemProjections.repository, repository))
        .orderBy(desc(itemProjections.itemNumber))
        .limit(options.limit)
        .execute();

      return (yield* decodeRows(rows, { onExcessProperty: "error" })).map((row) =>
        ItemProjection.make(row),
      );
    }, persistence("list item projections")),
    unsettled: Effect.fn("ItemProjectionReader.unsettled")(function* (
      repository: RepositoryName,
      source: ItemProjectionSource,
    ) {
      yield* Effect.annotateCurrentSpan({ repository, source });
      const rows = yield* database
        .select({ itemKey: itemProjections.itemKey })
        .from(itemProjections)
        .where(
          and(
            eq(itemProjections.repository, repository),
            eq(itemProjections.source, source),
            isNull(itemProjections.goneAt),
            sql`${jsonExtract(itemProjections.payloadJson, "$.state")} = 'OPEN'`,
          ),
        )
        .orderBy(asc(itemProjections.itemNumber))
        .execute();
      return yield* decodeItemKeys(rows.map(({ itemKey }) => itemKey));
    }, persistence("list unsettled item projections")),
  } as const;
});

const makeWriter = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  return {
    upsert: Effect.fn("ItemProjectionWriter.upsert")(function* (item: ItemProjection) {
      yield* Effect.annotateCurrentSpan({
        repository: item.repository,
        item: item.number,
        itemKey: item.itemKey,
      });
      const goneAt = yield* encodeGoneAt(item.goneAt);
      const payloadJson = yield* encodePayload(item.payload);
      const changed = yield* database
        .insert(itemProjections)
        .values({
          itemKey: item.itemKey,
          repository: item.repository,
          source: item.source,
          itemNumber: item.number,
          contentHash: item.contentHash,
          payloadJson: payloadJson,
          goneAt,
        })
        .onConflictDoUpdate({
          target: itemProjections.itemKey,
          set: {
            repository: item.repository,
            source: item.source,
            itemNumber: item.number,
            contentHash: item.contentHash,
            payloadJson: payloadJson,
            goneAt,
          },
          setWhere: sql`${itemProjections.contentHash} != ${item.contentHash} OR ${distinctFrom(itemProjections.goneAt, sql`${goneAt}`)}`,
        })
        .returning({ itemKey: itemProjections.itemKey })
        .execute();
      if (changed.length === 0) {
        yield* Effect.logDebug("Item projection already matched the observed snapshot", {
          repository: item.repository,
          item: item.number,
          contentHash: item.contentHash,
        });
        return false;
      }
      yield* bus.publish([
        {
          audience: { _tag: "Repository", repository: item.repository },
          target: { kind: "item", id: item.itemKey },
        },
      ]);
      yield* Effect.logDebug("Item projection updated from trigger polling", {
        repository: item.repository,
        item: item.number,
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
      yield* bus.publish(
        marked.map(({ repository }) => ({
          audience: { _tag: "Repository", repository },
          target: { kind: "item", id: itemKey },
        })),
      );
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
    /** Returns the stored projection of the Item `itemKey`, or `None` if no trigger observed it. */
    readonly get: (
      itemKey: ItemKey,
    ) => Effect.Effect<Option.Option<ItemProjection>, EnginePersistenceError>;
    /** Returns the newest `limit` Item projections of `repository`, highest number first. */
    readonly list: (
      repository: RepositoryName,
      options: ItemProjectionListOptions,
    ) => Effect.Effect<ReadonlyArray<ItemProjection>, EnginePersistenceError>;
    /**
     * Returns the keys of the items of `source` in `repository` that are still open: not marked
     * gone, with the state `OPEN` in their payload. Lowest number first, without a limit.
     */
    readonly unsettled: (
      repository: RepositoryName,
      source: ItemProjectionSource,
    ) => Effect.Effect<ReadonlyArray<ItemKey>, EnginePersistenceError>;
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
  static readonly layer = Layer.effect(ItemProjectionWriter, makeWriter);
}

export { ItemContentHash, ItemProjection, ItemProjectionSource } from "./model.ts";
