import { PullRequestSize } from "@usine/core/pull-request";
import { CommitSha } from "@usine/core/repository";
import { ItemContentHash, ItemProjection } from "@usine/engine/item-projection";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubPluginName, kindStream } from "@usine/github/items";
import { Effect, Option } from "effect";
import { payload, repository } from "./reconcile.ts";

export const sizedPullRequestKey = gitHubItemKey(repository, 815);

/** A size whose head commit is `head`, one hexadecimal digit, repeated. */
export const sizeOf = (additions: number, deletions: number, head: string) =>
  PullRequestSize.make({
    additions,
    deletions,
    changedFiles: 3,
    head: CommitSha.make(head.repeat(40)),
  });

/** The projection of an open pull request with the size `seen` and one review per URL. */
export const sizedPullRequest = Effect.fn("test.sizedPullRequest")(function* (
  { additions, deletions, changedFiles, head }: PullRequestSize,
  reviews: ReadonlyArray<string> = [],
) {
  const open = yield* payload;
  return ItemProjection.make({
    itemKey: sizedPullRequestKey,
    repository: Option.some(repository),
    source: gitHubPluginName,
    stream: kindStream("pr"),
    ordinal: 815,
    contentHash: ItemContentHash.make(head),
    payload: {
      ...open,
      additions,
      deletions,
      changedFiles,
      headRefOid: head,
      reviews: {
        totalCount: reviews.length,
        nodes: reviews.map((url, index) => ({
          author: null,
          state: "COMMENTED",
          body: "",
          submittedAt: `2026-12-29T1${index}:00:00Z`,
          url,
          commit: null,
        })),
      },
    },
  });
});
