import { StreamCatalog } from "@usine/config/stream";
import { isGitHubStream } from "@usine/github/items";
import type { ItemKey, ItemRef } from "@usine/core/item";
import type { RunId } from "@usine/core/run";
import type { RunStoreError } from "@usine/engine/engine";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { Array as EffectArray, Effect, Option } from "effect";
import { projectedItem } from "../board/items.ts";
import { BoardItemLink } from "@usine/api/board";
import type { RunStateView, RunSummaryView } from "@usine/api/run";
import { namedItem } from "./item/reference.ts";

/** A run that waits for approval. */
export type WaitingRun = RunSummaryView & {
  readonly state: Extract<RunStateView, { readonly _tag: "Waiting" }>;
};

export const isWaitingRun = (run: RunSummaryView): run is WaitingRun =>
  run.state._tag === "Waiting";

/** Reads the stored items of the `runs` that have no board card. */
export const readApprovalItems = Effect.fn("Operator.readApprovalItems")(function* (
  runs: ReadonlyArray<WaitingRun>,
  cardedItems: ReadonlyMap<ItemKey, BoardItemLink>,
) {
  const reader = yield* ItemProjectionReader;
  const missing = new Set(
    runs.flatMap(({ itemKey }) => (cardedItems.has(itemKey) ? [] : [itemKey])),
  );
  const read = Effect.fn("Operator.readApprovalItem")(function* (itemKey: ItemKey) {
    yield* Effect.annotateCurrentSpan({ itemKey });
    const stored = yield* reader.get(itemKey);
    if (
      Option.isNone(stored) ||
      !isGitHubStream(stored.value.stream) ||
      Option.isNone(stored.value.repository)
    ) {
      yield* Effect.logInfo("Approval has no GitHub item to show on the board", { itemKey });
      return Option.none<BoardItemLink>();
    }
    return yield* projectedItem(stored.value.repository.value, stored.value).pipe(
      Effect.map((item) => Option.some(BoardItemLink.make(item))),
      Effect.tap(() =>
        Effect.logDebug("Read approval item outside the board", {
          itemKey,
          repository: stored.value.repository,
        }),
      ),
      Effect.catchTag("BoardProjectionError", (error) =>
        Effect.logWarning("Approval item projection failed; other approvals continue", {
          itemKey,
          repository: error.repository,
          errorTag: error._tag,
          message: error.message,
        }).pipe(Effect.as(Option.none<BoardItemLink>())),
      ),
    );
  });
  const missingItems = yield* Effect.forEach(missing, read, { concurrency: 4 });
  const storedItems = EffectArray.getSomes(missingItems);
  return new Map([...cardedItems, ...storedItems.map((item) => [item.itemKey, item] as const)]);
});

/**
 * Returns the items of the `runs` that `items` doesn't have, by run, as `describe` names them.
 * Leaves out a run whose stream has no items, such as a schedule run, and an item that its stream
 * can't name.
 */
export const readApprovalSources = Effect.fn("Operator.readApprovalSources")(function* (
  runs: ReadonlyArray<WaitingRun>,
  items: ReadonlyMap<ItemKey, BoardItemLink>,
  describe: (run: RunSummaryView) => Effect.Effect<ItemRef, RunStoreError>,
) {
  const unnamed = runs.filter(({ itemKey }) => !items.has(itemKey));
  yield* Effect.annotateCurrentSpan({ runIds: unnamed.map(({ id }) => id) });
  const streams = yield* StreamCatalog;
  const read = Effect.fn("Operator.readApprovalSource")(function* (run: WaitingRun) {
    const { id: runId, itemKey } = run;
    yield* Effect.annotateCurrentSpan({ runId, itemKey });
    const described = yield* describe(run);
    const { stream } = described;
    if (Option.exists(streams.get(stream), ({ subject }) => subject === "none")) {
      yield* Effect.logInfo("The approval's stream has no items to name", { runId, stream });
      return Option.none<readonly [RunId, ItemRef]>();
    }
    const item = namedItem(described);
    if (item === null) {
      yield* Effect.logInfo("The approval's stream can't name its item", {
        runId,
        itemKey,
        stream,
      });
      return Option.none<readonly [RunId, ItemRef]>();
    }
    return Option.some([runId, item] as const);
  });
  const named = yield* Effect.forEach(unnamed, read, { concurrency: 4 });
  return new Map(EffectArray.getSomes(named));
});
