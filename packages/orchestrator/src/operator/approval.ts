import { isGitHubStream } from "@usine/github/items";
import type { ItemKey } from "@usine/core/item";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { Array as EffectArray, Effect, Option } from "effect";
import { projectedItem } from "../board/items.ts";
import { BoardItemLink } from "@usine/api/board";
import type { RunStateView, RunSummaryView } from "@usine/api/run";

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
