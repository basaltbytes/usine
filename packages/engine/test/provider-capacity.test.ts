import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { InfraFailure } from "@usine/core/attempt/failure";
import type { InstanceDirectory } from "@usine/core/instance";
import { LoopName } from "@usine/core/loop";
import { StepCompletion } from "@usine/core/step/result";
import { ReleaseVersion } from "@usine/core/upgrade";
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Result,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { RetryRequest, RunEngine, Submission } from "../src/engine/engine.ts";
import { LoopControl } from "../src/loop-control/loop-control.ts";
import { StepExecutor } from "../src/step-executor.ts";
import {
  committedBeforeCrash,
  engineLayer,
  stepResult,
  submission,
  testAgent,
  withInstance,
} from "./support.ts";
import {
  awaitOpen,
  behindGateway,
  claimed,
  gateway,
  immediately,
  minutes,
  openRuns,
  refusal,
  scriptedProvider,
  settle,
  yieldUntil,
} from "./scripted-provider.ts";

const codexAgent = Agent.make({
  ...testAgent,
  name: AgentName.make("codex-developer"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-test"),
    options: { effort: Effort.make("high") },
  }),
});

const storedSuccess = Result.succeed(
  StepCompletion.fromResult(stepResult("finished before the restart")),
);

/**
 * Stops an engine in which the provider refused the Run `refused`, and `later` has an open Attempt
 * that started a minute after that refusal. The Runs of `others` also have an open Attempt. The
 * returned provider accepts every Attempt from then on.
 */
const stoppedAfterRefusal = Effect.fn("test.stoppedAfterRefusal")(function* (
  directory: InstanceDirectory,
  laterSubmission: Submission,
  others: ReadonlyArray<Submission> = [],
) {
  const running = yield* Deferred.make<void>();
  const provider = yield* scriptedProvider(minutes(1), {
    answers: false,
    holds: [running],
  });
  const scope = yield* Scope.make();
  const services = yield* Scope.provide(
    Layer.build(engineLayer(directory, provider.executor)),
    scope,
  );
  const engine = Context.get(services, RunEngine);
  const refused = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
  yield* settle(engine, [refused]);
  const later = yield* claimed(engine, laterSubmission);
  yield* settle(engine, [later]);
  yield* TestClock.adjust(Duration.minutes(1));
  const otherRuns = yield* Effect.forEach(others, (other) => claimed(engine, other));
  yield* engine.retry(
    later,
    RetryRequest.make({ requestedBy: Option.none(), amendment: Option.none() }),
  );
  const expected = [later, ...otherRuns];
  const open = yield* awaitOpen(engine, expected, expected.length);
  assert.deepStrictEqual(open, expected);
  yield* Scope.close(scope, Exit.void);
  // An open Attempt may not have reached the provider yet, so no hold can depend on how many did.
  yield* Deferred.succeed(running, undefined);
  return { provider, refused, later, others: otherRuns } as const;
});

describe("provider capacity without a reset time", () => {
  it.effect(
    "keeps the Runs through a two-hour limit and tests the group once per backoff step",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const provider = yield* scriptedProvider(minutes(120));
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const first = yield* Effect.forEach([1, 2, 3], (number) =>
              claimed(engine, submission({ number, item: `item-${number}` })),
            );
            yield* settle(engine, first);
            const initial = (yield* Ref.get(provider.starts)).filter(
              ({ harness }) => harness === "claude",
            );
            assert.isAtMost(initial.length, 3);

            // While Claude refuses, a Codex Run on the same Worker runs, and a new Claude Run
            // waits without an Attempt.
            const codex = yield* claimed(
              engine,
              Submission.make({ ...submission({ number: 4, item: "item-4" }), agent: codexAgent }),
            );
            const [other] = yield* settle(engine, [codex], (state) => state === "Succeeded");
            assert.strictEqual(other?.run.state._tag, "Succeeded");
            const late = yield* claimed(engine, submission({ number: 5, item: "item-5" }));
            const claude = [...first, late];
            yield* settle(engine, claude);
            const beforeLate = (yield* Ref.get(provider.starts)).filter(
              ({ harness }) => harness === "claude",
            );
            assert.strictEqual(beforeLate.length, initial.length);
            const waits = yield* engine.capacityWaits;
            assert.include(waits[0]?.runIds ?? [], late);
            assert.strictEqual(waits.length, 1);
            assert.strictEqual(waits[0]?.message, refusal);
            assert.strictEqual(
              DateTime.toEpochMillis(waits[0]?.nextTryAt ?? DateTime.makeUnsafe(0)),
              minutes(5),
            );
            const waitingLeases = yield* Ref.get(provider.leased);
            assert.strictEqual(waitingLeases, 0);

            // Stops a minute before and at each expected test of the group, then past the limit.
            let elapsed = 0;
            for (const checkpoint of [4, 5, 19, 20, 49, 50, 109, 110, 169, 170, 240]) {
              yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
              elapsed = checkpoint;
              yield* settle(engine, claude);
            }

            const finished = yield* Effect.forEach(claude, (runId) => engine.inspect(runId));
            for (const snapshot of finished) {
              assert.strictEqual(snapshot.run.state._tag, "Succeeded");
              assert.isTrue(
                snapshot.attempts.every(
                  (attempt) =>
                    Option.isNone(attempt.outcome) ||
                    attempt.outcome.value._tag !== "Failed" ||
                    attempt.outcome.value.failure._tag === "ProviderCapacityFailure",
                ),
              );
            }
            const later = (yield* Ref.get(provider.starts))
              .filter(({ harness, at }) => harness === "claude" && at > 0)
              .map(({ at }) => at);
            // One Attempt tests the group at 5, 20, 50, and 110 minutes; the one at 170 minutes,
            // within one 60-minute step of the limit's end, succeeds and releases the others.
            assert.deepStrictEqual(later, [
              minutes(5),
              minutes(20),
              minutes(50),
              minutes(110),
              minutes(170),
              minutes(170),
              minutes(170),
              minutes(170),
            ]);
            const released = yield* engine.capacityWaits;
            assert.deepStrictEqual(released, []);
            const leases = yield* Ref.get(provider.leased);
            assert.strictEqual(leases, 0);
          }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
        }),
      ),
    { timeout: 120_000 },
  );

  it.effect(
    "backs off in the group of each refusal when a Run's Attempts alternate between Workers",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const provider = yield* scriptedProvider(minutes(120), immediately, Option.none(), [
            "local",
            "remote",
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const runId = yield* claimed(engine, submission({ number: 1 }));
            yield* settle(engine, [runId]);
            let elapsed = 0;
            for (const checkpoint of [4, 5, 9, 10, 24, 25, 39, 40, 69, 70, 99, 100, 159, 160]) {
              yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
              elapsed = checkpoint;
              yield* settle(engine, [runId]);
            }
            // Each Worker's group backs off after its own refusals: 5, 15, 30, then 60 minutes.
            const starts = yield* Ref.get(provider.starts);
            assert.deepStrictEqual(
              starts.map(({ worker, at }) => [worker, at / minutes(1)]),
              [
                ["local", 0],
                ["remote", 5],
                ["local", 10],
                ["remote", 25],
                ["local", 40],
                ["remote", 70],
                ["local", 100],
                ["remote", 160],
              ],
            );
            const [done] = yield* settle(engine, [runId], (state) => state === "Succeeded");
            assert.strictEqual(done?.run.state._tag, "Succeeded");
          }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
        }),
      ),
    { timeout: 120_000 },
  );

  it.effect(
    "shares one group between the Workers behind a Gateway that holds the provider's credential",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const hold = yield* Deferred.make<void>();
          // The Run of item-1 gets every slot on `local`, and the Run of item-2 on `remote`.
          const provider = yield* scriptedProvider(
            minutes(30),
            { answers: true, holds: [hold] },
            Option.none(),
            ["local", "remote"],
            (item) => (item === "item-1" ? "local" : "remote"),
          );
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const first = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
            yield* settle(engine, [first]);
            // The refusal on `local` makes the Run on `remote` wait without an Attempt.
            const second = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
            const runs = [first, second];
            yield* settle(engine, runs);
            const waiting = yield* engine.inspect(second);
            assert.lengthOf(waiting.attempts, 0);
            const [wait, ...others] = yield* engine.capacityWaits;
            assert.deepStrictEqual(others, []);
            assert.deepStrictEqual(wait?.group.holder, gateway);
            assert.sameMembers([...(wait?.runIds ?? [])], runs);

            let elapsed = 0;
            for (const checkpoint of [4, 5, 19, 20, 49]) {
              yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
              elapsed = checkpoint;
              yield* settle(engine, runs);
            }
            // One Attempt tests the group at each step, on either Worker. The provider answers
            // the one at 50 minutes, which releases the Run on the other Worker while it runs.
            yield* TestClock.adjust(Duration.minutes(1));
            yield* awaitOpen(engine, runs, runs.length);
            const starts = yield* Ref.get(provider.starts);
            assert.deepStrictEqual(
              starts.map(({ at }) => at / minutes(1)),
              [0, 5, 20, 50, 50],
            );
            assert.sameMembers(
              starts.filter(({ at }) => at === minutes(50)).map(({ worker }) => worker),
              ["local", "remote"],
            );
            const released = yield* engine.capacityWaits;
            assert.deepStrictEqual(released, []);
            yield* Deferred.succeed(hold, undefined);
            const done = yield* settle(engine, runs, (state) => state === "Succeeded");
            assert.lengthOf(done, 2);
          }).pipe(
            Effect.provide(
              engineLayer(directory, provider.executor).pipe(Layer.provide(behindGateway)),
            ),
          );
        }),
      ),
    { timeout: 120_000 },
  );

  it.effect(
    "keeps a Run waiting for the group of its claim when its slot is on another Worker than its newest refusal",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          // The Run of item-1 reserves its second slot on `remote` and every other slot on
          // `local`, like every slot of the Run of item-2.
          const provider = yield* scriptedProvider(
            minutes(600),
            immediately,
            Option.none(),
            ["local", "remote"],
            (item, count) => (item === "item-1" && count === 1 ? "remote" : "local"),
          );
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const first = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
            yield* settle(engine, [first]);
            const second = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
            const runs = [first, second];
            yield* settle(engine, runs);
            let elapsed = 0;
            for (const checkpoint of [5, 10, 15, 20, 30, 50]) {
              yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
              elapsed = checkpoint;
              yield* settle(engine, runs);
            }
            const starts = yield* Ref.get(provider.starts);
            assert.sameDeepMembers(
              starts.map(({ worker, at }) => [worker, at / minutes(1)]),
              [
                ["local", 0],
                ["local", 5],
                ["remote", 5],
                ["local", 20],
                ["local", 50],
              ],
            );
            // The Run whose turn came for `remote` got a slot on `local` and waits for that group
            // without reserving a slot again until its next try. Each Attempt reserves a slot, and
            // so does each claim that makes a Run wait: the first one of item-2, the one of item-1
            // on `local` at 10 minutes, and the later one of the two at 5, 20, and 50 minutes.
            const counts = yield* Ref.get(provider.reserved);
            const reserved = [...counts.values()].reduce((total, count) => total + count, 0);
            assert.isAtMost(reserved, starts.length + 5);
            const leases = yield* Ref.get(provider.leased);
            assert.strictEqual(leases, 0);
          }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
        }),
      ),
    { timeout: 120_000 },
  );

  it.effect("rebuilds the group's backoff from a waiting Run's refusals after a restart", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const provider = yield* scriptedProvider(minutes(600));
        const scope = yield* Scope.make();
        const services = yield* Scope.provide(
          Layer.build(engineLayer(directory, provider.executor)),
          scope,
        );
        const before = Context.get(services, RunEngine);
        const runId = yield* claimed(before, submission({ number: 1 }));
        yield* settle(before, [runId]);
        let elapsed = 0;
        for (const checkpoint of [5, 20, 50]) {
          yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
          elapsed = checkpoint;
          yield* settle(before, [runId]);
        }
        const refused = yield* Ref.get(provider.starts);
        assert.lengthOf(refused, 4);
        yield* Scope.close(scope, Exit.void);

        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          yield* settle(engine, [runId]);
          // Four refusals, each from an Attempt that started after the previous one ended.
          const [wait] = yield* engine.capacityWaits;
          assert.strictEqual(wait?.refusals, 4);
          assert.strictEqual(
            DateTime.toEpochMillis(wait?.nextTryAt ?? DateTime.makeUnsafe(0)),
            minutes(110),
          );
          yield* TestClock.adjust(Duration.minutes(59));
          yield* settle(engine, [runId]);
          const waited = yield* Ref.get(provider.starts);
          assert.lengthOf(waited, 4);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* settle(engine, [runId]);
          const tested = yield* Ref.get(provider.starts);
          assert.lengthOf(tested, 5);
        }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
      }),
    ),
  );

  it.effect(
    "rebuilds a Gateway group's backoff from a waiting Run's refusals on every Worker behind it after a restart",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          // The Run's Attempts alternate between `local` and `remote`.
          const provider = yield* scriptedProvider(minutes(600), immediately, Option.none(), [
            "local",
            "remote",
          ]);
          const engine = engineLayer(directory, provider.executor).pipe(
            Layer.provide(behindGateway),
          );
          const scope = yield* Scope.make();
          const services = yield* Scope.provide(Layer.build(engine), scope);
          const before = Context.get(services, RunEngine);
          const runId = yield* claimed(before, submission({ number: 1 }));
          yield* settle(before, [runId]);
          let elapsed = 0;
          for (const checkpoint of [5, 20, 50]) {
            yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
            elapsed = checkpoint;
            yield* settle(before, [runId]);
          }
          const refused = yield* Ref.get(provider.starts);
          assert.deepStrictEqual(
            refused.map(({ worker, at }) => [worker, at / minutes(1)]),
            [
              ["local", 0],
              ["remote", 5],
              ["local", 20],
              ["remote", 50],
            ],
          );
          yield* Scope.close(scope, Exit.void);

          yield* Effect.gen(function* () {
            const restarted = yield* RunEngine;
            yield* settle(restarted, [runId]);
            // The Gateway's group counts the refusals on both Workers, so it waits 60 minutes.
            const [wait] = yield* restarted.capacityWaits;
            assert.deepStrictEqual(wait?.group.holder, gateway);
            assert.strictEqual(wait?.refusals, 4);
            assert.strictEqual(
              DateTime.toEpochMillis(wait?.nextTryAt ?? DateTime.makeUnsafe(0)),
              minutes(110),
            );
          }).pipe(Effect.provide(engine));
        }),
      ),
  );

  it.effect(
    "releases the waiting Runs at the first answer of the Attempt that tests the group",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const hold = yield* Deferred.make<void>();
          const provider = yield* scriptedProvider(minutes(10), { answers: true, holds: [hold] });
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const runs = yield* Effect.forEach([1, 2], (number) =>
              claimed(engine, submission({ number, item: `item-${number}` })),
            );
            yield* settle(engine, runs);
            yield* TestClock.adjust(Duration.minutes(5));
            yield* settle(engine, runs);
            yield* TestClock.adjust(Duration.minutes(15));
            yield* awaitOpen(engine, runs, runs.length);
            const accepted = (yield* Ref.get(provider.starts))
              .filter(({ at }) => at === minutes(20))
              .map(({ runId }) => runId)
              .sort();
            assert.deepStrictEqual(accepted, [...runs].sort());
            const released = yield* engine.capacityWaits;
            assert.deepStrictEqual(released, []);
            yield* Deferred.succeed(hold, undefined);
            const done = yield* settle(engine, runs, (state) => state === "Succeeded");
            assert.lengthOf(done, 2);
          }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
        }),
      ),
  );

  it.effect(
    "releases the waiting Runs when the Attempt that tests the group succeeds without an answer",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const probe = yield* Deferred.make<void>();
          const rest = yield* Deferred.make<void>();
          // A worker image that predates `ProviderAnswered` reports no answer.
          const provider = yield* scriptedProvider(minutes(10), {
            answers: false,
            holds: [probe, rest],
          });
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const runs = yield* Effect.forEach([1, 2, 3], (number) =>
              claimed(engine, submission({ number, item: `item-${number}` })),
            );
            yield* settle(engine, runs);
            yield* TestClock.adjust(Duration.minutes(5));
            yield* settle(engine, runs);
            yield* TestClock.adjust(Duration.minutes(15));
            const testing = yield* awaitOpen(engine, runs, 1);
            const waiting = runs.filter((runId) => !testing.includes(runId));
            yield* settle(engine, waiting);
            const alone = yield* openRuns(engine, runs);
            assert.deepStrictEqual(alone, testing);
            yield* Deferred.succeed(probe, undefined);
            // Both other Runs start together; one at a time would mean each tests the group.
            const others = yield* awaitOpen(engine, waiting, 2);
            assert.sameMembers([...others], waiting);
            yield* Deferred.succeed(rest, undefined);
            const done = yield* settle(engine, runs, (state) => state === "Succeeded");
            assert.lengthOf(done, 3);
          }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
        }),
      ),
  );

  // Catches a stored result that doesn't settle its group: the waiting Run then sleeps through the
  // backoff although the provider answers again.
  it.effect(
    "releases the waiting Run when a restart records a later Attempt's stored success",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const { provider, refused, later } = yield* stoppedAfterRefusal(
            directory,
            submission({ number: 2, item: "item-2" }),
          );

          const stored = yield* Deferred.make<void>();
          const executor = Layer.effect(
            StepExecutor,
            Effect.map(StepExecutor, (scripted) =>
              StepExecutor.of({
                ...scripted,
                outcome: () => Deferred.await(stored).pipe(Effect.as(Option.some(storedSuccess))),
              }),
            ),
          ).pipe(Layer.provide(provider.executor));
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            yield* settle(engine, [refused]);
            const [wait] = yield* engine.capacityWaits;
            assert.deepStrictEqual(wait?.runIds, [refused]);

            // The clock doesn't move, so only the stored success can end the wait.
            yield* Deferred.succeed(stored, undefined);
            const [released, recorded] = yield* settle(
              engine,
              [refused, later],
              (state) => state === "Succeeded",
            );
            assert.lengthOf(released?.attempts ?? [], 2);
            assert.lengthOf(recorded?.attempts ?? [], 1);
            const waits = yield* engine.capacityWaits;
            assert.deepStrictEqual(waits, []);
          }).pipe(Effect.provide(engineLayer(directory, executor)));
        }),
      ),
  );

  // Catches a stored result that settles its group before the check for a pending stop: the waiting
  // Run then starts although nothing is recorded yet.
  it.effect("keeps the group waiting while a pending stop holds a later stored success", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const shared = { itemMode: Option.some("shared" as const) };
        const { provider, refused, later, others } = yield* stoppedAfterRefusal(
          directory,
          Submission.make({ ...submission({ number: 2, item: "item-2" }), ...shared }),
          // Codex is another capacity group.
          [
            Submission.make({
              ...submission({ number: 3, item: "item-2" }),
              ...shared,
              loop: LoopName.make("fix"),
              agent: codexAgent,
            }),
          ],
        );
        const [fix] = others;
        assert(fix !== undefined);
        const fixing = yield* committedBeforeCrash(directory, (store) => store.snapshot(fix));
        const reattached = yield* Deferred.make<void>();
        const stoppable = yield* Ref.make(false);
        const stored = yield* Deferred.make<void>();
        const reads = yield* Ref.make(0);
        const executor = Layer.effect(
          StepExecutor,
          Effect.map(StepExecutor, (scripted) =>
            StepExecutor.of({
              ...scripted,
              isLive: (attemptId) =>
                Effect.succeed(fixing.attempts.some(({ id }) => id === attemptId)),
              outcome: () =>
                Ref.update(reads, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.await(stored)),
                  Effect.as(Option.some(storedSuccess)),
                ),
              // Only the stop of `fix` is pending. A pending stop of `refused` would keep it from
              // starting after its group is released, until another reconcile.
              interrupt: (attemptId) =>
                Ref.get(stoppable).pipe(
                  Effect.flatMap((stops) =>
                    stops || !fixing.attempts.some(({ id }) => id === attemptId)
                      ? Effect.void
                      : InfraFailure.make({ message: "Could not stop", cause: "offline" }),
                  ),
                ),
              execute: (execution, io) =>
                execution.run.id === fix
                  ? Deferred.succeed(reattached, undefined).pipe(Effect.andThen(Effect.never))
                  : scripted.execute(execution, io),
            }),
          ),
        ).pipe(Layer.provide(provider.executor));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          yield* Deferred.await(reattached);
          yield* engine.deferForUpgrade(ReleaseVersion.make("1.2.3"));
          yield* Deferred.succeed(stored, undefined);
          // The Run reads the store before it waits for admission, so each try reads it too: the
          // number of tries then doesn't depend on how fast the store answers.
          const drain = yield* yieldUntil(
            engine.inspect(later).pipe(Effect.andThen(engine.upgradeDrain)),
            (pending) => Option.exists(pending, ({ runIds }) => runIds.includes(later)),
          );
          assert(Option.exists(drain, ({ runIds }) => runIds.includes(later)));
          const readsBefore = yield* Ref.get(reads);
          const unconfirmed = yield* engine.cancel(fix).pipe(Effect.flip);
          assert.strictEqual(unconfirmed._tag, "AttemptCancellationError");
          yield* engine.cancelUpgrade;

          // The Run reads its result again only after its admission ended without recording it.
          const readCount = yield* yieldUntil(
            engine.reconcile.pipe(Effect.andThen(Ref.get(reads))),
            (count) => count > readsBefore,
          );
          assert.isAbove(readCount, readsBefore);
          const [wait] = yield* engine.capacityWaits;
          assert.deepStrictEqual(wait?.runIds, [refused]);
          const held = yield* openRuns(engine, [later]);
          assert.deepStrictEqual(held, [later]);

          // The clock doesn't move, so only the stored success can end the wait.
          yield* Ref.set(stoppable, true);
          // A reconcile skips a Run whose fiber hasn't ended yet, so one call may not be enough.
          yield* yieldUntil(
            engine.reconcile.pipe(Effect.andThen(engine.inspect(later))),
            ({ run }) => run.state._tag === "Succeeded",
          );
          const [released, recorded] = yield* settle(
            engine,
            [refused, later],
            (state) => state === "Succeeded",
          );
          assert.lengthOf(released?.attempts ?? [], 2);
          assert.lengthOf(recorded?.attempts ?? [], 1);
          const waits = yield* engine.capacityWaits;
          assert.deepStrictEqual(waits, []);
        }).pipe(Effect.provide(engineLayer(directory, executor)));
      }),
    ),
  );

  it.effect("waits until a reported reset time", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const provider = yield* scriptedProvider(
          minutes(180),
          immediately,
          Option.some(minutes(180)),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* claimed(engine, submission({ number: 1 }));
          yield* settle(engine, [runId]);
          yield* TestClock.adjust(Duration.minutes(179));
          yield* settle(engine, [runId]);
          assert.strictEqual((yield* Ref.get(provider.starts)).length, 1);
          yield* TestClock.adjust(Duration.minutes(1));
          const [done] = yield* settle(engine, [runId], (state) => state === "Succeeded");
          assert.strictEqual(done?.attempts.length, 2);
          assert.strictEqual(
            Option.getOrNull(done?.attempts[1]?.start ?? Option.none())?._tag,
            "ProviderRetry",
          );
        }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
      }),
    ),
  );

  it.effect("lets the operator cancel a waiting Run or retry it now", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const provider = yield* scriptedProvider(minutes(600));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const retried = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
          const canceled = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          yield* settle(engine, [retried, canceled]);
          // A Run submitted while its group is at capacity waits without an Attempt.
          const unstarted = yield* claimed(engine, submission({ number: 3, item: "item-3" }));
          const [pending] = yield* settle(engine, [unstarted]);
          assert.strictEqual(pending?.run.state._tag, "Pending");
          assert.lengthOf(pending?.attempts ?? [], 0);
          const before = (yield* Ref.get(provider.starts)).length;

          yield* TestClock.adjust(Duration.minutes(1));
          for (const runId of [retried, unstarted])
            yield* engine.retry(
              runId,
              RetryRequest.make({ requestedBy: Option.none(), amendment: Option.none() }),
            );
          yield* engine.cancel(canceled);
          const [now, gone, started] = yield* settle(engine, [retried, canceled, unstarted]);
          assert.strictEqual(gone?.run.state._tag, "Canceled");
          for (const snapshot of [now, started]) {
            assert.strictEqual(snapshot?.run.state._tag, "Running");
            assert.strictEqual(
              Option.getOrNull(snapshot?.attempts.at(-1)?.start ?? Option.none())?._tag,
              "OperatorRetry",
            );
          }
          const after = yield* Ref.get(provider.starts);
          assert.sameDeepMembers(
            after.slice(before).map(({ runId, at }) => [runId, at]),
            [
              [retried, minutes(1)],
              [unstarted, minutes(1)],
            ],
          );
          const [wait] = yield* engine.capacityWaits;
          assert.sameMembers([...(wait?.runIds ?? [])], [retried, unstarted]);
          assert.strictEqual(wait?.refusals, 2);
          assert.strictEqual(
            DateTime.toEpochMillis(wait?.nextTryAt ?? DateTime.makeUnsafe(0)),
            minutes(16),
          );
        }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
      }),
    ),
  );
});

describe("provider capacity and a paused Loop", () => {
  const pausedLoop = LoopName.make("paused");
  const otherLoop = LoopName.make("other");

  /**
   * Runs a Run of `pausedLoop` and a Run of `otherLoop` into one group at capacity, submitting the
   * Run of `first` first, then pauses `pausedLoop` and lets the limit end.
   */
  const pausedNeighbour = (first: LoopName) =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const provider = yield* scriptedProvider(minutes(7));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const controls = yield* LoopControl;
          const runs = yield* Effect.forEach(
            first === pausedLoop ? [pausedLoop, otherLoop] : [otherLoop, pausedLoop],
            (loop, index) =>
              claimed(
                engine,
                Submission.make({
                  ...submission({ number: index + 1, item: `item-${loop}` }),
                  loop,
                }),
              ).pipe(Effect.map((runId) => [loop, runId] as const)),
          );
          const runIds = new Map(runs);
          const held = runIds.get(pausedLoop);
          const other = runIds.get(otherLoop);
          assert(held !== undefined && other !== undefined);
          yield* settle(engine, [held, other]);
          const before = (yield* engine.inspect(held)).attempts.length;
          yield* controls.pause(pausedLoop);

          let elapsed = 0;
          for (const checkpoint of [5, 6, 20, 21, 50, 51, 110, 111, 240]) {
            yield* TestClock.adjust(Duration.minutes(checkpoint - elapsed));
            elapsed = checkpoint;
            yield* settle(engine, [held, other]);
          }

          // The Run of the other Loop tests the group and succeeds once the limit ends.
          const ran = yield* engine.inspect(other);
          assert.strictEqual(ran.run.state._tag, "Succeeded");
          const waiting = yield* engine.inspect(held);
          assert.lengthOf(waiting.attempts, before, "the held Run starts no Attempt while paused");
          const waits = yield* engine.capacityWaits;
          assert.deepStrictEqual(waits, []);

          yield* controls.unpause(pausedLoop);
          const [resumed] = yield* settle(engine, [held], (state) => state === "Succeeded");
          assert.strictEqual(resumed?.run.state._tag, "Succeeded");
          assert.lengthOf(resumed?.attempts ?? [], before + 1);
          const leases = yield* Ref.get(provider.leased);
          assert.strictEqual(leases, 0);
        }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
      }),
    );

  it.effect(
    "starts a Run of another Loop in the group when the Run of the paused Loop was submitted first",
    () => pausedNeighbour(pausedLoop),
    { timeout: 120_000 },
  );

  it.effect(
    "starts a Run of another Loop in the group when it was submitted first",
    () => pausedNeighbour(otherLoop),
    { timeout: 120_000 },
  );

  it.effect("keeps an operator retry that ended the held Run's wait until the unpause", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        const provider = yield* scriptedProvider(minutes(600));
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const controls = yield* LoopControl;
          const runId = yield* claimed(
            engine,
            Submission.make({ ...submission({ number: 1, item: "item-1" }), loop: pausedLoop }),
          );
          yield* settle(engine, [runId]);
          const before = (yield* engine.inspect(runId)).attempts.length;

          yield* TestClock.adjust(Duration.minutes(1));
          yield* controls.pause(pausedLoop);
          yield* engine.retry(
            runId,
            RetryRequest.make({ requestedBy: Option.none(), amendment: Option.none() }),
          );
          const [held] = yield* settle(engine, [runId]);
          assert.lengthOf(held?.attempts ?? [], before, "the held Run starts no Attempt");

          const unpausedAt = minutes(1) + Duration.toMillis(Duration.seconds(10));
          yield* TestClock.adjust(Duration.seconds(10));
          yield* controls.unpause(pausedLoop);
          const [retried] = yield* settle(engine, [runId]);
          assert.lengthOf(retried?.attempts ?? [], before + 1);
          assert.strictEqual(
            Option.getOrNull(retried?.attempts.at(-1)?.start ?? Option.none())?._tag,
            "OperatorRetry",
          );
          const starts = yield* Ref.get(provider.starts);
          assert.deepStrictEqual(
            starts.map(({ at }) => at),
            [0, unpausedAt],
          );
        }).pipe(Effect.provide(engineLayer(directory, provider.executor)));
      }),
    ),
  );
});
