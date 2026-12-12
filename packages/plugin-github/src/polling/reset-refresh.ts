import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { type ChangedItem, ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import type { PendingReset } from "@usine/plugin/source";
import { Effect, Option, Schema } from "effect";
import { issueStreamName, pullRequestStreamName } from "@usine/github/items";
import { GitHubItemKey, gitHubItemKey } from "@usine/github/item";
import type { TriggerIntake } from "@usine/plugin/source";
import type { UnfetchedItem } from "./unfetched-items.ts";

/** The part of a stored Item payload needed to fetch the Item again. */
const decodeStoredItem = Schema.decodeUnknownOption(
  Schema.Struct({ updatedAt: Schema.DateTimeUtcFromString }),
);
const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/**
 * How a poll cycle refreshes the Items of its repository's pending cycle-budget resets. `Targeted`
 * keeps the stored cursor; `FromScratch` polls from an empty cursor because polling never stored a
 * reset's Item.
 */
interface ResetRefresh {
  readonly _tag: "Targeted" | "FromScratch";
  readonly resets: ReadonlyArray<PendingReset>;
  /** The reset Items to fetch on top of the detected changes; empty for `FromScratch`. */
  readonly items: ReadonlyArray<ChangedItem>;
}

/** Returns the detection entry that fetches a reset's Item, or `None` if polling never stored it. */
const resetItem = (reset: PendingReset): Option.Option<ChangedItem> =>
  Option.flatMap(reset.stored, ({ stream, payload }) =>
    Option.flatMap(
      Option.all([decodeItemKey(reset.item), decodeStoredItem(payload)]),
      ([[, , number], { updatedAt }]) =>
        stream === issueStreamName
          ? Option.some<ChangedItem>(ChangedIssue.make({ number, updatedAt }))
          : stream === pullRequestStreamName
            ? Option.some<ChangedItem>(ChangedPullRequest.make({ number, updatedAt }))
            : Option.none(),
    ),
  );

/**
 * Returns how this cycle refreshes the Items of `repository`'s pending cycle-budget resets, among
 * the `pending` resets that the intake gave the cycle.
 */
export const planResetRefresh = Effect.fn("PollingTriggers.planResetRefresh")(function* (
  repository: RepositoryName,
  pending: ReadonlyArray<PendingReset>,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const resets = pending.filter((reset) =>
    Option.exists(
      Option.orElse(reset.repository, () =>
        Option.map(decodeItemKey(reset.item), ([, owner]) => owner),
      ),
      (owner) => canonicalRepositoryName(owner) === canonicalRepositoryName(repository),
    ),
  );
  const items = Option.all(resets.map(resetItem));
  if (Option.isNone(items)) {
    yield* Effect.logInfo(
      "Cycle budget reset names an Item polling never stored; re-polling the repository from scratch",
      { repository, itemKeys: resets.map(({ item }) => item).join(", ") },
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
  intake: TriggerIntake,
  repository: RepositoryName,
  resets: ReadonlyArray<PendingReset>,
  unfetched: ReadonlyArray<UnfetchedItem>,
) {
  yield* Effect.annotateCurrentSpan({ repository, resets: resets.length });
  const deferred = new Map(
    unfetched.map(({ number }) => [gitHubItemKey(repository, number), number] as const),
  );
  const pending = resets.flatMap(({ item }) =>
    Option.toArray(Option.fromNullishOr(deferred.get(item))),
  );
  if (pending.length > 0) {
    yield* Effect.logInfo("Cycle budget reset stays pending until its Item is fetched", {
      repository,
      items: pending.join(", "),
    });
  }
  yield* intake.acknowledge(resets.filter(({ item }) => !deferred.has(item)));
});
