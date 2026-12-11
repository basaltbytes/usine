import { InstanceScope } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import { jsonKey } from "@usine/core/json-key";
import { type RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import {
  type AccessInspectionError,
  AccessProblem,
  type AccessReport,
  AppInstallationRequested,
  AppNotInstalled,
  AppOwnedByOtherAccount,
  GitHubAccessInspector,
  accessProblemKey,
  problemRepositories,
} from "@usine/github/diagnosis";
import type { RepositoryUnreachableError } from "@usine/github/identity";
import {
  Array as Arr,
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Queue,
  Ref,
  Schema,
} from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { accessProblemText } from "./explanation.ts";
import type { RepositoryPollError } from "../plugins/bundled/github/polling/cycle.ts";

/** The wait before the next check while the latest report has no problem. */
const CLEAR_INTERVAL = Duration.minutes(15);
/** The wait before the next check while the latest report has a problem. */
const PROBLEM_INTERVAL = Duration.seconds(60);
/** The wait after the first failed check; it doubles with each further failure. */
const FAILURE_INTERVAL = Duration.seconds(60);
/** The longest wait between a hint and the check that it requests. */
const HINT_DELAY = Duration.seconds(30);
/** How long after a check without a problem hints are ignored, in milliseconds. */
const HINT_FLOOR_MS = 5 * 60 * 1_000;
/** The shortest wait for a rate limit's retry time. */
const MIN_WAIT = Duration.seconds(1);
/**
 * How long after a check ends explanations answer from its result without a new check, in
 * milliseconds.
 */
const EXPLAIN_FLOOR_MS = 60 * 1_000;
/** The longest wait for the check that an explanation runs. */
const EXPLAIN_WAIT = Duration.seconds(20);
/**
 * The age after which a report with problems no longer explains anything, in milliseconds. While
 * a problem lasts, a check runs every 60 seconds, so only failing checks leave a report this old.
 */
const STALE_AFTER_MS = 5 * 60 * 1_000;

/** The HTTP statuses of a GitHub refusal that an access problem can explain. */
const REFUSED_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/** A failure that `isAccessRefusal` classifies: its error tag, and its HTTP status, if any. */
export interface RefusalFacts {
  readonly errorTag: string;
  readonly status?: number;
}

/**
 * Whether GitHub refused a request in a way that an access problem can explain: the App's
 * installation or permissions refused it, or GitHub answered 401, 403, or 404.
 */
export const isAccessRefusal = ({ errorTag, status }: RefusalFacts): boolean =>
  errorTag === "InstallationDiscoveryError" ||
  errorTag === "AppPermissionError" ||
  (errorTag === "GitHubApiError" && status !== undefined && REFUSED_STATUSES.has(status));

/** The HTTP status of a GitHub answer that failed, as the optional field of a failure record. */
export const failureStatus = (error: RepositoryPollError): { readonly status?: number } =>
  error._tag === "GitHubApiError"
    ? Option.match(error.status, { onNone: () => ({}), onSome: (status) => ({ status }) })
    : {};

// Problems are already validated; their key is derived synchronously.
// @effect-diagnostics-next-line schemaSync:off
const encodeProblems = Schema.encodeSync(Schema.Array(AccessProblem));

/** A key that changes whenever `problems` changes, including a problem's details. */
export const problemsKey = (problems: ReadonlyArray<AccessProblem>): string =>
  jsonKey(encodeProblems(problems));

/**
 * Returns `report` while it can explain refusals: a report without problems, or one whose
 * problems a check found less than 5 minutes before `now`, in epoch milliseconds.
 */
export const currentReport = (
  report: Option.Option<AccessReport>,
  now: number,
): Option.Option<AccessReport> =>
  Option.filter(
    report,
    ({ problems, checkedAt }) =>
      problems.length === 0 || now - DateTime.toEpochMillis(checkedAt) <= STALE_AFTER_MS,
  );

/**
 * Returns the first problem of `report` that names `repository`, compared without case, with the
 * other repositories left out: they can belong to projects that the reader of the text can't see.
 */
const problemFor = (
  report: AccessReport,
  repository: RepositoryName,
): Option.Option<AccessProblem> => {
  const name = canonicalRepositoryName(repository);
  const namedIn = (problem: AccessProblem) =>
    problemRepositories(problem).filter((named) => canonicalRepositoryName(named) === name);
  return Option.fromUndefinedOr(
    report.problems.find((problem) => namedIn(problem).length > 0),
  ).pipe(
    Option.map((problem) => {
      const repositories = namedIn(problem);
      if (!Arr.isReadonlyArrayNonEmpty(repositories)) return problem;
      return Match.valueTags(problem, {
        AppNotInstalled: (found): AccessProblem => AppNotInstalled.make({ ...found, repositories }),
        AppOwnedByOtherAccount: (found): AccessProblem =>
          AppOwnedByOtherAccount.make({ ...found, repositories }),
        AppInstallationRequested: (found): AccessProblem =>
          AppInstallationRequested.make({ ...found, repositories }),
        AppCredentialsRejected: (found): AccessProblem => found,
        AppInstalledMoreThanOnce: (found): AccessProblem => found,
        AppInstallationSuspended: (found): AccessProblem => found,
        AppPermissionsMissing: (found): AccessProblem => found,
        AppPermissionsNotAccepted: (found): AccessProblem => found,
        AppRepositoryNotSelected: (found): AccessProblem => found,
        RepositoryRenamed: (found): AccessProblem => found,
        RepositoryNotFound: (found): AccessProblem => found,
      });
    }),
  );
};

/** The access checks that failed in a row since the last one that ended with a report. */
export interface AccessCheckFailure {
  /** The tag of the latest failure, or `Defect` for an unexpected error. */
  readonly errorTag: string;
  readonly message: string;
  /** When the first of these checks failed. */
  readonly since: DateTime.Utc;
  readonly failures: number;
}

interface MonitorState {
  readonly report: Option.Option<AccessReport>;
  readonly failure: Option.Option<AccessCheckFailure>;
  /** When the last check ended, with a report or a failure, in epoch milliseconds. */
  readonly ended: Option.Option<number>;
}

/** Returns the wait before the next check after `exit`, given the failures in a row. */
const nextCheck = (
  exit: Exit.Exit<AccessReport, AccessInspectionError>,
  failures: number,
  now: number,
): Duration.Duration => {
  if (Exit.isSuccess(exit))
    return exit.value.problems.length === 0 ? CLEAR_INTERVAL : PROBLEM_INTERVAL;
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isSome(error) && error.value._tag === "GitHubRateLimitError") {
    return Duration.max(
      Duration.millis(DateTime.toEpochMillis(error.value.retryAt) - now),
      MIN_WAIT,
    );
  }
  return Duration.min(
    Duration.times(FAILURE_INTERVAL, 2 ** Math.max(failures - 1, 0)),
    CLEAR_INTERVAL,
  );
};

/**
 * Checks the GitHub App's access to the registry repositories in the background, and keeps the
 * latest report for Needs attention.
 */
export class GitHubAccess extends Context.Service<
  GitHubAccess,
  {
    /** The latest check that ended with a report, or `None` before one does. */
    readonly latest: Effect.Effect<Option.Option<AccessReport>>;
    /** The checks that failed in a row since the latest report, or `None` after a report. */
    readonly failure: Effect.Effect<Option.Option<AccessCheckFailure>>;
    /**
     * Checks now and returns the report. A call while a check runs gets that check's result. A
     * failed check keeps the previous report.
     */
    readonly check: Effect.Effect<AccessReport, AccessInspectionError>;
    /**
     * Requests a check within 30 seconds; the hints in that time share one check. Ignored while
     * a problem is known or checks fail, which bring their own checks, and for 5 minutes after
     * a check that found no problem.
     */
    readonly hint: Effect.Effect<void>;
    /**
     * Returns the text of the problem that names `repository`, such as an App that can't be
     * installed on the repository's owner, with its fix. The text names no other repository.
     * Checks first, and waits at most 20 seconds for the check, unless the last check ended less
     * than 60 seconds ago; a check that runs is shared. Answers from the latest report when the
     * check fails or takes longer. Returns `None` when no problem names the repository, or when
     * the report with problems is more than 5 minutes old.
     */
    readonly explain: (repository: RepositoryName) => Effect.Effect<Option.Option<string>>;
  }
>()("@usine/orchestrator/github-access/github-access/GitHubAccess") {
  /**
   * Checks at startup, then 15 minutes after a check without a problem, 60 seconds after a check
   * with a problem, after a failed check 60 seconds doubled for each failure in a row up to 15
   * minutes or at GitHub's retry time, and within 30 seconds of an accepted hint. Reads the
   * registry at each check, and publishes an attention change when the problems or the failures
   * change. A defect fails the check and the next one runs.
   */
  static readonly layer: Layer.Layer<GitHubAccess, never, GitHubAccessInspector | CurrentInstance> =
    Layer.effect(
      GitHubAccess,
      Effect.gen(function* () {
        const inspector = yield* GitHubAccessInspector;
        const instances = yield* CurrentInstance;
        const bus = yield* ChangeBus;
        const scope = yield* Effect.scope;
        const state = yield* Ref.make<MonitorState>({
          report: Option.none(),
          failure: Option.none(),
          ended: Option.none(),
        });
        const running = yield* Ref.make(
          Option.none<Deferred.Deferred<AccessReport, AccessInspectionError>>(),
        );
        const hints = yield* Queue.dropping<void>(1);
        const changed = bus.publish([
          { audience: InstanceScope.make(), target: { kind: "attention", id: "instance" } },
        ]);

        const recordReport = Effect.fnUntraced(function* (report: AccessReport) {
          const ended = yield* Clock.currentTimeMillis;
          const previous = yield* Ref.getAndSet(state, {
            report: Option.some(report),
            failure: Option.none(),
            ended: Option.some(ended),
          });
          const before = Option.match(previous.report, {
            onNone: () => [],
            onSome: ({ problems }) => problems,
          });
          const keys = report.problems.map(accessProblemKey);
          const earlier = new Set(before.map(accessProblemKey));
          const fields = {
            problems: keys,
            added: keys.filter((key) => !earlier.has(key)),
            removed: [...earlier].filter((key) => !keys.includes(key)),
            covered: report.covered.length,
            failedChecks: Option.match(previous.failure, {
              onNone: () => 0,
              onSome: ({ failures }) => failures,
            }),
          };
          const problemsChanged = problemsKey(before) !== problemsKey(report.problems);
          if (problemsChanged || Option.isSome(previous.failure)) yield* changed;
          if (problemsChanged || Option.isNone(previous.report)) {
            yield* Effect.logInfo(
              report.problems.length === 0
                ? "Checked GitHub App access; no problem found"
                : "Checked GitHub App access; the problems changed",
              fields,
            );
          } else {
            yield* Effect.logDebug("Checked GitHub App access; the problems are unchanged", fields);
          }
        });

        const recordFailure = Effect.fnUntraced(function* (errorTag: string, message: string) {
          const now = yield* DateTime.now;
          const ended = now.pipe(DateTime.toEpochMillis, Option.some);
          const next = yield* Ref.updateAndGet(state, (current) => ({
            ...current,
            ended,
            failure: Option.some(
              Option.match(current.failure, {
                onNone: () => ({ errorTag, message, since: now, failures: 1 }),
                onSome: (failure) => ({
                  ...failure,
                  errorTag,
                  message,
                  failures: failure.failures + 1,
                }),
              }),
            ),
          }));
          yield* changed;
          yield* Effect.logWarning(
            "Could not check GitHub App access; keeping the previous report",
            {
              errorTag,
              message,
              failedChecks: Option.match(next.failure, {
                onNone: () => 0,
                onSome: ({ failures }) => failures,
              }),
            },
          );
        });

        const inspectNow = Effect.gen(function* () {
          const { config } = yield* instances.get;
          const registry = config.repos.map(({ name }) => name);
          yield* Effect.annotateCurrentSpan({ repositories: registry.length });
          const report = yield* inspector.inspect(registry);
          yield* recordReport(report);
          return report;
        }).pipe(
          Effect.tapError((error) => recordFailure(error._tag, error.message)),
          Effect.tapDefect((defect) =>
            Effect.logError("The GitHub App access check failed with a defect", {
              defect: Cause.pretty(Cause.die(defect)),
            }).pipe(
              Effect.andThen(
                recordFailure(
                  "Defect",
                  "The access check stopped on an unexpected error; the server log has the details.",
                ),
              ),
            ),
          ),
          Effect.withSpan("GitHubAccess.check"),
        );

        // One inspection at a time: a call during a check waits for its result. The inspection
        // runs in the layer's scope, so a caller that leaves doesn't stop it for the others.
        const check = Effect.gen(function* () {
          const mine = yield* Deferred.make<AccessReport, AccessInspectionError>();
          const shared = yield* Ref.modify(running, (current) =>
            Option.match(current, {
              onNone: () => [mine, Option.some(mine)] as const,
              onSome: (other) => [other, current] as const,
            }),
          );
          if (shared === mine) {
            // The next caller starts a new check once this one ends: `running` is cleared before
            // the waiting callers resume.
            yield* inspectNow.pipe(
              Effect.exit,
              Effect.tap(() => Ref.set(running, Option.none())),
              Effect.flatMap((exit) => Deferred.done(mine, exit)),
              Effect.forkIn(scope),
            );
          } else {
            yield* Effect.logDebug("GitHub access check already running; waiting for its result");
          }
          return yield* Deferred.await(shared);
        });

        // A hint received while waiting brings the check forward; hints until it ends share it.
        const cycle = Effect.gen(function* () {
          yield* Queue.clear(hints);
          const exit = yield* Effect.exit(check);
          yield* Queue.clear(hints);
          const { failure } = yield* Ref.get(state);
          const now = yield* Clock.currentTimeMillis;
          const failures = Option.match(failure, {
            onNone: () => 0,
            onSome: (failed) => failed.failures,
          });
          const wait = nextCheck(exit, failures, now);
          yield* Effect.logDebug("Next GitHub App access check scheduled", {
            inMillis: Duration.toMillis(wait),
          });
          yield* Queue.take(hints).pipe(
            Effect.andThen(Effect.sleep(HINT_DELAY)),
            Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.void }),
          );
        });
        yield* cycle.pipe(Effect.forever, Effect.forkScoped);

        const ignoredBecause = Effect.gen(function* () {
          const { report, failure } = yield* Ref.get(state);
          if (Option.exists(report, ({ problems }) => problems.length > 0))
            return Option.some("a problem is known, and checks run every 60 seconds");
          if (Option.isSome(failure))
            return Option.some("the last check failed, and the next one is scheduled");
          const now = yield* Clock.currentTimeMillis;
          if (
            Option.exists(
              report,
              ({ checkedAt }) => now - DateTime.toEpochMillis(checkedAt) < HINT_FLOOR_MS,
            )
          )
            return Option.some("a check found no problem less than 5 minutes ago");
          return Option.none<string>();
        });

        const hint = Effect.gen(function* () {
          const ignored = yield* ignoredBecause;
          if (Option.isSome(ignored)) {
            yield* Effect.logDebug("GitHub access check hint ignored", { reason: ignored.value });
            return;
          }
          if (yield* Queue.offer(hints, undefined)) {
            yield* Effect.logDebug("GitHub access check requested within 30 seconds");
          }
        }).pipe(Effect.withSpan("GitHubAccess.hint"));

        // Explanations start a check only when the last one ended 60 seconds ago or more, so that
        // many refused Attempts or turns don't start a GitHub inspection each.
        const checkToExplain = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const { ended } = yield* Ref.get(state);
          const inFlight = yield* Ref.get(running);
          if (Option.isNone(inFlight) && Option.exists(ended, (at) => now - at < EXPLAIN_FLOOR_MS))
            return { check: "skipped: the last check ended less than 60 seconds ago" };
          const exit = yield* Effect.exit(Effect.timeoutOption(check, EXPLAIN_WAIT));
          if (Exit.isFailure(exit))
            return {
              check: "failed",
              errorTag: Option.match(Cause.findErrorOption(exit.cause), {
                onNone: () => "Defect",
                onSome: ({ _tag }) => _tag,
              }),
            };
          return { check: Option.isSome(exit.value) ? "ended" : "took longer than 20 seconds" };
        });

        const explain = Effect.fn("GitHubAccess.explain")(function* (repository: RepositoryName) {
          yield* Effect.annotateCurrentSpan({ repository });
          // A check that ends after the wait goes on in the layer's scope and updates the report.
          const checked = yield* checkToExplain;
          const now = yield* Clock.currentTimeMillis;
          const { report } = yield* Ref.get(state);
          const problem = currentReport(report, now).pipe(
            Option.flatMap((current) => problemFor(current, repository)),
          );
          if (Option.isNone(problem)) {
            yield* Effect.logInfo("No GitHub access problem explains the repository", {
              repository,
              ...checked,
            });
            return Option.none<string>();
          }
          yield* Effect.logInfo("Explained the repository with a GitHub access problem", {
            repository,
            problem: accessProblemKey(problem.value),
            ...checked,
          });
          return Option.some(accessProblemText(problem.value));
        });

        return {
          latest: Effect.map(Ref.get(state), ({ report }) => report),
          failure: Effect.map(Ref.get(state), ({ failure }) => failure),
          check,
          hint,
          explain,
        };
      }),
    );
}

/**
 * Returns the text that says why the GitHub identity can't use `error.repository`: the access
 * problem that names the repository, when the instance has an App and `access` finds one, else
 * the error's own message.
 */
export const unreachableMessage = (
  access: Option.Option<GitHubAccess["Service"]>,
  error: RepositoryUnreachableError,
): Effect.Effect<string> =>
  Option.match(access, {
    onNone: () => Effect.succeed(error.message),
    onSome: (monitor) =>
      Effect.map(
        monitor.explain(error.repository),
        Option.getOrElse(() => error.message),
      ),
  });
