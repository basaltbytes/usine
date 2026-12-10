import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { PluginName } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { DateTime, Effect, Fiber, Layer, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { CiMonitor } from "../src/ci/ci.ts";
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
    settings: { poll_interval: 60 },
  });
  const monitor = Layer.succeed(CiMonitor)({
    reconcile: (_instance, scope) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        yield* Ref.update(calls, (recorded) => [
          ...recorded,
          [scope, DateTime.toEpochMillis(now)] as const,
        ]);
        const { nextPollAt } = yield* Ref.getAndSet(answer, { nextPollAt: Option.none() });
        return { outcomes: [], failures: [], nextPollAt };
      }),
    applyLabelsAfterGreen: () => Effect.die("unused CI labels"),
  });
  const layer = CiReconciler.layer.pipe(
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
  return { calls, answer, layer };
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
    "reconciles CI waits while no plugin source runs, such as a stopped github plugin",
    () =>
      Effect.gen(function* () {
        const { calls, layer } = yield* reconcilerLayer;
        // A supervisor whose github plugin keeps failing: no source ever runs.
        const stopped = Layer.succeed(PluginSupervisor)({ run: Effect.never });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator;
          const fiber = yield* Effect.forkChild(orchestrator.run);
          yield* TestClock.adjust("120 seconds");
          const recorded = yield* Ref.get(calls);
          assert.deepStrictEqual(
            recorded.map(([, at]) => at),
            [0, 60_000, 120_000],
          );
          yield* Fiber.interrupt(fiber);
        }).pipe(
          Effect.provide(Orchestrator.layer.pipe(Layer.provide(Layer.merge(layer, stopped)))),
        );
      }),
  );
});
