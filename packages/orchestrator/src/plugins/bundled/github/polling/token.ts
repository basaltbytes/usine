import type { GitHubTokenUnavailableError } from "@usine/github/identity";

const TOKEN_UNAVAILABLE: GitHubTokenUnavailableError["_tag"] = "GitHubTokenUnavailableError";

/**
 * Returns whether `failure` comes from the personal identity's GitHub token, which every
 * repository's poll shares.
 */
export const isTokenUnavailable = (failure: { readonly errorTag: string }): boolean =>
  failure.errorTag === TOKEN_UNAVAILABLE;
