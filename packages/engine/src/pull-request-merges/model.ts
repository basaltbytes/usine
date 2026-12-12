import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { MergeMethod } from "@usine/core/merge";
import { OperatorActor } from "@usine/core/operator";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { type Brand, Schema } from "effect";

/** A pull request that a member merged through usine. */
export class PullRequestMergeRecord extends Schema.Class<
  PullRequestMergeRecord,
  Brand.Brand<"@usine/engine/pull-request-merges/model/PullRequestMergeRecord">
>("@usine/engine/PullRequestMergeRecord")({
  repository: RepositoryName,
  /** The stored identity of the pull request. */
  itemKey: ItemKey,
  pullRequest: PullRequestNumber,
  /** The head that the member read and that GitHub merged. */
  head: CommitSha,
  /** The commit that the merge made on the base. */
  commit: CommitSha,
  method: MergeMethod,
  /** The member who merged, or the local admin. */
  mergedBy: OperatorActor,
  mergedAt: Schema.DateTimeUtc,
}) {}
