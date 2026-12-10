import type { RepositoryPollFailure } from "@usine/api/needs";
import { PluginName, type SourceFailure } from "@usine/core/plugin";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import {
  advance,
  decisionLogFields,
  type FailureStreak,
  type RepositoryOutcome,
} from "@usine/github/failure-streaks";
import type { GitHubTokenUnavailableError } from "@usine/github/identity";
import {
  Array as Arr,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Result,
  Semaphore,
} from "effect";
import { CurrentInstance } from "../current-instance/current-instance.ts";
import { isAccessRefusal } from "@usine/github/failure";
import { GitHubAccess } from "../github-access/github-access.ts";
import { GitHubBackoff } from "../github-client/backoff.ts";
import { GitHubTokenRecord } from "../github-client/token.ts";
import { ciReconcileFailed, coreFailure } from "../plugins/core-messages.ts";
import { SourceFailures } from "../plugins/source/failures.ts";
import { SourceStatus } from "../plugins/source/status.ts";
import { CiMonitor } from "./ci.ts";

/** The name under which the core reports its own failures, beside the plugins'. */
const CORE_SOURCE = PluginName.make("usine");

const RATE_LIMITED: string = "GitHubRateLimitError";
const TOKEN_UNAVAILABLE: GitHubTokenUnavailableError["_tag"] = "GitHubTokenUnavailableError";

/** Returns the key of the failure of `repository`'s CI waits: `ci:<repository>`. */
const ciFailureKey = (repository: RepositoryName): string =>
  `ci:${canonicalRepositoryName(repository)}`;

/** What the reconciles left for each repository, by canonical name. */
interface ReconcileState {
  readonly streaks: ReadonlyMap<string, FailureStreak<RepositoryPollFailure>>;
  /** The failures to report, after the streak rule. */
  readonly reported: ReadonlyMap<string, ReadonlyArray<RepositoryPollFailure>>;
}

/** Returns the failure that the core reports for a repository whose CI waits failed `failures`. */
const ciSourceFailure = (
  failures: readonly [RepositoryPollFailure, ...RepositoryPollFailure[]],
) => {
  const [{ repository, errorTag, message, status }] = failures;
  return coreFailure(
    ciReconcileFailed,
    { repository, errorTag, message, status: status ?? null },
    {
      key: ciFailureKey(repository),
      repository,
      cause: { _tag: "Refusal", errorTag, status: Option.fromUndefinedOr(status) },
    },
  );
};

const make = Effect.gen(function* () {
  const ci = yield* CiMonitor;
  const instances = yield* CurrentInstance;
  const backoff = yield* GitHubBackoff;
  const status = yield* SourceStatus;
  const sourceFailures = yield* SourceFailures;
  const tokens = yield* GitHubTokenRecord;
  // Without a GitHub App, as with a personal identity, there is no access check to request.
  const access = yield* Effect.serviceOption(GitHubAccess);
  const refused = Option.match(access, { onNone: () => Effect.void, onSome: ({ hint }) => hint });
  const state = yield* Ref.make<ReconcileState>({ streaks: new Map(), reported: new Map() });
  const ownership = yield* Semaphore.make(1);

  /**
   * Advances the streaks of the repositories in `scope`, all of them for `None`, with `outcomes`,
   * and returns the failures to report for every repository.
   */
  const settle = Effect.fn("CiReconciler.settle")(function* (
    scope: Option.Option<RepositoryName>,
    outcomes: ReadonlyArray<RepositoryOutcome<RepositoryPollFailure>>,
  ) {
    const inScope = (key: string) =>
      Option.match(scope, {
        onNone: () => true,
        onSome: (repository) => canonicalRepositoryName(repository) === key,
      });
    // A rate limit only delays the next reconcile; it isn't a failure of the repository.
    const observed = outcomes.map((outcome) => ({
      ...outcome,
      failures: outcome.failures.filter(({ errorTag }) => errorTag !== RATE_LIMITED),
    }));
    const previous = yield* Ref.get(state);
    const advanced = advance(
      new Map([...previous.streaks].filter(([key]) => inScope(key))),
      observed.map(({ repository }) => repository),
      observed,
    );
    for (const decision of advanced.decisions) {
      const { level, ...fields } = decisionLogFields(decision);
      yield* Effect.logWithLevel(level)("CI reconcile failure streak updated", fields);
    }
    const reported = new Map([...previous.reported].filter(([key]) => !inScope(key)));
    for (const failure of advanced.failures) {
      const key = canonicalRepositoryName(failure.repository);
      reported.set(key, [...(reported.get(key) ?? []), failure]);
    }
    const next: ReconcileState = {
      streaks: new Map([
        ...[...previous.streaks].filter(([key]) => !inScope(key)),
        ...advanced.streaks,
      ]),
      reported,
    };
    yield* Ref.set(state, next);
    return next.reported;
  });

  /** Reports `reported` as the core's CI failures, one per repository. */
  const report = Effect.fn("CiReconciler.report")(function* (
    reported: ReadonlyMap<string, ReadonlyArray<RepositoryPollFailure>>,
  ) {
    const failures: Array<SourceFailure> = [];
    for (const list of reported.values()) {
      const [first, ...rest] = list;
      if (first === undefined) continue;
      const failure = yield* ciSourceFailure([first, ...rest]);
      failures.push(failure);
    }
    yield* sourceFailures.replace(CORE_SOURCE, failures);
  });

  /** Updates the record of the token from the requests that the reconcile sent. */
  const recordToken = Effect.fn("CiReconciler.recordToken")(function* (
    outcomes: ReadonlyArray<RepositoryOutcome<RepositoryPollFailure>>,
  ) {
    if (outcomes.length === 0) return;
    const unavailable = Arr.findLast(
      outcomes.flatMap(({ failures }) => failures),
      ({ errorTag }) => errorTag === TOKEN_UNAVAILABLE,
    );
    yield* Option.match(unavailable, {
      onNone: () => tokens.available,
      onSome: ({ message }) => tokens.unavailable(message),
    });
  });

  const reconcile = Effect.fn("CiReconciler.reconcile")(function* (
    repository: Option.Option<RepositoryName>,
  ) {
    yield* Effect.annotateCurrentSpan({ repository: Option.getOrUndefined(repository) });
    yield* backoff.awaitBackoff;
    const instance = yield* instances.get;
    const result = yield* Effect.result(ci.reconcile(instance, repository));
    if (Result.isFailure(result)) {
      yield* Effect.logError("The CI reconcile could not read the CI waits; the next one retries", {
        repository: Option.getOrUndefined(repository),
        errorTag: result.failure._tag,
        message: result.failure.message,
      });
      return;
    }
    const { outcomes, nextPollAt } = result.success;
    yield* backoff.defer(nextPollAt);
    const refusal = outcomes.flatMap(({ failures }) => failures).find(isAccessRefusal);
    if (refusal !== undefined) {
      yield* Effect.logDebug(
        "GitHub refused a request of the CI reconcile; requesting an access check",
        {
          repository: refusal.repository,
          errorTag: refusal.errorTag,
          status: refusal.status,
        },
      );
      yield* refused;
    }
    yield* recordToken(outcomes);
    const reported = yield* settle(repository, outcomes);
    yield* report(reported);
    yield* Effect.logDebug("CI reconcile complete", {
      repository: Option.getOrUndefined(repository),
      repositories: outcomes.length,
      rateLimitedUntil: Option.getOrUndefined(Option.map(nextPollAt, DateTime.formatIso)),
    });
  }, ownership.withPermits(1));

  /**
   * Waits until `due`, in epoch milliseconds, and reconciles each repository that a hint names
   * meanwhile at once.
   */
  const waitUntil = (hints: PubSub.Subscription<RepositoryName>, due: number) =>
    Effect.gen(function* () {
      while (true) {
        const remaining = due - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) return;
        const hinted = yield* Effect.raceFirst(
          Effect.sleep(Duration.millis(remaining)).pipe(Effect.as(Option.none())),
          PubSub.takeAll(hints).pipe(Effect.asSome),
        );
        if (Option.isNone(hinted)) return;
        const repositories = new Map(
          hinted.value.map((repository) => [canonicalRepositoryName(repository), repository]),
        );
        for (const repository of repositories.values()) {
          yield* reconcile(Option.some(repository));
        }
      }
    });

  // `run` never returns, so wrapping it in Effect.fn would open a span that never closes;
  // `reconcile` opens the span of each reconcile.
  const run: Effect.Effect<never> = Effect.scoped(
    Effect.flatMap(status.hints, (hints) =>
      Effect.forever(
        Effect.gen(function* () {
          const startedAt = yield* Clock.currentTimeMillis;
          yield* reconcile(Option.none());
          const { config } = yield* instances.get;
          yield* waitUntil(hints, startedAt + config.settings.pollInterval * 1_000);
        }),
      ),
    ),
  );

  return { reconcile, run };
});

/**
 * The core's CI reconcile, which settles the persisted CI waits in its own fiber, independent of
 * any plugin: every `settings.poll_interval` seconds for every repository, and at once for a
 * repository that a source's signal or a refresh names. It waits for the instance's GitHub
 * backoff before each reconcile, and reports a repository whose CI waits it couldn't read as a
 * failure of `usine` with the key `ci:<repository>`, after the streak rule.
 */
export class CiReconciler extends Context.Service<
  CiReconciler,
  {
    /** Reconciles the CI waits of `repository`, or of every repository, and reports failures. */
    readonly reconcile: (repository: Option.Option<RepositoryName>) => Effect.Effect<void>;
    /** Reconciles at the poll interval and for each hinted repository, until interrupted. */
    readonly run: Effect.Effect<never>;
  }
>()("@usine/orchestrator/ci/reconciler/CiReconciler") {
  static readonly layer = Layer.effect(CiReconciler, make);
}
