import { StreamCatalog } from "@usine/config/stream";
import { type ItemKey, rawItemRef } from "@usine/core/item";
import type { StreamName } from "@usine/core/plugin";
import { Effect, Option, type Schema } from "effect";
import { TriggerSources } from "../supervisor.ts";

export const itemRefFor = Effect.gen(function* () {
  const streams = yield* StreamCatalog;
  const sources = yield* TriggerSources;
  return (stream: StreamName, key: ItemKey, payload: Schema.Json) => {
    const descriptor = Option.filter(streams.get(stream), (entry) => entry.subject === "item");
    return Option.map(descriptor, ({ owner }) =>
      Option.getOrElse(sources.describe(owner, stream, key, payload), () =>
        rawItemRef(key, owner, stream),
      ),
    );
  };
});
