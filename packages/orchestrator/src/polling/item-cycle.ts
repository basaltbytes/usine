import type { ManagedRepo } from "@usine/config/factory";
import { ItemContentHash } from "@usine/engine/item-projection";
import { isServerError } from "@usine/github/github-app";
import type { ChangedItem, GitHubItemNotFoundError } from "@usine/github/polling";
import { Effect } from "effect";
import type { SourceIntake } from "../plugins/intake/intake.ts";
import { failingItem } from "./evaluation-failures.ts";
import { changedItemStream, gitHubItemKey, observeChangedItem } from "./repository-sync.ts";
import { deferItem } from "./unfetched-items.ts";

/** What the poll cursor knows about a changed Item before this cycle fetches it. */
export interface KeptItem {
  /** Whether only the cursor or a reset, not change detection, made this cycle fetch the Item. */
  readonly cursorOnly: boolean;
  /** Whether the cursor records the Item as an open pull request. */
  readonly openPullRequest: boolean;
}

/**
 * Drops an Item that only the cursor kept and that GitHub no longer has: the intake revokes its
 * unstarted Runs and marks its Board projection gone.
 */
const dropMissingItem = Effect.fn("PollingTriggers.dropMissingItem")(function* (
  intake: SourceIntake,
  repository: ManagedRepo,
  item: ChangedItem,
  kept: KeptItem,
  error: GitHubItemNotFoundError,
) {
  yield* Effect.annotateCurrentSpan({ repository: repository.name, item: item.number });
  const { revokedRuns, projectionMarkedGone } = yield* intake.gone(
    changedItemStream(item),
    repository.name,
    gitHubItemKey(repository.name, item.number),
  );
  yield* Effect.logWarning(
    "GitHub no longer has an Item the poll cursor kept; it is dropped from the cursor",
    {
      repository: repository.name,
      item: item.number,
      openPullRequest: kept.openPullRequest,
      revokedRuns,
      projectionMarkedGone,
      errorTag: error._tag,
      message: error.message,
    },
  );
  return { _tag: "Missing", revokedRuns } as const;
});

/**
 * Fetches one changed Item and hands it to the intake, which evaluates its Loops. A GitHub server
 * error defers the Item to the next cycle. An Item that only the cursor kept and that GitHub no
 * longer has is dropped. Other failures fail the repository's cycle.
 */
export const evaluateChangedItem = Effect.fn("PollingTriggers.evaluateChangedItem")(
  function* (intake: SourceIntake, repository: ManagedRepo, item: ChangedItem, _kept: KeptItem) {
    yield* Effect.annotateCurrentSpan({ repository: repository.name, item: item.number });
    const { snapshot, cycle } = yield* observeChangedItem(intake, repository.name, item);
    const failing = failingItem(item, ItemContentHash.make(snapshot.contentHash), cycle.failures);
    return { _tag: "Evaluated", item, snapshot, cycle, failing } as const;
  },
  (effect, intake, repository, item, kept) =>
    effect.pipe(
      Effect.catchIf(isServerError, (error) => deferItem(repository.name, item, error)),
      // An Item kept only by the cursor may have been deleted or transferred, and must not stall
      // the repository. Other failures still interrupt the cycle, which retries next time.
      Effect.catchTag("GitHubItemNotFoundError", (error) =>
        Effect.gen(function* () {
          if (!kept.cursorOnly) return yield* error;
          return yield* dropMissingItem(intake, repository, item, kept, error);
        }),
      ),
    ),
);
