import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { ProviderCapacityFailure } from "@usine/core/attempt/failure";
import {
  type AgentSessionEvent,
  AgentSessionId,
  ChildSession,
  ParentSession,
  ProviderAnswered,
  TextOutput,
} from "@usine/core/agent/session";
import { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { StepCompletion } from "@usine/core/step/result";
import { GatewayCredentialHolder, SshDestination, WorkerName } from "@usine/core/worker";
import {
  Array as EffectArray,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { CredentialHolders, RetryRequest, RunEngine, Submission } from "../src/engine/engine.ts";
import { LoopControl } from "../src/loop-control/loop-control.ts";
import { type StepExecution, StepExecutor } from "../src/step-executor.ts";
import { engineLayer, stepResult, submission, testAgent, withInstance } from "./support.ts";

const refusal =
  "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later.";
const codexAgent = Agent.make({
  ...testAgent,
  name: AgentName.make("codex-developer"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-test"),
    effort: Effort.make("high"),
  }),
});

interface Started {
  readonly runId: RunId;
  readonly harness: string;
  readonly worker: string;
  readonly at: number;
}

/** How the scripted provider runs an Attempt that it accepts. */
interface Accepted {
  /** Whether the Attempt's child reports the provider's `ProviderAnswered` first. */
  readonly answers: boolean;
  /** Accepted Attempts wait for these in turn; the last one holds every later Attempt. */
  readonly holds: ReadonlyArray<Deferred.Deferred<void>>;
}

const immediately: Accepted = { answers: false, holds: [] };

const gateway = GatewayCredentialHolder.make({ destination: SshDestination.make("usine@gateway") });
/** Makes the Gateway the holder of every harness's credential on every Worker. */
const behindGateway = Layer.succeed(CredentialHolders)({ current: Effect.succeed(() => gateway) });

/** Returns an outbound transcript envelope of `event` from a session of `execution`'s Attempt. */
const sessionEnvelope = (
  execution: StepExecution,
  sequence: number,
  at: number,
  event: (session: {
    readonly parent: ParentSession;
    readonly child: ChildSession;
  }) => AgentSessionEvent,
) => {
  const { attempt } = execution;
  const parent = ParentSession.make({
    id: AgentSessionId.make(`${attempt.id}/parent`),
    agent: attempt.agent,
    brain: attempt.brain,
  });
  const child = ChildSession.make({
    id: AgentSessionId.make(`${attempt.id}/child`),
    parentId: parent.id,
    agent: attempt.agent,
    brain: attempt.brain,
  });
  return AttemptChannel.OutboundEnvelope.make({
    version: AttemptChannel.PROTOCOL_VERSION,
    attemptId: attempt.id,
    sequence: AttemptChannel.Sequence.make(sequence),
    sentAt: DateTime.makeUnsafe(at),
    payload: AttemptChannel.SessionEvent.make({ event: event({ parent, child }) }),
  });
};

/**
 * A provider that refuses Claude requests until `limitEndsAt`, in milliseconds since the epoch of
 * the test clock, without a reset time unless `resetsAt` is set. Codex requests always succeed. A
 * refused Attempt first reports Claude Code's synthetic usage-limit answer from its child and a
 * parent model answer, neither of which is the provider of the child accepting a request. The
 * `count`th slot, from 0, that the Run of `item` reserves is on `slot(item, count)` of `workers`,
 * by default on the next Worker in turn.
 */
const scriptedProvider = (
  limitEndsAt: number,
  accepted: Accepted = immediately,
  resetsAt: Option.Option<number> = Option.none(),
  workers: EffectArray.NonEmptyReadonlyArray<string> = ["local"],
  slot: (item: string, count: number) => string = (_, count) =>
    workers[count % workers.length] ?? workers[0],
) =>
  Effect.gen(function* () {
    const starts = yield* Ref.make<ReadonlyArray<Started>>([]);
    const leased = yield* Ref.make(0);
    // The slots that each Run reserved.
    const reserved = yield* Ref.make<ReadonlyMap<RunId, number>>(new Map());
    const acceptedCount = yield* Ref.make(0);
    const names = EffectArray.map(workers, (name) => WorkerName.make(name));
    const executor = Layer.succeed(StepExecutor)({
      workers: Effect.succeed(names),
      isLive: () => Effect.succeed(false),
      outcome: () => Effect.succeedNone,
      recover: () => Effect.succeed("found" as const),
      intervene: () => Effect.void,
      interrupt: () => Effect.void,
      occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
      sweep: Effect.void,
      discard: () => Effect.void,
      reserve: (runId, { itemKey }) =>
        Ref.update(leased, (count) => count + 1).pipe(
          Effect.andThen(
            Ref.modify(reserved, (counts) => {
              const count = counts.get(runId) ?? 0;
              return [WorkerName.make(slot(itemKey, count)), new Map(counts).set(runId, count + 1)];
            }),
          ),
          Effect.map((worker) => ({
            worker,
            kind: "local" as const,
            release: Ref.update(leased, (count) => count - 1),
          })),
        ),
      execute: (execution, io) =>
        Effect.gen(function* () {
          const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
          const { harness } = execution.attempt.brain;
          const { worker } = execution.attempt;
          yield* Ref.update(starts, (seen) => [
            ...seen,
            { runId: execution.run.id, harness, worker, at },
          ]);
          if (harness === "claude" && at < limitEndsAt) {
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 1, at, ({ parent }) =>
                ProviderAnswered.make({ session: parent }),
              ),
            );
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 2, at, ({ child }) =>
                TextOutput.make({
                  session: child,
                  text: "You've hit your limit · resets 5am (UTC)",
                }),
              ),
            );
            return yield* ProviderCapacityFailure.make({
              message: refusal,
              resetsAt: Option.map(resetsAt, (millis) => DateTime.makeUnsafe(millis)),
            });
          }
          if (accepted.answers)
            yield* io.append(
              "outbound",
              sessionEnvelope(execution, 1, at, ({ child }) =>
                ProviderAnswered.make({ session: child }),
              ),
            );
          const index = yield* Ref.getAndUpdate(acceptedCount, (count) => count + 1);
          const hold = accepted.holds[Math.min(index, accepted.holds.length - 1)];
          if (hold !== undefined) yield* Deferred.await(hold);
          return StepCompletion.fromResult(stepResult("done"));
        }),
    });
    return { starts, leased, reserved, executor };
  });

/** Returns the Runs of `runIds` whose latest Attempt is still open. */
const openRuns = (engine: RunEngine["Service"], runIds: ReadonlyArray<RunId>) =>
  Effect.forEach(runIds, (runId) => engine.inspect(runId)).pipe(
    Effect.map((snapshots) =>
      snapshots.flatMap(({ run, attempts }) => {
        const last = attempts.at(-1);
        return last !== undefined && Option.isNone(last.outcome) ? [run.id] : [];
      }),
    ),
  );

/** Yields until `count` Runs of `runIds` have an open Attempt, and returns them. */
const awaitOpen = (engine: RunEngine["Service"], runIds: ReadonlyArray<RunId>, count: number) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 500; tries += 1) {
      const open = yield* openRuns(engine, runIds);
      if (open.length >= count) return open;
      yield* Effect.yieldNow;
    }
    return yield* openRuns(engine, runIds);
  });

/** Lets the Run fibers run until each Run satisfies `done`. */
const settle = (
  engine: RunEngine["Service"],
  runIds: ReadonlyArray<RunId>,
  done: (state: string) => boolean = () => true,
) =>
  Effect.gen(function* () {
    for (let count = 0; count < 2_000; count += 1) {
      const snapshots = yield* Effect.forEach(runIds, (runId) => engine.inspect(runId));
      const idle = snapshots.every(
        (snapshot) =>
          done(snapshot.run.state._tag) &&
          snapshot.attempts.every((attempt) => Option.isSome(attempt.outcome)),
      );
      if (idle && count > 50) return snapshots;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die("The Runs did not settle");
  });

const minutes = (count: number) => Duration.toMillis(Duration.minutes(count));

const claimed = (engine: RunEngine["Service"], next: Submission) =>
  engine.submit(next).pipe(
    Effect.map((result) => {
      assert(result._tag === "Claimed");
      return result.runId;
    }),
  );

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
            // without reserving a slot again until its next try. Each Attempt reserves a slot,
            // and so does each claim that makes a Run wait.
            const counts = yield* Ref.get(provider.reserved);
            const reserved = [...counts.values()].reduce((total, count) => total + count, 0);
            assert.isAtMost(reserved, starts.length + 4);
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
