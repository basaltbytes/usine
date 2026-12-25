import { PullRequestNumber } from "@usine/core/item";
import { Can } from "@usine/core/can";
import { MergeMethod } from "@usine/core/merge";
import { OperatorActor } from "@usine/core/operator";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** A member's request to merge a pull request at the head that they read. */
export class PullRequestMerge extends Schema.Class<
  PullRequestMerge,
  Brand.Brand<"@usine/api/task/merge/PullRequestMerge">
>("@usine/orchestrator/PullRequestMerge")({
  repository: RepositoryName,
  pullRequest: PullRequestNumber,
  /** The head that the member read; usine refuses the merge when the head moved. */
  head: CommitSha,
  /** The method that the member confirmed; usine refuses the merge when it would use another. */
  method: Schema.optionalKey(MergeMethod),
}) {}

/** The body of a merge request. */
export const PullRequestMergePayload = Schema.Struct({
  /** The head commit that you read. usine refuses the merge when the pull request's head differs. */
  head: CommitSha,
  /** The merge method that you confirmed. With it, usine refuses the merge when it would use another method. */
  method: Schema.optionalKey(MergeMethod),
});

/** Whether usine would merge a pull request now, and how. */
export class PullRequestMergeCheckView extends Schema.Class<
  PullRequestMergeCheckView,
  Brand.Brand<"@usine/api/task/merge/PullRequestMergeCheckView">
>("@usine/orchestrator/PullRequestMergeCheckView")({
  pullRequest: PullRequestNumber,
  /** The pull request's head on GitHub, or null when usine refused before it read GitHub. */
  head: Schema.NullOr(CommitSha),
  /** The method that usine merges with, or null when it has none or didn't read GitHub. */
  method: Schema.NullOr(MergeMethod),
  /**
   * Whether this member may merge now. A refusal is `access.denied` for a member without
   * `maintain`, one `merge.*` code per reason usine refuses the merge, or `merge.no_method`.
   */
  can: Schema.Struct({ merge: Can }),
}) {}

/** A merge that usine made. */
export class PullRequestMergedView extends Schema.Class<
  PullRequestMergedView,
  Brand.Brand<"@usine/api/task/merge/PullRequestMergedView">
>("@usine/orchestrator/PullRequestMergedView")({
  pullRequest: PullRequestNumber,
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
  Brand.Brand<"@usine/api/task/merge/TaskMergeView">
>("@usine/orchestrator/TaskMergeView")({
  pullRequest: PullRequestNumber,
  method: MergeMethod,
  head: CommitSha,
  commit: CommitSha,
  /** The member who merged, or `local admin`. */
  mergedBy: OperatorActor,
  /** The merge time as an ISO 8601 timestamp. */
  mergedAt: Schema.String,
}) {}
