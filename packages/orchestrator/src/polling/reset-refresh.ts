import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { type CycleBudgetReset, CycleBudgets } from "@usine/engine/cycle-budget";
import { ItemProjectionReader } from "@usine/engine/item-projection";
import { type ChangedItem, ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import { Effect, Option, Schema } from "effect";
import { gitHubItemKey } from "./repository-sync.ts";
import type { UnfetchedItem } from "./unfetched-items.ts";
import { issueSource, pullRequestSource } from "../plugins/bundled/github/streams.ts";

/** The part of a stored Item payload needed to fetch the Item again. */
const decodeStoredItem = Schema.decodeUnknownOption(
  Schema.Struct({ updatedAt: Schema.DateTimeUtcFromString }),
);

/**
 * How a poll cycle refreshes the Items of its repository's pending cycle-budget resets. `Targeted`
 * keeps the stored cursor; `FromScratch` polls from an empty cursor because polling never stored a
 * reset's Item.
 */
interface ResetRefresh {
  readonly _tag: "Targeted" | "FromScratch";
  readonly resets: ReadonlyArray<CycleBudgetReset>;
  /** The reset Items to fetch on top of the detected changes; empty for `FromScratch`. */
  readonly items: ReadonlyArray<ChangedItem>;
}

/** Returns the detection entry that fetches a reset's Item, or `None` if polling never stored it. */
const resetItem = Effect.fn("PollingTriggers.resetItem")(function* (reset: CycleBudgetReset) {
  yield* Effect.annotateCurrentSpan({ itemKey: reset.itemKey });
  const projections = yield* ItemProjectionReader;
  const projection = yield* projections.get(reset.itemKey);
  return Option.flatMap(projection, ({ source, number, payload }) =>
    Option.flatMap(decodeStoredItem(payload), ({ updatedAt }) =>
      source === issueSource
        ? Option.some<ChangedItem>(ChangedIssue.make({ number, updatedAt }))
        : source === pullRequestSource
          ? Option.some<ChangedItem>(ChangedPullRequest.make({ number, updatedAt }))
          : Option.none(),
    ),
  );
});

/** Returns how this cycle refreshes the Items of `repository`'s pending cycle-budget resets. */
export const planResetRefresh = Effect.fn("PollingTriggers.planResetRefresh")(function* (
  repository: RepositoryName,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const budgets = yield* CycleBudgets;

  const resets = (yield* budgets.pendingResets).filter(
    (reset) => canonicalRepositoryName(reset.repository) === canonicalRepositoryName(repository),
  );
  const resetItems = yield* Effect.forEach(resets, resetItem);
  const items = Option.all(resetItems);
  if (Option.isNone(items)) {
    yield* Effect.logInfo(
      "Cycle budget reset names an Item polling never stored; re-polling the repository from scratch",
      { repository, itemKeys: resets.map(({ itemKey }) => itemKey).join(", ") },
    );
    return { _tag: "FromScratch", resets, items: [] } satisfies ResetRefresh;
  }
  if (items.value.length > 0) {
    yield* Effect.logInfo("Cycle budget reset refreshes its Items", {
      repository,
      items: items.value.map(({ number }) => number).join(", "),
    });
  }
  return { _tag: "Targeted", resets, items: items.value } satisfies ResetRefresh;
});

/**
 * Acknowledges the resets whose Items this cycle evaluated. A reset whose Item is in `unfetched`
 * stays pending, so the next cycle refreshes the Item again.
 */
export const acknowledgeResets = Effect.fn("PollingTriggers.acknowledgeResets")(function* (
  repository: RepositoryName,
  resets: ReadonlyArray<CycleBudgetReset>,
  unfetched: ReadonlyArray<UnfetchedItem>,
) {
  yield* Effect.annotateCurrentSpan({ repository, resets: resets.length });
  const budgets = yield* CycleBudgets;
  const deferred = new Map(
    unfetched.map(({ number }) => [gitHubItemKey(repository, number), number] as const),
  );
  const pending = resets.flatMap(({ itemKey }) =>
    Option.toArray(Option.fromNullishOr(deferred.get(itemKey))),
  );
  if (pending.length > 0) {
    yield* Effect.logInfo("Cycle budget reset stays pending until its Item is fetched", {
      repository,
      items: pending.join(", "),
    });
  }
  yield* Effect.forEach(
    resets.filter(({ itemKey }) => !deferred.has(itemKey)),
    budgets.acknowledgeReset,
    { discard: true },
  );
});

/**
 * Acknowledges the pending cycle-budget resets of repositories outside `watched`. No poll cycle
 * refreshes their Items, and the CI fixes they replayed no longer match. A store failure is
 * logged, and the next poll retries.
 */
export const acknowledgeUnwatchedResets = Effect.fn("PollingTriggers.acknowledgeUnwatchedResets")(
  function* (watched: ReadonlyArray<RepositoryName>) {
    const budgets = yield* CycleBudgets;
    const keys = new Set(watched.map(canonicalRepositoryName));
    yield* Effect.gen(function* () {
      const unwatched = (yield* budgets.pendingResets).filter(
        (reset) => !keys.has(canonicalRepositoryName(reset.repository)),
      );
      if (unwatched.length === 0) return;
      yield* Effect.logInfo(
        "Cycle budget reset names a repository that is no longer watched; acknowledged without a refresh",
        {
          repositories: [...new Set(unwatched.map(({ repository }) => repository))].join(", "),
          itemKeys: unwatched.map(({ itemKey }) => itemKey).join(", "),
        },
      );
      yield* Effect.forEach(unwatched, budgets.acknowledgeReset, { discard: true });
    }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning(
          "Could not acknowledge the cycle budget resets of unwatched repositories; the next poll retries",
          { errorTag: error._tag },
        ),
      ),
      Effect.ignore,
    );
  },
);
