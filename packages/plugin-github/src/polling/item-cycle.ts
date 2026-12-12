import type { RepositoryName } from "@usine/core/repository";
import { isServerError } from "@usine/github/github-app";
import { gitHubItemKey } from "@usine/github/item";
import type { ChangedItem, GitHubItemNotFoundError } from "@usine/github/polling";
import type { TriggerIntake } from "@usine/plugin/source";
import { Option, Effect } from "effect";
import { failingItem } from "./evaluation-failures.ts";
import { changedItemStream, observeChangedItem } from "./repository-sync.ts";
import { deferItem } from "./unfetched-items.ts";

/** What the cycle knows about an Item before fetching its snapshot. */
export interface KeptItem {
  /** Whether the REST change feed listed the Item in this cycle. */
  readonly detected: boolean;
  /** Whether the cursor records the Item as an open pull request. */
  readonly openPullRequest: boolean;
}

/** Marks a missing Item as gone and revokes its unstarted Runs. */
const dropMissingItem = Effect.fn("PollingTriggers.dropMissingItem")(function* (
  intake: TriggerIntake,
  repository: RepositoryName,
  item: ChangedItem,
  kept: KeptItem,
  error: GitHubItemNotFoundError,
) {
  yield* Effect.annotateCurrentSpan({ repository, item: item.number });
  yield* intake.gone(
    changedItemStream(item),
    Option.some(repository),
    gitHubItemKey(repository, item.number),
  );
  yield* Effect.logWarning("Marked an Item missing from GitHub as gone", {
    repository,
    item: item.number,
    openPullRequest: kept.openPullRequest,
    errorTag: error._tag,
    message: error.message,
  });
  return { _tag: "Missing", item } as const;
});

/**
 * Fetches one changed Item and hands it to the intake, which evaluates its Loops. A GitHub server
 * error defers the Item to the next cycle. An Item missing during a refresh is marked gone.
 * Other failures interrupt the repository's cycle.
 */
export const evaluateChangedItem = Effect.fn("PollingTriggers.evaluateChangedItem")(
  function* (
    intake: TriggerIntake,
    repository: RepositoryName,
    item: ChangedItem,
    _kept: KeptItem,
  ) {
    yield* Effect.annotateCurrentSpan({ repository, item: item.number });
    const { snapshot, cycle } = yield* observeChangedItem(intake, repository, item);
    const failing = failingItem(item, snapshot.contentHash, cycle.failures);
    return { _tag: "Evaluated", item, snapshot, cycle, failing } as const;
  },
  (effect, intake, repository, item, kept) =>
    effect.pipe(
      Effect.catchIf(isServerError, (error) => deferItem(repository, item, error)),
      // A missing snapshot of an Item the REST feed just listed may be temporary. Retry it.
      Effect.catchTag("GitHubItemNotFoundError", (error) =>
        Effect.gen(function* () {
          if (kept.detected) return yield* error;
          return yield* dropMissingItem(intake, repository, item, kept, error);
        }),
      ),
    ),
);
