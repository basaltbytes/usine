import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptContext, AttemptTask } from "@usine/core/attempt";
import { ProviderCapacityFailure } from "@usine/core/attempt/failure";
import type { RunId } from "@usine/core/run";
import { StepCompletion } from "@usine/core/step/result";
import { GatewayCredentialHolder, SshDestination, WorkerName } from "@usine/core/worker";
import { DateTime, Duration, Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { CredentialHolders, RetryRequest, RunEngine, Submission } from "../src/engine/engine.ts";
import { StepExecutor } from "../src/step-executor.ts";
import { engineLayer, stepResult, submission, testAgent, withInstance } from "./support.ts";

const second = Agent.make({
  ...testAgent,
  name: AgentName.make("second"),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("gpt-test"),
    effort: Effort.make("high"),
  }),
});

const amendment = RetryRequest.make({
  requestedBy: Option.none(),
  amendment: Option.some(
    AttemptContext.make({ task: AttemptTask.make("The edited task."), agent: second }),
  ),
});

const minutes = (count: number) => Duration.toMillis(Duration.minutes(count));

/** Lets the Run fibers run until `done` returns true. */
const until = <E, R>(done: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let count = 0; count < 5_000; count += 1) {
      if (yield* done) return;
      yield* Effect.yieldNow;
    }
    return yield* Effect.die("The Runs did not reach the expected state");
  });

const claimed = (engine: RunEngine["Service"], next: Submission) =>
  Effect.map(engine.submit(next), (result) => {
    assert(result._tag === "Claimed");
    return result.runId;
  });

/**
 * An executor that leases each slot on a Worker named after the agent that the slot is for. The
 * provider refuses the first Attempt of every Run: a Codex one for an hour, and a Claude one
 * without a reset time, so that its Run tries again after 5 minutes. Then `onSlot` runs before the
 * Run gets each later slot.
 */
const refusedOnce = (onSlot: (runId: RunId, agent: Agent) => Effect.Effect<void>) => {
  const state = { leased: 0 };
  const reserved = new Set<RunId>();
  const attempted: Array<{
    readonly runId: RunId;
    readonly agent: string;
    readonly worker: string;
    readonly at: number;
  }> = [];
  const executor = Layer.succeed(StepExecutor)({
    workers: Effect.succeed([WorkerName.make("developer"), WorkerName.make("second")]),
    isLive: () => Effect.succeed(false),
    outcome: () => Effect.succeedNone,
    recover: () => Effect.succeed("found" as const),
    intervene: () => Effect.void,
    interrupt: () => Effect.void,
    occupy: (worker) => Effect.succeed({ worker, kind: "local", release: Effect.void }),
    sweep: Effect.void,
    discard: () => Effect.void,
    reserve: (runId, { agent }) =>
      Effect.suspend(() => {
        if (reserved.has(runId)) return onSlot(runId, agent);
        reserved.add(runId);
        return Effect.void;
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            state.leased += 1;
            return {
              worker: WorkerName.make(agent.name),
              kind: "local" as const,
              release: Effect.sync(() => {
                state.leased -= 1;
              }),
            };
          }),
        ),
      ),
    execute: ({ run, agent, attempt }) =>
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const refused = !attempted.some(({ runId }) => runId === run.id);
        attempted.push({ runId: run.id, agent: agent.name, worker: attempt.worker, at });
        if (refused)
          return yield* ProviderCapacityFailure.make({
            message: "The provider is at capacity",
            resetsAt:
              agent.brain.harness === "codex"
                ? Option.some(DateTime.makeUnsafe(minutes(60)))
                : Option.none(),
          });
        return StepCompletion.fromResult(stepResult("done"));
      }),
  });
  return { state, attempted, executor };
};

/** Makes one Gateway hold every credential, and runs the effect of `onRead` at each read of that. */
const behindGateway = (onRead: () => Effect.Effect<void>) =>
  Layer.succeed(CredentialHolders)({
    current: Effect.suspend(onRead).pipe(
      Effect.as(() =>
        GatewayCredentialHolder.make({ destination: SshDestination.make("usine@gateway") }),
      ),
    ),
  });

describe("an operator retry with another agent while the Run's fiber is active", () => {
  // Catches a Run that keeps waiting for a slot that only the replaced agent needs.
  it.effect("reserves again for the new agent when the Run already waits for a slot", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        let waiting = false;
        const { state, attempted, executor } = refusedOnce((_, agent) =>
          agent.name === second.name
            ? Effect.void
            : Effect.sync(() => {
                waiting = true;
              }).pipe(Effect.andThen(Effect.never)),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const runId = yield* claimed(engine, submission({ number: 1 }));
          yield* until(Effect.map(engine.capacityWaits, (waits) => waits.length === 1));
          yield* TestClock.adjust(Duration.minutes(5));
          yield* until(Effect.sync(() => waiting));

          yield* engine.retry(runId, amendment);
          yield* until(
            Effect.map(engine.inspect(runId), ({ run }) => run.state._tag === "Succeeded"),
          );
          assert.deepStrictEqual(attempted, [
            { runId, agent: "developer", worker: "developer", at: 0 },
            { runId, agent: "second", worker: "second", at: minutes(5) },
          ]);
          yield* until(Effect.sync(() => state.leased === 0));
        }).pipe(Effect.provide(engineLayer(directory, executor)));
      }),
    ),
  );

  // Catches a Run without an Attempt that keeps testing the capacity group of its replaced agent
  // while it waits for a slot for the new one, so the other Runs in that group never start.
  it.effect("lets another Run test the replaced agent's group while the edited Run waits", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        // Runs once, after the edited Run got its slot, when it claims its capacity group.
        let afterSlot: Effect.Effect<void> = Effect.void;
        let editAfterSlot: Effect.Effect<void> = Effect.void;
        let edited = Option.none<RunId>();
        let waitsForSecond = false;
        const { state, attempted, executor } = refusedOnce((runId, agent) =>
          Effect.suspend(() => {
            if (!Option.contains(edited, runId)) return Effect.void;
            if (agent.name === second.name) {
              waitsForSecond = true;
              return Effect.never;
            }
            afterSlot = editAfterSlot;
            editAfterSlot = Effect.void;
            return Effect.void;
          }),
        );
        const holders = behindGateway(() => {
          const next = afterSlot;
          afterSlot = Effect.void;
          return next;
        });
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          const refused = yield* claimed(engine, submission({ number: 1, item: "item-1" }));
          yield* until(Effect.map(engine.capacityWaits, (waits) => waits.length === 1));
          const runId = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          edited = Option.some(runId);
          yield* until(
            Effect.map(engine.capacityWaits, ([wait]) => wait?.runIds.includes(runId) === true),
          );

          // The retry makes the Run test the group now, and the edit arrives before its Attempt.
          editAfterSlot = engine.retry(runId, amendment).pipe(Effect.orDie);
          yield* engine.retry(runId);
          yield* until(Effect.sync(() => waitsForSecond));
          yield* TestClock.adjust(Duration.minutes(5));
          yield* until(
            Effect.map(engine.inspect(refused), ({ run }) => run.state._tag === "Succeeded"),
          );
          assert.deepStrictEqual(attempted, [
            { runId: refused, agent: "developer", worker: "developer", at: 0 },
            { runId: refused, agent: "developer", worker: "developer", at: minutes(5) },
          ]);
          yield* until(Effect.sync(() => state.leased === 0));
        }).pipe(Effect.provide(engineLayer(directory, executor).pipe(Layer.provide(holders))));
      }),
    ),
  );

  // Catches an Attempt of the new agent on the slot of the replaced one, and a retry that is lost
  // when the Run gives that slot back.
  it.effect("gives back a slot that it got just before the retry, and still retries now", () =>
    withInstance((directory) =>
      Effect.gen(function* () {
        // Runs once, after the Run got its slot, when the Run claims its capacity group.
        let afterSlot: Effect.Effect<void> = Effect.void;
        let retryAfterSlot: Effect.Effect<void> = Effect.void;
        const holders = behindGateway(() => {
          const next = afterSlot;
          afterSlot = Effect.void;
          return next;
        });
        const { state, attempted, executor } = refusedOnce(() =>
          Effect.sync(() => {
            afterSlot = retryAfterSlot;
            retryAfterSlot = Effect.void;
          }),
        );
        yield* Effect.gen(function* () {
          const engine = yield* RunEngine;
          // Codex is at capacity for an hour, so only an operator retry starts a Codex Attempt.
          const neighbour = yield* claimed(
            engine,
            Submission.make({ ...submission({ number: 1, item: "item-1" }), agent: second }),
          );
          const runId = yield* claimed(engine, submission({ number: 2, item: "item-2" }));
          yield* until(Effect.map(engine.capacityWaits, (waits) => waits.length === 2));
          retryAfterSlot = engine.retry(runId, amendment).pipe(Effect.orDie);

          yield* TestClock.adjust(Duration.minutes(5));
          yield* until(
            Effect.map(engine.inspect(runId), ({ run }) => run.state._tag === "Succeeded"),
          );
          assert.deepStrictEqual(
            attempted.filter((attempt) => attempt.runId !== neighbour),
            [
              { runId, agent: "developer", worker: "developer", at: 0 },
              { runId, agent: "second", worker: "second", at: minutes(5) },
            ],
          );
          yield* until(Effect.sync(() => state.leased === 0));
        }).pipe(Effect.provide(engineLayer(directory, executor).pipe(Layer.provide(holders))));
      }),
    ),
  );
});
