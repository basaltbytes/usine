import type { LoadedInstance } from "@usine/config/instance";
import { StreamCatalog } from "@usine/config/stream";
import { type ItemKey, type ItemRef, rawItemRef } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import { PluginName, StreamName } from "@usine/core/plugin";
import type { RunId } from "@usine/core/run";
import type { ItemProjectionReader } from "@usine/engine/item-projection";
import type { RunSummaryView } from "@usine/api/run";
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

/** Describes the item of a run of `instance`: its stored observation, or else its loop's stream. */
export const runItemReferenceFor = Effect.gen(function* () {
  const describe = yield* itemReferenceFor;
  return (reader: ItemProjectionReader["Service"], instance: LoadedInstance) =>
    ({ itemKey, loop }: Pick<RunSummaryView, "itemKey" | "loop">) =>
      describe(reader, itemKey, loopStream(instance, loop));
});

/**
 * Returns `described`, the item of run `runId`, or null if its stream has no items, such as a
 * schedule's, or can't name it.
 */
export const nameRunItem = Effect.fn("Operator.nameRunItem")(function* (
  runId: RunId,
  described: ItemRef,
) {
  const { key: itemKey, stream } = described;
  yield* Effect.annotateCurrentSpan({ runId, itemKey });
  const streams = yield* StreamCatalog;
  if (Option.exists(streams.get(stream), ({ subject }) => subject === "none")) {
    yield* Effect.logDebug("The run's stream has no items to name", { runId, stream });
    return null;
  }
  const item = namedItem(described);
  if (item === null)
    yield* Effect.logDebug("The run's stream can't name its item", { runId, itemKey, stream });
  return item;
});

/**
 * Returns the items of the `runs` that `items` doesn't have, by run, as `describe` names them.
 * Leaves out a run without a named item; see `nameRunItem`.
 */
export const readRunSources = Effect.fn("Operator.readRunSources")(function* <E, R>(
  runs: ReadonlyArray<RunSummaryView>,
  items: ReadonlyMap<ItemKey, unknown>,
  describe: (run: RunSummaryView) => Effect.Effect<ItemRef, E, R>,
) {
  const unnamed = runs.filter(({ itemKey }) => !items.has(itemKey));
  yield* Effect.annotateCurrentSpan({ runIds: unnamed.map(({ id }) => id) });
  const named = yield* Effect.forEach(
    unnamed,
    (run) =>
      Effect.flatMap(describe(run), (described) => nameRunItem(run.id, described)).pipe(
        Effect.map((item) => [run.id, item] as const),
      ),
    { concurrency: 4 },
  );
  return new Map(named.flatMap(([id, item]) => (item === null ? [] : [[id, item] as const])));
});
