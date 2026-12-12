import { StreamCatalog } from "@usine/config/stream";
import { type ItemKey, rawItemRef } from "@usine/core/item";
import type { StreamName } from "@usine/core/plugin";
import { Effect, Option, type Schema } from "effect";
import { PluginRegistry } from "../registry.ts";
import { TriggerSources } from "../supervisor.ts";

export const itemRefFor = Effect.gen(function* () {
  const streams = yield* StreamCatalog;
  const registry = yield* PluginRegistry;
  const sources = yield* TriggerSources;
  return (stream: StreamName, key: ItemKey, payload: Schema.Json) => {
    if (!Option.exists(streams.get(stream), (entry) => entry.subject === "item"))
      return Option.none();
    return Option.map(registry.owner(stream), ({ name }) =>
      Option.getOrElse(sources.describe(name, stream, key, payload), () =>
        rawItemRef(key, name, stream),
      ),
    );
  };
});
