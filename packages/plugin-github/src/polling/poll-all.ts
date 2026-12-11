import type { RepositoryName } from "@usine/core/repository";
import {
  advance,
  decisionLogFields,
  type FailureStreak,
  type RepositoryOutcome,
} from "@usine/github/failure-streaks";
import { DateTime, Effect, Option, Ref, Result } from "effect";
import { latestPollAt } from "@usine/github/failure";
import {
  type InterruptedRepositoryCycle,
  type LabelFinding,
  type PollCycle,
  type PollFailure,
  pollFailure,
  type RepositoryCycle,
  type RepositoryPollError,
  repositoryFailureLogFields,
} from "./cycle.ts";

/** The number of repositories polled in parallel, kept low for GitHub's per-token limits. */
const REPOSITORY_CONCURRENCY = 4;

/** The failure streaks of the repositories' polls, kept across cycles. */
export type PollFailureStreaks = Ref.Ref<ReadonlyMap<string, FailureStreak<PollFailure>>>;

/**
 * Polls each watched repository, isolating each repository's failure, and returns the cycle with
 * the failures that the streak rule reports. Moves the instance's GitHub backoff with `defer` to
 * each time a rate limit asks for.
 */
export const pollAll = Effect.fn("PollingTriggers.pollAll")(function* <
  Watched extends { readonly repository: RepositoryName },
  R,
>(
  watched: ReadonlyArray<Watched>,
  failureStreaks: PollFailureStreaks,
  {
    pollRepository,
    defer,
  }: {
    readonly pollRepository: (
      watched: Watched,
    ) => Effect.Effect<RepositoryCycle, RepositoryPollError | InterruptedRepositoryCycle, R>;
    readonly defer: (until: Option.Option<DateTime.Utc>) => Effect.Effect<void>;
  },
) {
  yield* Effect.annotateCurrentSpan({
    repositories: watched.map(({ repository }) => repository),
  });
  const settled = yield* Effect.forEach(
    watched,
    (repository) =>
      Effect.result(pollRepository(repository)).pipe(
        Effect.map((result) => ({ repository, result }) as const),
      ),
    { concurrency: REPOSITORY_CONCURRENCY },
  );

  const cycles: Array<RepositoryCycle> = [];
  const backoffs: Array<Option.Option<DateTime.Utc>> = [];
  const preflightFindings: Array<LabelFinding> = [];
  const outcomes: Array<RepositoryOutcome<PollFailure>> = [];
  for (const { repository: polled, result } of settled) {
    const { repository } = polled;
    if (Result.isSuccess(result)) {
      outcomes.push({ _tag: result.success._tag, repository, failures: result.success.failures });
      cycles.push(result.success);
      preflightFindings.push(...result.success.preflightFindings);
      continue;
    }
    const interrupted = result.failure._tag === "InterruptedRepositoryCycle";
    const error: RepositoryPollError = interrupted ? result.failure.error : result.failure;
    const failures = interrupted ? result.failure.failures : [];
    if (interrupted) {
      preflightFindings.push(...result.failure.preflightFindings);
      backoffs.push(result.failure.nextPollAt);
      yield* defer(result.failure.nextPollAt);
    }
    if (error._tag === "GitHubRateLimitError") {
      outcomes.push({ _tag: "RateLimited", repository, failures });
      // A rate-limit pause is scheduling input, not a repository failure.
      yield* Effect.logWarning("GitHub rate limit reached; delaying the next cycle", {
        repository,
        operation: error.operation,
        retryAt: DateTime.formatIso(error.retryAt),
      });
      backoffs.push(Option.some(error.retryAt));
      yield* defer(Option.some(error.retryAt));
      continue;
    }
    yield* Effect.logError("Repository poll cycle failed; siblings were unaffected", {
      repository,
      ...repositoryFailureLogFields(error),
    });
    outcomes.push({
      _tag: "Failed",
      repository,
      failures,
      failure: pollFailure(repository, error),
    });
  }
  const streaks = yield* Ref.get(failureStreaks);
  const reported = advance(
    streaks,
    watched.map(({ repository }) => repository),
    outcomes,
  );
  yield* Ref.set(failureStreaks, reported.streaks);
  for (const decision of reported.decisions) {
    const { level, ...fields } = decisionLogFields(decision);
    yield* Effect.logWithLevel(level)("Repository poll failure streak updated", fields);
  }
  return {
    repositories: watched.length,
    changedItems: cycles.reduce((sum, cycle) => sum + cycle.changedItems, 0),
    submissions: cycles.flatMap(({ submissions }) => submissions),
    revokedRuns: cycles.reduce((sum, cycle) => sum + cycle.revokedRuns, 0),
    failures: reported.failures,
    preflightFindings,
    nextPollAt: latestPollAt([...cycles.map(({ nextPollAt }) => nextPollAt), ...backoffs]),
  } satisfies PollCycle;
});
