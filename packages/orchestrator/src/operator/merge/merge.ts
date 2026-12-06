import { ItemNumber } from "@usine/core/item";
import {
  AttemptRunning,
  type BranchPattern,
  ChecksFailed,
  ChecksMissing,
  ChecksPending,
  DraftPullRequest,
  HeadMoved,
  matchesBranchPattern,
  MergeabilityUnknown,
  MergeConflict,
  MergeMethod,
  MergeMethodNotAllowed,
  MergeRefusal,
  mergeRefusalMessage,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { OperatorActor } from "@usine/core/operator";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import type { RunId } from "@usine/core/run";
import type { MergeCandidate } from "@usine/github/merge";
import { type Brand, Option, Result, Schema } from "effect";

/** A member's request to merge a pull request at the head that they read. */
export class PullRequestMerge extends Schema.Class<
  PullRequestMerge,
  Brand.Brand<"@usine/orchestrator/operator/merge/PullRequestMerge">
>("@usine/orchestrator/PullRequestMerge")({
  repository: RepositoryName,
  pullRequest: ItemNumber,
  /** The head that the member read; usine refuses the merge when the head moved. */
  head: CommitSha,
}) {}

/** The body of a merge request. */
export const PullRequestMergePayload = Schema.Struct({
  /** The head commit that you read. usine refuses the merge when the pull request's head differs. */
  head: CommitSha,
});

/** usine refuses to merge the pull request, for the reason in `refusal`. */
export class MergeRefusedError extends Schema.TaggedError<
  MergeRefusedError,
  Brand.Brand<"@usine/orchestrator/operator/merge/MergeRefusedError">
>("@usine/orchestrator/MergeRefusedError")("MergeRefusedError", {
  repository: RepositoryName,
  pullRequest: ItemNumber,
  refusal: MergeRefusal,
}) {
  override get message() {
    return `usine can't merge ${this.repository}#${this.pullRequest}: ${mergeRefusalMessage(this.refusal)}`;
  }
}

/** Whether usine would merge a pull request now, and how. */
export class PullRequestMergeCheckView extends Schema.Class<
  PullRequestMergeCheckView,
  Brand.Brand<"@usine/orchestrator/operator/merge/PullRequestMergeCheckView">
>("@usine/orchestrator/PullRequestMergeCheckView")({
  pullRequest: ItemNumber,
  /** The pull request's head on GitHub. */
  head: CommitSha,
  /** The method that usine merges with, or null when the repository allows none that it can use. */
  method: Schema.NullOr(MergeMethod),
  /** Why usine refuses the merge, or null when it would merge. */
  refusal: Schema.NullOr(MergeRefusal),
  /** The refusal as one sentence, or null when usine would merge. */
  reason: Schema.NullOr(Schema.String),
}) {}

/** A merge that usine made. */
export class PullRequestMergedView extends Schema.Class<
  PullRequestMergedView,
  Brand.Brand<"@usine/orchestrator/operator/merge/PullRequestMergedView">
>("@usine/orchestrator/PullRequestMergedView")({
  pullRequest: ItemNumber,
  method: MergeMethod,
  /** The head that GitHub merged. */
  head: CommitSha,
  /** The commit that the merge made on the base. */
  commit: CommitSha,
  /** Whether the head branch is deleted, by usine or by the repository's own setting. */
  branchDeleted: Schema.Boolean,
}) {}

/** A pull request of a Task that a member merged through usine. */
export class TaskMergeView extends Schema.Class<
  TaskMergeView,
  Brand.Brand<"@usine/orchestrator/operator/merge/TaskMergeView">
>("@usine/orchestrator/TaskMergeView")({
  pullRequest: ItemNumber,
  method: MergeMethod,
  head: CommitSha,
  commit: CommitSha,
  /** The member who merged, or `local admin`. */
  mergedBy: OperatorActor,
  /** The merge time as an ISO 8601 timestamp. */
  mergedAt: Schema.String,
}) {}

/** What decides a merge besides the pull request on GitHub. */
export interface MergeContext {
  /** The head that the caller read, or `None` for a check that names no head. */
  readonly expected: Option.Option<CommitSha>;
  /** The release branch patterns of the repository's project. */
  readonly releaseBranches: ReadonlyArray<BranchPattern>;
  /** The Runs of the pull request's Task that an Attempt runs in or is about to start in. */
  readonly active: ReadonlyArray<{ readonly id: RunId; readonly state: "Queued" | "Running" }>;
  /** The merge method that the repository setting names. */
  readonly configured: Option.Option<MergeMethod>;
}

/**
 * Returns the method that usine merges `candidate` with: the configured one, else squash when the
 * repository allows it, else merge, else rebase. `None` when the repository doesn't allow the
 * configured method, or allows none.
 */
export const mergeMethod = (
  candidate: MergeCandidate,
  configured: Option.Option<MergeMethod>,
): Option.Option<MergeMethod> => {
  if (Option.isSome(configured))
    return candidate.methods.includes(configured.value) ? configured : Option.none();
  if (candidate.methods.includes("squash")) return Option.some("squash");
  return Option.fromUndefinedOr(candidate.methods[0]);
};

/**
 * Returns the method that usine merges `candidate` with in `context`, or the first reason that it
 * refuses, in the order that a member fixes them.
 */
export const mergeDecision = (
  candidate: MergeCandidate,
  context: MergeContext,
): Result.Result<MergeMethod, MergeRefusal> => {
  if (candidate.state !== "open")
    return Result.fail(PullRequestNotOpen.make({ state: candidate.state }));
  // GitHub merges at its pull request head, which lags a push to the branch.
  if (candidate.branchHead !== candidate.head)
    return Result.fail(HeadMoved.make({ expected: candidate.head, actual: candidate.branchHead }));
  if (Option.isSome(context.expected) && context.expected.value !== candidate.head)
    return Result.fail(
      HeadMoved.make({ expected: context.expected.value, actual: candidate.head }),
    );
  const release = context.releaseBranches.find((pattern) =>
    matchesBranchPattern(pattern, candidate.headBranch),
  );
  if (release !== undefined)
    return Result.fail(ReleasePullRequest.make({ branch: candidate.headBranch, pattern: release }));
  if (candidate.draft) return Result.fail(DraftPullRequest.make({}));
  if (candidate.mergeable === "conflicting") return Result.fail(MergeConflict.make({}));
  if (candidate.mergeable === "unknown") return Result.fail(MergeabilityUnknown.make({}));
  switch (candidate.checks) {
    case "none":
      return Result.fail(ChecksMissing.make({}));
    case "pending":
      return Result.fail(ChecksPending.make({}));
    case "failure":
      return Result.fail(ChecksFailed.make({}));
    case "success":
      break;
  }
  const [active] = context.active;
  if (active !== undefined)
    return Result.fail(AttemptRunning.make({ runId: active.id, state: active.state }));
  return Option.match(mergeMethod(candidate, context.configured), {
    onNone: () =>
      Result.fail(
        MergeMethodNotAllowed.make({
          method: Option.getOrElse(context.configured, () => "squash" as const),
        }),
      ),
    onSome: Result.succeed,
  });
};
