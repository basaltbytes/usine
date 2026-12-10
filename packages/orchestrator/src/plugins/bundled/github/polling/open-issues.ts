import type { ManagedRepo } from "@usine/config/factory";
import { GitHubItemKey } from "@usine/core/item";
import { GitHubPolling } from "@usine/github/polling";
import { Array as Arr, DateTime, Duration, Effect, Option, Result, Schema } from "effect";
import type { SourceIntake } from "../../../intake/intake.ts";
import { RepositoryPollFailure } from "@usine/api/needs";
import { repositoryFailureLogFields } from "./cycle.ts";
import { failureStatus } from "../../../../github-access/github-access.ts";
import { gitHubItemKey } from "./repository-sync.ts";
import { issueStream } from "../streams.ts";

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);

/** The cooldown after a successful open issue check of a repository. */
export const OPEN_ISSUE_CHECK_INTERVAL = Duration.minutes(10);

/** The result of one open issue check in a poll cycle. */
interface OpenIssueCheck {
  readonly revokedRuns: number;
  readonly failures: ReadonlyArray<RepositoryPollFailure>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

export const NO_OPEN_ISSUE_CHECK: OpenIssueCheck = {
  revokedRuns: 0,
  failures: [],
  nextPollAt: Option.none(),
};

/**
 * Reports each issue that the intake holds as open in `repository` and GitHub no longer has as
 * gone, which marks it gone and revokes its unstarted Runs. Reports GitHub request failures
 * without failing the cycle; fails on persistence errors.
 */
export const checkOpenIssues = Effect.fn("PollingTriggers.checkOpenIssues")(function* (
  intake: SourceIntake,
  repository: ManagedRepo,
) {
  yield* Effect.annotateCurrentSpan({ repository: repository.name });
  const github = yield* GitHubPolling;
  const unsettled = yield* intake.unsettled(issueStream.name, repository.name);
  const open = Arr.filterMap(unsettled, (key) =>
    Option.match(decodeItemKey(key), {
      onNone: () => Result.failVoid,
      onSome: ([, , number]) => Result.succeed(number),
    }),
  );
  if (open.length === 0) {
    yield* Effect.logDebug("No open issues to check against GitHub", {
      repository: repository.name,
    });
    return NO_OPEN_ISSUE_CHECK;
  }
  const result = yield* Effect.result(github.missingIssues(repository.name, open));
  if (Result.isFailure(result)) {
    const error = result.failure;
    if (error._tag === "GitHubRateLimitError") {
      yield* Effect.logWarning("Open-issue check rate-limited; retrying after GitHub backoff", {
        repository: repository.name,
        openIssues: open.length,
        operation: error.operation,
        retryAt: DateTime.formatIso(error.retryAt),
      });
      return { ...NO_OPEN_ISSUE_CHECK, nextPollAt: Option.some(error.retryAt) };
    }
    yield* Effect.logError("Open-issue check failed; retrying next poll cycle", {
      repository: repository.name,
      openIssues: open.length,
      ...repositoryFailureLogFields(error),
    });
    return {
      ...NO_OPEN_ISSUE_CHECK,
      failures: [
        RepositoryPollFailure.make({
          repository: repository.name,
          errorTag: error._tag,
          message: repositoryFailureLogFields(error).message,
          ...failureStatus(error),
        }),
      ],
    };
  }
  let revokedRuns = 0;
  for (const number of result.success) {
    const { revokedRuns: revoked, projectionMarkedGone } = yield* intake.gone(
      issueStream.name,
      repository.name,
      gitHubItemKey(repository.name, number),
    );
    revokedRuns += revoked;
    yield* Effect.logInfo("GitHub no longer has an open issue; it leaves the open lanes", {
      repository: repository.name,
      item: number,
      revokedRuns: revoked,
      projectionMarkedGone,
    });
  }
  yield* Effect.logDebug("Checked open issues against GitHub", {
    repository: repository.name,
    openIssues: open.length,
    missingIssues: result.success.length,
  });
  return { ...NO_OPEN_ISSUE_CHECK, revokedRuns } satisfies OpenIssueCheck;
});
