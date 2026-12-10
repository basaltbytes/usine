import type { ConfigFileError } from "@usine/config/file";
import { RepositoryName } from "@usine/core/repository";
import { type RunEngineError, SubmissionResult } from "@usine/engine/engine";
import type { ExpressionError } from "@usine/expression/expression-engine";
import type { GitHubError, GitHubTokenUnavailableError } from "@usine/github/identity";
import type { GitHubItemNotFoundError } from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { type Brand, DateTime, Effect, Option, Schema } from "effect";
import { LabelPreflightFinding } from "../../../../label-reconciler.ts";
import { configFileErrorLogFields } from "../../../../trigger-submission.ts";

/**
 * A failure isolated to one repository, or to one Loop and Item in it. A Loop that can't evaluate
 * an Item is reported every cycle until the Item or Loop changes.
 */
export class RepositoryPollFailure extends Schema.Class<
  RepositoryPollFailure,
  Brand.Brand<"@usine/orchestrator/polling/cycle/RepositoryPollFailure">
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

/** Polls that failed because the personal identity's GitHub token can't be used. */
export class TokenUnavailability extends Schema.Class<
  TokenUnavailability,
  Brand.Brand<"@usine/orchestrator/polling/cycle/TokenUnavailability">
>("@usine/orchestrator/TokenUnavailability")({
  /** Why the token can't be used and how to fix it, from the cycle's last poll that failed. */
  message: Schema.String,
  /** When the first cycle of the cycles in a row with such a failure completed. */
  since: Schema.DateTimeUtc,
}) {}

/** When one managed repository last completed a poll in this process. */
export class RepositoryPoll extends Schema.Class<
  RepositoryPoll,
  Brand.Brand<"@usine/orchestrator/polling/cycle/RepositoryPoll">
>("@usine/orchestrator/RepositoryPoll")({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The time polling last completed for this repository. */
  completedAt: Schema.DateTimeUtc,
}) {}

/** The outcome of one poll over all managed repositories, with isolated failures and backoff. */
export class PollCycle extends Schema.Class<
  PollCycle,
  Brand.Brand<"@usine/orchestrator/polling/cycle/PollCycle">
>("@usine/orchestrator/PollCycle")({
  /**
   * When each managed repository last completed a poll in this process. Repositories that haven't
   * completed one are absent.
   */
  repositoryPolls: Schema.Array(RepositoryPoll).pipe(
    Schema.withConstructorDefault(Effect.succeed([])),
  ),
  /** The number of watched repositories evaluated in this cycle. */
  repositories: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The number of changed items processed by the cycle. */
  changedItems: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Run engine results for trigger submissions, including duplicates and refusals. */
  submissions: Schema.Array(SubmissionResult),
  /** The number of Runs this cycle revoked because their Item stopped matching. */
  revokedRuns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Repository failures retained while other repositories continue. */
  failures: Schema.Array(RepositoryPollFailure),
  /** Declared labels that could not be created; trigger evaluation continues. */
  preflightFindings: Schema.Array(LabelPreflightFinding),
  /** The earliest permitted next poll after GitHub backoff, or `None` without backoff. */
  nextPollAt: Schema.Option(Schema.DateTimeUtc),
  /** Set while `failures` has a failure of the personal identity's GitHub token. */
  tokenUnavailable: Schema.Option(TokenUnavailability).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}

/** Recoverable failures that leave a repository eligible for another poll. */
export type RepositoryPollError =
  | ConfigFileError
  | ExpressionError
  | GitHubError
  | GitHubItemNotFoundError
  | PluginError
  | RunEngineError;

/** Returns safe log fields for a failed repository operation. */
export const repositoryFailureLogFields = (error: RepositoryPollError) => {
  const common = { errorTag: error._tag, message: error.message };
  if (error._tag === "InvalidGitHubResponseError") {
    const detail = error.detail.slice(0, 500);
    return {
      ...common,
      operation: error.operation,
      detail,
      message: `${error.operation}: ${error.message}: ${detail}`,
    };
  }
  if (
    error._tag === "GitHubApiError" ||
    error._tag === "GitHubRateLimitError" ||
    error._tag === "GitHubItemNotFoundError"
  ) {
    return {
      ...common,
      operation: error.operation,
      message: `${error.operation}: ${error.message}`,
    };
  }
  if (error._tag === "ConfigFileError") {
    return { ...common, ...configFileErrorLogFields(error) };
  }
  if (error._tag === "ExpressionCheckError" || error._tag === "ExpressionEvaluationError") {
    return { ...common, expression: error.source };
  }
  return common;
};

export type RepositoryCycle = {
  readonly changedItems: number;
  readonly submissions: ReadonlyArray<SubmissionResult>;
  readonly revokedRuns: number;
  readonly failures: ReadonlyArray<RepositoryPollFailure>;
  readonly preflightFindings: ReadonlyArray<LabelPreflightFinding>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
} & ({ readonly _tag: "Polled" } | { readonly _tag: "RateLimited" });

/** A cycle whose preflight finished but whose repository poll failed. */
export interface InterruptedRepositoryCycle {
  readonly _tag: "InterruptedRepositoryCycle";
  readonly error: RepositoryPollError;
  /**
   * Preflight failures and the Loop failures recorded in the cursor, kept through the interruption.
   */
  readonly failures: ReadonlyArray<RepositoryPollFailure>;
  readonly preflightFindings: ReadonlyArray<LabelPreflightFinding>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

/** Returns the latest requested backoff time, or `None` to use the configured interval. */
export const latestPollAt = (
  values: ReadonlyArray<Option.Option<DateTime.Utc>>,
): Option.Option<DateTime.Utc> => {
  const epochs = values.flatMap((value) =>
    Option.match(value, {
      onNone: () => [],
      onSome: (dateTime) => [DateTime.toEpochMillis(dateTime)],
    }),
  );
  return epochs.length === 0 ? Option.none() : DateTime.make(Math.max(...epochs));
};
