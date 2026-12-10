import { ItemNumber } from "@usine/core/item";
import { MergeMethod, MergeRefusal } from "@usine/core/merge";
import { OperatorActor } from "@usine/core/operator";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** A member's request to merge a pull request at the head that they read. */
export class PullRequestMerge extends Schema.Class<
  PullRequestMerge,
  Brand.Brand<"@usine/orchestrator/operator/merge/view/PullRequestMerge">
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

/** Whether usine would merge a pull request now, and how. */
export class PullRequestMergeCheckView extends Schema.Class<
  PullRequestMergeCheckView,
  Brand.Brand<"@usine/orchestrator/operator/merge/view/PullRequestMergeCheckView">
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
  Brand.Brand<"@usine/orchestrator/operator/merge/view/PullRequestMergedView">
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
  Brand.Brand<"@usine/orchestrator/operator/merge/view/TaskMergeView">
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
