import type { RepositoryName } from "@usine/core/repository";
import { issueStreamName } from "@usine/github/items";
import { GitHubItemKey, gitHubItemKey } from "@usine/github/item";
import { PluginGitHub } from "@usine/github/plugin";
import type { ChangedIssue } from "@usine/github/polling";
import type { TriggerIntake } from "@usine/plugin/source";
import { Array as Arr, DateTime, Duration, Effect, Option, Result, Schema } from "effect";
import { type PollFailure, pollFailure, repositoryFailureLogFields } from "./cycle.ts";

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);
const decodeUpdatedAt = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString);

/** The cooldown after a successful open issue check of a repository. */
export const OPEN_ISSUE_CHECK_INTERVAL = Duration.minutes(10);

/** The result of one open issue check in a poll cycle. */
interface OpenIssueCheck {
  /** Issues whose stored snapshots are stale. */
  readonly changed: ReadonlyArray<ChangedIssue>;
  readonly failures: ReadonlyArray<PollFailure>;
  readonly nextPollAt: Option.Option<DateTime.Utc>;
}

export const NO_OPEN_ISSUE_CHECK: OpenIssueCheck = {
  changed: [],
  failures: [],
  nextPollAt: Option.none(),
};

/**
 * Marks missing issues as gone and returns changed issues for the cycle to observe.
 * Reports GitHub request failures without failing the cycle. Fails on persistence errors.
 */
export const checkOpenIssues = Effect.fn("PollingTriggers.checkOpenIssues")(function* (
  intake: TriggerIntake,
  repository: RepositoryName,
) {
  yield* Effect.annotateCurrentSpan({ repository });
  const github = yield* PluginGitHub;
  const unsettled = yield* intake.unsettled(issueStreamName, Option.some(repository));
  const open = Arr.filterMap(unsettled, ({ itemKey, payload }) =>
    Option.match(decodeItemKey(itemKey), {
      onNone: () => Result.failVoid,
      onSome: ([, , number]) =>
        Result.succeed({ number, updatedAt: decodeUpdatedAt(payload.updatedAt) }),
    }),
  );
  if (open.length === 0) {
    yield* Effect.logDebug("No open issues to check against GitHub", {
      repository,
    });
    return NO_OPEN_ISSUE_CHECK;
  }
  const result = yield* Effect.result(github.polling.checkOpenIssues(repository, open));
  if (Result.isFailure(result)) {
    const error = result.failure;
    if (error._tag === "GitHubRateLimitError") {
      yield* Effect.logWarning("Open-issue check rate-limited; retrying after GitHub backoff", {
        repository,
        openIssues: open.length,
        operation: error.operation,
        retryAt: DateTime.formatIso(error.retryAt),
      });
      return { ...NO_OPEN_ISSUE_CHECK, nextPollAt: Option.some(error.retryAt) };
    }
    yield* Effect.logError("Open-issue check failed; retrying next poll cycle", {
      repository,
      openIssues: open.length,
      ...repositoryFailureLogFields(error),
    });
    return {
      ...NO_OPEN_ISSUE_CHECK,
      failures: [pollFailure(repository, error)],
    };
  }
  const { missing, changed } = result.success;
  for (const number of missing) {
    yield* intake.gone(issueStreamName, Option.some(repository), gitHubItemKey(repository, number));
    yield* Effect.logInfo("GitHub no longer has an open issue; it leaves the open lanes", {
      repository,
      item: number,
    });
  }
  yield* Effect.logDebug("Checked open issues against GitHub", {
    repository,
    openIssues: open.length,
    missingIssues: missing.length,
    changedIssues: changed.length,
  });
  return { ...NO_OPEN_ISSUE_CHECK, changed } satisfies OpenIssueCheck;
});
