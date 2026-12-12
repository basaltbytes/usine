import type { ItemRef, ItemKey } from "@usine/core/item";
import type { PluginName, StreamName } from "@usine/core/plugin";
import type { TriggerSource } from "@usine/plugin/source";
import { Option, type Schema } from "effect";

export interface SourceDescriptions {
  /** Describes the stored observation when its source is loaded. */
  readonly describe: (
    source: PluginName,
    stream: StreamName,
    key: ItemKey,
    payload: Schema.Json,
  ) => Option.Option<ItemRef>;
}

export const describeWith =
  (running: (source: PluginName) => Option.Option<TriggerSource>): SourceDescriptions["describe"] =>
  (source, stream, key, payload) =>
    Option.map(running(source), (handler) => handler.describe(key, stream, payload));
