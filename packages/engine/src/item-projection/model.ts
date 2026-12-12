import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { type Brand, type DateTime, Effect, Option, Schema } from "effect";

import { PluginName, StreamName } from "@usine/core/plugin";

/**
 * A nonempty hash of the observed payload slice, used to detect changes without comparing stored
 * JSON.
 */
export const ItemContentHash = Schema.NonEmptyString.pipe(Schema.brand("ItemContentHash"));
export type ItemContentHash = typeof ItemContentHash.Type;

/**
 * The latest payload a trigger observed for one Item. `goneAt` is the time a poll or re-check
 * found the Item missing, or `None` while the source has it.
 */
export class ItemProjection extends Schema.Class<
  ItemProjection,
  Brand.Brand<"@usine/engine/item-projection/model/ItemProjection">
>("@usine/engine/ItemProjection")({
  /** The stable item identity used to replace its previous snapshot. */
  itemKey: ItemKey,
  /** The source repository, or `None` for a stream without repository scope. */
  repository: Schema.OptionFromNullOr(RepositoryName),
  source: PluginName,
  stream: StreamName,
  ordinal: Schema.Int,
  settledAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The hash of the observed payload used to skip unchanged writes. */
  contentHash: ItemContentHash,
  /**
   * The latest observed payload slice, including the fields used by triggers and operator views.
   */
  payload: Schema.JsonObject,
  /**
   * The UTC time a poll or recheck found the item missing, or `None` while present; defaults to
   * `None`.
   */
  goneAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(Option.none<DateTime.Utc>())),
  ),
}) {}
