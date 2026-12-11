import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { Match } from "effect";

/** A failure of one repository's observation, as the streak rule reads it. */
export interface RepositoryFailure {
  readonly repository: RepositoryName;
  /** The tag of the error, such as `GitHubApiError`. */
  readonly errorTag: string;
}

/** The GitHub failures of one repository's observations in a row. */
export interface FailureStreak<Failure extends RepositoryFailure> {
  readonly consecutiveFailures: number;
  /** The GitHub failures of the latest observation. */
  readonly failures: ReadonlyArray<Failure>;
}

/** A settled repository observation, with the failures isolated within it. */
export type RepositoryOutcome<Failure extends RepositoryFailure> = {
  readonly repository: RepositoryName;
  readonly failures: ReadonlyArray<Failure>;
} & (
  | { readonly _tag: "Polled" }
  | { readonly _tag: "Failed"; readonly failure: Failure }
  | { readonly _tag: "RateLimited" }
  | { readonly _tag: "Skipped" }
);

/** What one `advance` decided about a repository's streak. */
export type StreakDecision = { readonly repository: RepositoryName } & (
  | { readonly _tag: "Recovered"; readonly previousConsecutive: number }
  | { readonly _tag: "Counting"; readonly consecutive: number }
  | { readonly _tag: "Reported"; readonly consecutive: number }
  | { readonly _tag: "Preserved" }
);

/** The observations in a row with a GitHub failure after which the failure is reported. */
export const REPORTED_STREAK = 3;

/** Returns safe log fields and a log level for a streak decision. */
export const decisionLogFields = (decision: StreakDecision) => ({
  repository: decision.repository,
  decision: decision._tag,
  ...Match.valueTags(decision, {
    Recovered: ({ previousConsecutive }) => ({
      level: previousConsecutive > 0 ? ("Info" as const) : ("Debug" as const),
      previousConsecutive,
    }),
    Counting: ({ consecutive }) => ({
      level: "Info" as const,
      consecutiveFailures: consecutive,
      reported: false,
    }),
    Reported: ({ consecutive }) => ({
      level: "Info" as const,
      consecutiveFailures: consecutive,
      reported: true,
    }),
    Preserved: () => ({ level: "Info" as const }),
  }),
});

/** Whether GitHub failed to answer, which may pass by itself and so counts toward a streak. */
const isGitHubFailure = (failure: RepositoryFailure): boolean =>
  failure.errorTag === "GitHubApiError" || failure.errorTag === "InvalidGitHubResponseError";

/**
 * Advances the streak of each of the `watched` repositories once with its `outcomes`. A GitHub
 * failure is reported from the third observation in a row that has one; any other failure at
 * once. A rate-limited or skipped observation keeps the repository's streak, and a repository
 * that is no longer watched loses it. Each caller keeps its own streaks, one observation per
 * repository and call.
 */
export const advance = <Failure extends RepositoryFailure>(
  previous: ReadonlyMap<string, FailureStreak<Failure>>,
  watched: ReadonlyArray<RepositoryName>,
  outcomes: ReadonlyArray<RepositoryOutcome<Failure>>,
) => {
  const active = new Set(watched.map(canonicalRepositoryName));
  const streaks = new Map([...previous].filter(([repository]) => active.has(repository)));
  const settled = new Map<string, Array<RepositoryOutcome<Failure>>>();
  for (const outcome of outcomes) {
    const key = canonicalRepositoryName(outcome.repository);
    settled.set(key, [...(settled.get(key) ?? []), outcome]);
  }
  const failures: Array<Failure> = [];
  const decisions: Array<StreakDecision> = [];

  for (const repository of new Map(
    watched.map((name) => [canonicalRepositoryName(name), name]),
  ).values()) {
    const key = canonicalRepositoryName(repository);
    const observations = settled.get(key) ?? [];
    const outcome: RepositoryOutcome<Failure> = observations[0] ?? {
      _tag: "Skipped",
      repository,
      failures: [],
    };
    const observed = observations.flatMap((observation) =>
      observation._tag === "Failed"
        ? [...observation.failures, observation.failure]
        : observation.failures,
    );
    failures.push(...observed.filter((failure) => !isGitHubFailure(failure)));
    const count = (): StreakDecision => {
      const github = observed.filter(isGitHubFailure);
      if (github.length === 0) {
        const previousConsecutive = streaks.get(key)?.consecutiveFailures ?? 0;
        streaks.delete(key);
        return { _tag: "Recovered", repository, previousConsecutive };
      }
      const consecutive = (streaks.get(key)?.consecutiveFailures ?? 0) + 1;
      streaks.set(key, { consecutiveFailures: consecutive, failures: github });
      return {
        _tag: consecutive >= REPORTED_STREAK ? "Reported" : "Counting",
        repository,
        consecutive,
      };
    };
    const preserve = (): StreakDecision => ({ _tag: "Preserved", repository });
    decisions.push(
      Match.valueTags(outcome, {
        Polled: count,
        Failed: count,
        RateLimited: preserve,
        Skipped: preserve,
      }),
    );
  }
  failures.push(
    ...[...streaks.values()].flatMap((streak) =>
      streak.consecutiveFailures >= REPORTED_STREAK ? streak.failures : [],
    ),
  );
  return { streaks, failures, decisions };
};
