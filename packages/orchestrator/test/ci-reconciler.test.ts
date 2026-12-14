import { FactorySource } from "../src/factory/source.ts";
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { PluginName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Exit, Fiber, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { RepositoryPollFailure } from "@usine/api/needs";
import type { RepositoryOutcome } from "@usine/github/failure-streaks";
import { CiMonitor } from "../src/ci/ci.ts";
import { GitHubAccess } from "../src/github-access/github-access.ts";
import { CiReconciler } from "../src/ci/reconciler.ts";
import { GitHubBackoff } from "../src/github-client/backoff.ts";
import { GitHubTokenRecord } from "../src/github-client/token.ts";
import { SourceFailures } from "../src/plugins/source/failures.ts";
import { SourceStatus } from "../src/plugins/source/status.ts";
import { PluginSupervisor } from "../src/plugins/supervisor.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const github = PluginName.make("github");

/** What the CI reconcile answers next, by default no wait and no backoff. */
interface Answer {
  readonly nextPollAt: Option.Option<DateTime.Utc>;
  /** Whether the reconcile dies instead. */
  readonly dies?: boolean;
  /** The outcomes of the repositories, by default none. */
  readonly outcomes?: ReadonlyArray<RepositoryOutcome<RepositoryPollFailure>>;
}

/**
 * A CI reconciler over a CI monitor that records each reconcile's repository and the time it ran,
 * in epoch milliseconds, and answers with `answer`. No plugin, supervisor or source runs.
 */
const reconcilerLayer = Effect.gen(function* () {
  const calls = yield* Ref.make<ReadonlyArray<readonly [Option.Option<RepositoryName>, number]>>(
    [],
  );
  const answer = yield* Ref.make<Answer>({ nextPollAt: Option.none() });
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [{ name: repository }],
    settings: { ci_poll_interval: 60 },
  });
  const monitor = Layer.succeed(CiMonitor)({
    reconcile: (_instance, scope) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* Ref.update(calls, (recorded) => [
          ...recorded,
          [scope, DateTime.toEpochMillis(now)] as const,
        ]);
        const {
          nextPollAt,
          dies,
          outcomes = [],
        } = yield* Ref.getAndSet(answer, { nextPollAt: Option.none() });
        if (dies === true) return yield* Effect.die(new Error("A CI wait has no ended attempt"));
        return { outcomes, failures: [], nextPollAt };
      }),
    workflowItems: () => Effect.die("unused workflow lookup"),
    rerunWorkflow: () => Effect.die("unused workflow rerun"),
    applyLabelsAfterGreen: () => Effect.die("unused CI labels"),
  });
  const hints = yield* Ref.make(0);
  const access = Layer.mock(GitHubAccess)({ hint: Ref.update(hints, (count) => count + 1) });
  const layer = CiReconciler.layer.pipe(
    Layer.provide(access),
    Layer.provideMerge(
      Layer.mergeAll(
        monitor,
        fixedConfigLayer(config),
        GitHubBackoff.layer,
        GitHubTokenRecord.layer,
        SourceFailures.layer,
        SourceStatus.layer,
      ),
    ),
  );
  return { calls, answer, hints, layer };
});

describe("CiReconciler", () => {
  it.effect(
    "reconciles every poll interval and at once for a signalled or refreshed repository",
    () =>
      Effect.gen(function* () {
        const { calls, layer } = yield* reconcilerLayer;
        yield* Effect.gen(function* () {
          const ci = yield* CiReconciler;
          const status = yield* SourceStatus;
          const fiber = yield* Effect.forkChild(ci.run);
          yield* TestClock.adjust("1 millis");
          const first = yield* Ref.get(calls);
          assert.deepStrictEqual(first, [[Option.none(), 0]]);

          yield* status.signal(github, repository);
          yield* TestClock.adjust("1 millis");
          yield* status.refreshed(github, repository);
          yield* TestClock.adjust("1 millis");
          yield* TestClock.adjust("60 seconds");
          const recorded = yield* Ref.get(calls);
          assert.deepStrictEqual(recorded, [
            [Option.none(), 0],
            [Option.some(repository), 1],
            [Option.some(repository), 2],
            [Option.none(), 60_000],
          ]);
          yield* Fiber.interrupt(fiber);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("shares the instance's GitHub backoff with the GitHub source, in both directions", () =>
    Effect.gen(function* () {
      const { calls, answer, layer } = yield* reconcilerLayer;
      yield* Effect.gen(function* () {
        const ci = yield* CiReconciler;
        const backoff = yield* GitHubBackoff;

        // A rate limit that the CI reconcile meets delays the source's next request.
        yield* Ref.set(answer, { nextPollAt: Option.some(DateTime.makeUnsafe(30_000)) });
        yield* ci.reconcile(Option.none());
        const polled = yield* Ref.make(false);
        const poll = yield* Effect.forkChild(
          backoff.awaitBackoff.pipe(Effect.andThen(Ref.set(polled, true))),
        );
        yield* TestClock.adjust("29 seconds");
        const early = yield* Ref.get(polled);
        assert.isFalse(early);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(poll);
        const due = yield* Ref.get(polled);
        assert.isTrue(due);

        // A rate limit that the source meets delays the next CI reconcile.
        yield* backoff.defer(Option.some(DateTime.makeUnsafe(90_000)));
        const reconcile = yield* Effect.forkChild(ci.reconcile(Option.some(repository)));
        yield* TestClock.adjust("59 seconds");
        const waiting = yield* Ref.get(calls);
        assert.strictEqual(waiting.length, 1);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(reconcile);
        const reconciled = yield* Ref.get(calls);
        assert.deepStrictEqual(reconciled[1], [Option.some(repository), 90_000]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "keeps reconciling after a reconcile dies, and reports the defect until one completes",
    () =>
      Effect.gen(function* () {
        const { calls, answer, layer } = yield* reconcilerLayer;
        const stopped = Layer.succeed(PluginSupervisor)({
          run: Effect.never,
          preflight: () => Effect.succeedNone,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator;
          const failures = yield* SourceFailures;
          const status = yield* SourceStatus;
          const died = [[PluginName.make("usine"), "ci", "usine.ci_reconcile_died"]];
          const reportedFailures = failures.current.pipe(
            Effect.map((current) =>
              current.map(({ plugin, failure }) => [plugin, failure.key, failure.code]),
            ),
          );
          yield* Ref.set(answer, { nextPollAt: Option.none(), dies: true });
          const fiber = yield* Effect.forkChild(orchestrator.run);
          yield* TestClock.adjust("1 millis");
          const reported = yield* reportedFailures;
          assert.deepStrictEqual(reported, died);

          // A hinted reconcile of one repository completes, but leaves the failure reported.
          yield* status.signal(github, repository);
          yield* TestClock.adjust("1 millis");
          const afterHint = yield* reportedFailures;
          assert.deepStrictEqual(afterHint, died);

          yield* TestClock.adjust("60 seconds");
          const cleared = yield* failures.current;
          assert.deepStrictEqual(cleared, []);

          yield* TestClock.adjust("540 seconds");
          const recorded = yield* Ref.get(calls);
          assert.deepStrictEqual(recorded, [
            [Option.none(), 0],
            [Option.some(repository), 1],
            ...Array.from(
              { length: 10 },
              (_, index) => [Option.none(), (index + 1) * 60_000] as const,
            ),
          ]);
          yield* Fiber.interrupt(fiber);
        }).pipe(
          Effect.provide(
            Orchestrator.layer.pipe(
              Layer.provide(Layer.succeed(FactorySource)({ run: Effect.never })),
              Layer.provideMerge(Layer.merge(layer, stopped)),
            ),
          ),
        );
      }),
  );

  it.effect("dies when the plugin supervisor dies, instead of running the CI reconcile alone", () =>
    Effect.gen(function* () {
      const { layer } = yield* reconcilerLayer;
      const died = Layer.succeed(PluginSupervisor)({
        run: Effect.die(new Error("The supervisor died")),
        preflight: () => Effect.succeedNone,
      });
      const exit = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator;
        return yield* Effect.exit(orchestrator.run);
      }).pipe(
        Effect.provide(
          Orchestrator.layer.pipe(
            Layer.provide(Layer.succeed(FactorySource)({ run: Effect.never })),
            Layer.provide(Layer.merge(layer, died)),
          ),
        ),
      );
      assert.isTrue(Exit.hasDies(exit));
    }),
  );

  it.effect("advances the failure streaks only on a reconcile of every repository", () =>
    Effect.gen(function* () {
      const { answer, layer } = yield* reconcilerLayer;
      yield* Effect.gen(function* () {
        const ci = yield* CiReconciler;
        const failures = yield* SourceFailures;
        const failure = RepositoryPollFailure.make({
          repository,
          errorTag: "GitHubApiError",
          message: "GitHub returned HTTP status 502",
          status: 502,
        });
        const reconcileFailing = (scope: Option.Option<RepositoryName>) =>
          Ref.set(answer, {
            nextPollAt: Option.none(),
            outcomes: [{ _tag: "Failed", repository, failure, failures: [failure] }],
          }).pipe(Effect.andThen(ci.reconcile(scope)));
        const reportedKeys = failures.current.pipe(
          Effect.map((current) => current.map(({ failure: { key } }) => key)),
        );

        // Three webhook deliveries within seconds while GitHub answers 5xx.
        for (let delivery = 0; delivery < 3; delivery++) {
          yield* reconcileFailing(Option.some(repository));
        }
        const afterHints = yield* reportedKeys;
        assert.deepStrictEqual(afterHints, []);

        yield* reconcileFailing(Option.none());
        yield* reconcileFailing(Option.none());
        const belowStreak = yield* reportedKeys;
        assert.deepStrictEqual(belowStreak, []);
        yield* reconcileFailing(Option.none());
        const reported = yield* reportedKeys;
        assert.deepStrictEqual(reported, [`ci:${repository}`]);

        // A hinted reconcile that succeeds leaves the report until a full one clears it.
        yield* ci.reconcile(Option.some(repository));
        const afterHintedSuccess = yield* reportedKeys;
        assert.deepStrictEqual(afterHintedSuccess, [`ci:${repository}`]);
        yield* ci.reconcile(Option.none());
        const cleared = yield* reportedKeys;
        assert.deepStrictEqual(cleared, []);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("asks for an access check when GitHub refuses a CI read with 401, 403 or 404", () =>
    Effect.gen(function* () {
      const { answer, hints, layer } = yield* reconcilerLayer;
      yield* Effect.gen(function* () {
        const ci = yield* CiReconciler;
        const failed = (errorTag: string, status?: number) => {
          const message = "GitHub refused the request";
          if (status === undefined)
            return RepositoryPollFailure.make({ repository, errorTag, message });
          return RepositoryPollFailure.make({ repository, errorTag, message, status });
        };

        for (const failure of [failed("GitHubApiError", 500), failed("GitHubApiError")]) {
          yield* Ref.set(answer, {
            nextPollAt: Option.none(),
            outcomes: [{ _tag: "Failed", repository, failure, failures: [failure] }],
          });
          yield* ci.reconcile(Option.none());
        }
        const unexplained = yield* Ref.get(hints);
        assert.strictEqual(unexplained, 0);

        const refusal = failed("GitHubApiError", 404);
        yield* Ref.set(answer, {
          nextPollAt: Option.none(),
          outcomes: [{ _tag: "Failed", repository, failure: refusal, failures: [refusal] }],
        });
        yield* ci.reconcile(Option.none());
        const refused = yield* Ref.get(hints);
        assert.strictEqual(refused, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("records whether the CI reads got the personal identity's token", () =>
    Effect.gen(function* () {
      const { answer, layer } = yield* reconcilerLayer;
      yield* Effect.gen(function* () {
        const ci = yield* CiReconciler;
        const tokens = yield* GitHubTokenRecord;
        const reconcileWith = (failures: ReadonlyArray<RepositoryPollFailure>) =>
          Effect.gen(function* () {
            const [failure] = failures;
            yield* Ref.set(answer, {
              nextPollAt: Option.none(),
              outcomes: [
                failure === undefined
                  ? { _tag: "Polled", repository, failures }
                  : { _tag: "Failed", repository, failure, failures },
              ],
            });
            yield* ci.reconcile(Option.none());
            return yield* tokens.current;
          });

        const unavailable = yield* reconcileWith([
          RepositoryPollFailure.make({
            repository,
            errorTag: "GitHubTokenUnavailableError",
            message: "The GitHub token expired",
          }),
        ]);
        assert.deepStrictEqual(
          Option.map(unavailable, ({ message }) => message),
          Option.some("The GitHub token expired"),
        );

        // A request that GitHub didn't answer says nothing about the token.
        const unanswered = yield* reconcileWith([
          RepositoryPollFailure.make({
            repository,
            errorTag: "GitHubApiError",
            message: "GitHub was unreachable",
          }),
        ]);
        assert.isTrue(Option.isSome(unanswered));

        const answered = yield* reconcileWith([
          RepositoryPollFailure.make({
            repository,
            errorTag: "GitHubApiError",
            message: "GitHub returned HTTP status 500",
            status: 500,
          }),
        ]);
        assert.isTrue(Option.isNone(answered));
      }).pipe(Effect.provide(layer));
    }),
  );
});
