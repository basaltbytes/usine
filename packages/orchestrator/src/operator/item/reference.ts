import type { LoadedInstance } from "@usine/config/instance";
import { type ItemKey, type ItemRef, rawItemRef } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import { Effect, Option } from "effect";
import { TriggerSources } from "../../plugins/supervisor.ts";

/**
 * Returns the stream that opens the Runs of `loop`, which names an Item without a stored
 * observation, such as a schedule tick. Returns `undefined` if `loop` is no longer loaded.
 */
export const loopStream = (instance: LoadedInstance, loop: LoopName): StreamName | undefined =>
  instance.loops.find(({ name }) => name === loop)?.trigger.on;

/** Returns `item`, or null if its source can't name it: its label is then the raw key. */
export const namedItem = (item: ItemRef): ItemRef | null => (item.label === item.key ? null : item);

/** Describes the stored observation even if the source is no longer installed. */
export const itemReferenceFor = Effect.gen(function* () {
  const sources = yield* TriggerSources;
  return Effect.fn("Operator.itemReference")(function* (
    reader: ItemProjectionReader["Service"],
    key: ItemKey,
    eventStream?: StreamName,
  ) {
    yield* Effect.annotateCurrentSpan({ itemKey: key });
    const projection = yield* reader.get(key);
    const stream = Option.match(projection, {
      onSome: (item) => item.stream,
      onNone: () => eventStream ?? StreamName.make("unknown"),
    });
    const source = Option.getOrElse(
      Option.orElse(
        Option.map(projection, (item) => item.source),
        () => sources.owner(stream),
      ),
      () => PluginName.make("unknown"),
    );
    const payload = Option.getOrElse(
      Option.map(projection, (item) => item.payload),
      () => ({}),
    );
    const described = sources.describe(source, stream, key, payload);
    return Option.getOrElse(described, () => rawItemRef(key, source, stream));
  });
});
