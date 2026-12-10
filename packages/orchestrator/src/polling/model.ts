import { RepositoryName } from "@usine/core/repository";
import type { GitHubTokenUnavailableError } from "@usine/github/identity";
import { type Brand, Schema } from "effect";

/**
 * A failure isolated to one repository, or to one Loop and Item in it. A Loop that can't evaluate
 * an Item is reported every cycle until the Item or Loop changes.
 */
export class RepositoryPollFailure extends Schema.Class<
  RepositoryPollFailure,
  Brand.Brand<"@usine/orchestrator/polling/model/RepositoryPollFailure">
>("@usine/orchestrator/RepositoryPollFailure")({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The failure tag for callers to classify the error. */
  errorTag: Schema.NonEmptyString,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
  /** The HTTP status of GitHub's answer, for a `GitHubApiError` that GitHub answered. */
  status: Schema.optionalKey(Schema.Int),
}) {}

const TOKEN_UNAVAILABLE: GitHubTokenUnavailableError["_tag"] = "GitHubTokenUnavailableError";

/**
 * Returns whether `failure` comes from the personal identity's GitHub token, which every
 * repository's poll shares.
 */
export const isTokenUnavailable = (failure: { readonly errorTag: string }): boolean =>
  failure.errorTag === TOKEN_UNAVAILABLE;
