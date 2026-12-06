import { PullRequestMergeRecord, PullRequestMerges } from "@usine/engine/pull-request-merges";
import { GitHubMerges } from "@usine/github/merge";
import { Effect, Layer } from "effect";

/** Keeps the merges that the operator records in `records`, in order. */
export const memoryMergeRecords = (records: Array<PullRequestMergeRecord>) =>
  Layer.succeed(PullRequestMerges)({
    record: (merge) => Effect.sync(() => void records.push(merge)),
    forItems: (itemKeys) =>
      Effect.sync(() => records.filter(({ itemKey }) => itemKeys.includes(itemKey))),
  });

/** Reads and merges no pull request on GitHub, for tests that merge none. */
export const noGitHubMerges = Layer.succeed(GitHubMerges)({
  candidate: () => Effect.die("a test without merges reads no merge state"),
  merge: () => Effect.die("a test without merges merges nothing"),
  deleteBranch: () => Effect.die("a test without merges deletes no branch"),
});

/** Has no merge on record. */
export const noMergeRecords = Layer.succeed(PullRequestMerges)({
  record: () => Effect.die("a test without merges records none"),
  forItems: () => Effect.succeed([]),
});

/** Merges no pull request and has no merge on record. */
export const noMerging = Layer.merge(noGitHubMerges, noMergeRecords);

export { PullRequestMergeRecord };
