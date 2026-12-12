import { type Brand, Schema, Option } from "effect";
export { IssueNumber } from "./issue.ts";
import { jsonKey } from "./json-key.ts";
import { PluginName, StreamName } from "./plugin.ts";

/** A source's opaque item identity; several Events can have the same Item. */
export const ItemKey = Schema.NonEmptyString.pipe(Schema.brand("ItemKey"));

export type ItemKey = typeof ItemKey.Type;

/** A pull request number, unique within its repository. */
export const PullRequestNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("PullRequestNumber"),
);
export type PullRequestNumber = typeof PullRequestNumber.Type;

/** Builds a stable key in the source plugin's namespace. */
export const sourceItemKey = (source: PluginName, parts: ReadonlyArray<string | number>): ItemKey =>
  ItemKey.make(jsonKey([source, ...parts]));

const decodeSourceKey = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.TupleWithRest(Schema.Tuple([PluginName]), [
      Schema.Union([Schema.String, Schema.Finite]),
    ]),
  ),
);

/** Tests whether a plugin supplied a key in its own namespace. */
export const isSourceItemKey = (source: PluginName, key: string): key is ItemKey =>
  Option.exists(decodeSourceKey(key), ([owner]) => owner === source);

/** The source's display name and link for an item. */
export class ItemRef extends Schema.Class<ItemRef, Brand.Brand<"ItemRef">>("ItemRef")({
  key: ItemKey,
  source: PluginName,
  stream: StreamName,
  label: Schema.NonEmptyString,
  url: Schema.OptionFromNullOr(Schema.URLFromString),
}) {}

/** A key whose source or observation is unavailable. */
export const rawItemRef = (
  key: ItemKey,
  source = PluginName.make("unknown"),
  stream = StreamName.make("unknown"),
) => ItemRef.make({ key, source, stream, label: key, url: Option.none() });
