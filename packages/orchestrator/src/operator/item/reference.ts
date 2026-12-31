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

/** Names the items of runs that have no link to GitHub. */
export const runItemNamesFor = Effect.gen(function* () {
  const streams = yield* StreamCatalog;
  // The overview and the desk are read often, so each reason is logged once until it changes.
  const logged = new Map<RunId, string>();
  const skip = Effect.fnUntraced(function* (
    runId: RunId,
    { key: itemKey, stream }: ItemRef,
    reason: string,
  ) {
    if (logged.get(runId) === reason) return;
    logged.set(runId, reason);
    yield* Effect.logInfo(reason, { runId, itemKey, stream });
  });

  /**
   * Forgets the logged reasons of all runs except `runs`. Pass every run that the list can name, also
   * those that the caller can't see, or the reasons of the others are logged again.
   */
  const retain = (runs: ReadonlyArray<Pick<RunSummaryView, "id">>) =>
    Effect.sync(() => {
      const retained = new Set(runs.map(({ id }) => id));
      for (const runId of logged.keys()) if (!retained.has(runId)) logged.delete(runId);
    });

  /**
   * Returns `described`, the item of run `runId`, or null if its stream has no items, such as a
   * schedule's, or can't name it.
   */
  const name = Effect.fn("Operator.nameRunItem")(function* (runId: RunId, described: ItemRef) {
    yield* Effect.annotateCurrentSpan({ runId, itemKey: described.key });
    if (Option.exists(streams.get(described.stream), ({ subject }) => subject === "none")) {
      yield* skip(runId, described, "The run's stream has no items to name");
      return null;
    }
    const item = namedItem(described);
    if (item === null) yield* skip(runId, described, "The run's stream can't name its item");
    else logged.delete(runId);
    return item;
  });

  /**
   * Returns the items of the `runs` that `items` doesn't have, by run, as `describe` names them.
   * Leaves out a run without a named item; see `name`.
   */
  const read = Effect.fn("Operator.readRunSources")(function* <E, R>(
    runs: ReadonlyArray<RunSummaryView>,
    items: ReadonlyMap<ItemKey, unknown>,
    describe: (run: RunSummaryView) => Effect.Effect<ItemRef, E, R>,
  ) {
    const unnamed = runs.filter(({ itemKey }) => !items.has(itemKey));
    yield* Effect.annotateCurrentSpan({ runIds: unnamed.map(({ id }) => id) });
    const named = yield* Effect.forEach(
      unnamed,
      (run) =>
        Effect.flatMap(describe(run), (described) => name(run.id, described)).pipe(
          Effect.map((item) => [run.id, item] as const),
        ),
      { concurrency: 4 },
    );
    return new Map(named.flatMap(([id, item]) => (item === null ? [] : [[id, item] as const])));
  });

  return { name, read, retain };
});
