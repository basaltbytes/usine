import { GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import type { SubmissionResult } from "@usine/core/run/submission";
import { failureLogFields, failureStatus } from "@usine/github/failure";
import type { GitHubError } from "@usine/github/identity";
import type { RepositoryNotRegisteredError } from "@usine/github/plugin";
import type { GitHubItemNotFoundError } from "@usine/github/polling";
import type { PluginError } from "@usine/plugin";
import { type Brand, DateTime, Option, Schema } from "effect";

/** A failure of one repository's poll, isolated from the other repositories. */
export class PollFailure extends Schema.Class<
  PollFailure,
  Brand.Brand<"@usine/orchestrator/plugins/bundled/github/polling/cycle/PollFailure">
>("@usine/plugin-github/PollFailure")({
  repository: RepositoryName,
  /** The failure tag for callers to classify the error. */
  errorTag: Schema.NonEmptyString,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
  /** The HTTP status of GitHub's answer, for a `GitHubApiError` that GitHub answered. */
  status: Schema.optionalKey(Schema.Int),
}) {}

/** A declared label that the poll couldn't create in a repository. */
export class LabelFinding extends Schema.Class<
  LabelFinding,
  Brand.Brand<"@usine/orchestrator/plugins/bundled/github/polling/cycle/LabelFinding">
>("@usine/plugin-github/LabelFinding")({
  repository: RepositoryName,
  label: GitHubLabelName,
  errorTag: Schema.NonEmptyString,
  message: Schema.NonEmptyString,
  status: Schema.optionalKey(Schema.Int),
}) {}

/** The outcome of one poll over every registered repository, with its isolated failures. */
export interface PollCycle {
  /** The number of repositories polled in the cycle. */
  readonly repositories: number;
  /** The number of items that GitHub reported changed. */
  readonly changedItems: number;
  /** What the run engine did with each loop match, duplicates and refusals included. */
  readonly submissions: ReadonlyArray<SubmissionResult>;
  /** The number of runs revoked because their item stopped matching. */
  readonly revokedRuns: number;
  /** The repository failures that the streak rule reports. */
  readonly failures: ReadonlyArray<PollFailure>;
  /** The declared labels that couldn't be created; trigger evaluation continues. */
  readonly preflightFindings: ReadonlyArray<LabelFinding>;
  /** The earliest permitted next poll after a GitHub backoff, or `None` without one. */
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

/** Recoverable failures that leave a repository eligible for another poll. */
export type RepositoryPollError =
  | GitHubError
  | GitHubItemNotFoundError
  | PluginError
  | RepositoryNotRegisteredError;

/** Returns safe log fields for a failed repository operation. */
export const repositoryFailureLogFields = (error: RepositoryPollError) => failureLogFields(error);

/** Returns the failure record of `error` in `repository`, with `suffix` after its message. */
export const pollFailure = (
  repository: RepositoryName,
  error: RepositoryPollError,
  suffix = "",
): PollFailure =>
  PollFailure.make({
    repository,
    errorTag: error._tag,
    message: `${repositoryFailureLogFields(error).message}${suffix}`,
    ...failureStatus(error),
  });

export type RepositoryCycle = {
  readonly changedItems: number;
  readonly submissions: ReadonlyArray<SubmissionResult>;
  readonly revokedRuns: number;
  readonly failures: ReadonlyArray<PollFailure>;
  readonly preflightFindings: ReadonlyArray<LabelFinding>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
} & ({ readonly _tag: "Polled" } | { readonly _tag: "RateLimited" });

/** A cycle whose preflight finished but whose repository poll failed. */
export interface InterruptedRepositoryCycle {
  readonly _tag: "InterruptedRepositoryCycle";
  readonly error: RepositoryPollError;
  /** Preflight failures, kept through the interruption. */
  readonly failures: ReadonlyArray<PollFailure>;
  readonly preflightFindings: ReadonlyArray<LabelFinding>;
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
