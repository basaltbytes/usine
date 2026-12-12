import { GitHubItemKey } from "@usine/github/item";
import type { PluginGitHub } from "@usine/github/plugin";
import { ChangedIssue, ChangedPullRequest } from "@usine/github/polling";
import { CurrentItem, type ObservedItem } from "@usine/plugin/source";
import { Effect, Option, Schema } from "effect";
import { repositoryFailureLogFields } from "./polling/cycle.ts";
import { pullRequestStream } from "./streams.ts";

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/**
 * Returns the GitHub source's `current` handler: it fetches the issue or pull request of an
 * observed item from GitHub, as the poll fetches a changed item, and returns the payload that the
 * poll observes. Returns `Gone` when GitHub has no such item, and `Unknown` for an item key that
 * isn't a GitHub item's or when GitHub can't be read.
 */
export const gitHubCurrent = (github: PluginGitHub["Service"]["polling"]) =>
  Effect.fn("GitHubSource.current")(
    function* (observed: ObservedItem) {
      const fields = {
        stream: observed.stream,
        repository: observed.repository,
        item: observed.item,
      };
      yield* Effect.annotateCurrentSpan(fields);
      const key = decodeItemKey(observed.item);
      if (Option.isNone(key)) {
        yield* Effect.logWarning(
          "The item key isn't a GitHub item's; its state is unknown",
          fields,
        );
        return CurrentItem.Unknown({ reason: `${observed.item} isn't a GitHub item key` });
      }
      const [, , number] = key.value;
      const changed = { number, updatedAt: observed.observedAt };
      const snapshot = yield* github.snapshot(
        observed.repository,
        observed.stream === pullRequestStream.name
          ? ChangedPullRequest.make(changed)
          : ChangedIssue.make(changed),
      );
      yield* Effect.logDebug("Fetched the item's current state", {
        ...fields,
        contentHash: snapshot.contentHash,
      });
      return CurrentItem.Present({ payload: snapshot.payload });
    },
    (read, observed) =>
      read.pipe(
        Effect.catchTag("GitHubItemNotFoundError", (error) =>
          Effect.logInfo("The item is gone from GitHub", {
            repository: observed.repository,
            item: observed.item,
            errorTag: error._tag,
            message: error.message,
          }).pipe(Effect.as(CurrentItem.Gone())),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not read the item's current state from GitHub", {
            repository: observed.repository,
            item: observed.item,
            ...repositoryFailureLogFields(error),
          }).pipe(Effect.as(CurrentItem.Unknown({ reason: error.message }))),
        ),
      ),
  );
