import { type Brand, Match, Option, Schema } from "effect";
import { InstallationDiscoveryError } from "./installation.ts";
import { AppPermissionError } from "./access.ts";

/** The GitHub request that failed, used by API, rate-limit, and response errors. */
export const GitHubOperation = Schema.Literals([
  "configure-webhook",
  "create-check-run",
  "create-issue",
  "create-repository-label",
  "delete-branch",
  "discover-installation",
  "fetch-base-ref-head",
  "fetch-item-labels",
  "fetch-issue-snapshot",
  "fetch-item-timeline",
  "fetch-pull-request-snapshot",
  "find-missing-issues",
  "list-installation-repositories",
  "list-installation-requests",
  "list-installations",
  "list-repository-labels",
  "list-user-repositories",
  "merge-pull-request",
  "mint-installation-token",
  "mint-worker-token",
  "poll-repository-changes",
  "poll-webhook-deliveries",
  "read-account",
  "read-bot-account",
  "read-app",
  "read-ci-checks",
  "read-merge-state",
  "read-blob",
  "read-pull-request-files",
  "read-repository",
  "read-user",
  "rerun-workflow",
  "send-rest-request",
  "update-check-run",
  "update-item-labels",
]);
export type GitHubOperation = typeof GitHubOperation.Type;

/** A failed GitHub request, with the HTTP status if a response was received. */
export class GitHubApiError extends Schema.TaggedError<
  GitHubApiError,
  Brand.Brand<"@usine/github/error/GitHubApiError">
>("@usine/github/GitHubApiError")("GitHubApiError", {
  /** The GitHub operation that failed. */
  operation: GitHubOperation,
  /** The HTTP response status, or `None` when transport failed before a response arrived. */
  status: Schema.Option(Schema.Int),
  /** An operator-facing explanation; branch on the error tag and fields instead of matching this text. */
  message: Schema.NonEmptyString,
}) {}

/** The error when GitHub defers the request until `retryAt`. */
export class GitHubRateLimitError extends Schema.TaggedError<
  GitHubRateLimitError,
  Brand.Brand<"@usine/github/error/GitHubRateLimitError">
>("@usine/github/GitHubRateLimitError")("GitHubRateLimitError", {
  /** The GitHub operation that failed. */
  operation: GitHubOperation,
  /** The earliest UTC retry time derived from GitHub's retry or rate-limit headers. */
  retryAt: Schema.DateTimeUtc,
  /** An operator-facing explanation; branch on the error tag and fields instead of matching this text. */
  message: Schema.NonEmptyString,
}) {}

/** The error when a GitHub response can't be decoded or lacks required content. */
export class InvalidGitHubResponseError extends Schema.TaggedError<
  InvalidGitHubResponseError,
  Brand.Brand<"@usine/github/error/InvalidGitHubResponseError">
>("@usine/github/InvalidGitHubResponseError")("InvalidGitHubResponseError", {
  /** The GitHub operation that failed. */
  operation: GitHubOperation,
  /** An operator-facing explanation; branch on the error tag and fields instead of matching this text. */
  message: Schema.NonEmptyString,
  /** The decode path, missing field, or GraphQL errors. */
  detail: Schema.NonEmptyString,
}) {}

/**
 * The error when the repository has no item with this number because it was deleted,
 * transferred, or is no longer readable by the App. The repository itself responded.
 */
export class GitHubItemNotFoundError extends Schema.TaggedError<
  GitHubItemNotFoundError,
  Brand.Brand<"@usine/github/error/GitHubItemNotFoundError">
>("@usine/github/GitHubItemNotFoundError")("GitHubItemNotFoundError", {
  /** The GitHub operation that failed. */
  operation: GitHubOperation,
  /** The issue or pull request number that the responding repository could not return. */
  item: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** An operator-facing explanation; branch on the error tag and fields instead of matching this text. */
  message: Schema.NonEmptyString,
}) {}

/** The errors from installation discovery or an authenticated GitHub request. */
export const GitHubAppError = Schema.Union([
  InstallationDiscoveryError,
  AppPermissionError,
  GitHubApiError,
  GitHubRateLimitError,
  InvalidGitHubResponseError,
]);
export type GitHubAppError = typeof GitHubAppError.Type;

/** Where a personal identity reads its token: the `gh` login, or `USINE_GITHUB_TOKEN`. */
export const TokenSource = Schema.Literals(["gh", "environment"]);
export type TokenSource = typeof TokenSource.Type;

/** Why a personal identity has no token that it can use. */
export const TokenUnavailableReason = Schema.Literals([
  "gh-missing",
  "gh-signed-out",
  "gh-expired",
  "gh-failed",
  "empty",
  "rejected",
  "fine-grained",
  "missing-repo-scope",
  "account-changed",
]);
export type TokenUnavailableReason = typeof TokenUnavailableReason.Type;

/**
 * The error when a personal identity can't read its token, or GitHub refuses the token. The
 * message never contains the token.
 */
export class GitHubTokenUnavailableError extends Schema.TaggedError<
  GitHubTokenUnavailableError,
  Brand.Brand<"@usine/github/error/GitHubTokenUnavailableError">
>("@usine/github/GitHubTokenUnavailableError")("GitHubTokenUnavailableError", {
  /** Where the token was read. */
  source: TokenSource,
  reason: TokenUnavailableReason,
  /** An operator-facing explanation of what to fix. */
  message: Schema.NonEmptyString,
}) {}

/**
 * The errors of a GitHub request made as the instance's GitHub identity: `GitHubAppError`, and a
 * personal identity's unusable token.
 */
export const GitHubError = Schema.Union([
  InstallationDiscoveryError,
  AppPermissionError,
  GitHubApiError,
  GitHubRateLimitError,
  InvalidGitHubResponseError,
  GitHubTokenUnavailableError,
]);
export type GitHubError = typeof GitHubError.Type;

/**
 * Returns whether GitHub gave a definite response that a retry won't change: no usable
 * installation, a missing permission, a token that the operator must replace, or a 4xx status
 * other than 408 and 429 (for example, 422 for an ungranted permission or 403 for a suspended
 * installation). Send failures, server errors, rate limits, a `gh auth token` run that failed
 * without saying why (`gh-failed`, such as a timeout), and responses that break GitHub's API
 * contract aren't refusals.
 */
export const isRefusal = (error: GitHubError): boolean =>
  Match.valueTags(error, {
    InstallationDiscoveryError: () => true,
    AppPermissionError: () => true,
    GitHubTokenUnavailableError: ({ reason }) => reason !== "gh-failed",
    GitHubApiError: ({ status }) =>
      Option.exists(status, (code) => code >= 400 && code < 500 && code !== 408 && code !== 429),
    GitHubRateLimitError: () => false,
    InvalidGitHubResponseError: () => false,
  });

/** A `GitHubApiError` whose response had an HTTP 5xx status. */
export type GitHubServerError = GitHubApiError & { readonly status: Option.Some<number> };

const isGitHubApiError = Schema.is(GitHubApiError);

/**
 * Returns whether `error` is a `GitHubApiError` with an HTTP 5xx status. GitHub server errors are
 * usually transient, so the same request can succeed later. Rate limits, refusals, send failures
 * without a response, and invalid responses aren't server errors.
 */
export const isServerError = <E>(error: E): error is E & GitHubServerError =>
  isGitHubApiError(error) &&
  Option.exists(error.status, (status) => status >= 500 && status <= 599);
