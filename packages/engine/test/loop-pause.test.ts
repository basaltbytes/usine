import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Layer, Ref, Schedule, TxRef } from "effect";
import { RunEngine } from "../src/engine/engine.ts";
import { LoopControl } from "../src/loop-control/loop-control.ts";
import { StepExecutor } from "../src/step-executor.ts";
import {
  type AttemptPlan,
  engineLayer,
  slottedExecutor,
  stepResult,
  submission,
  waitFor,
  withInstance,
} from "./support.ts";

/** Returns a one-slot executor over `plans` that counts its `reserve` calls in `reserves`. */
const countingExecutor = Effect.fn("test.countingExecutor")(function* (
  plans: ReadonlyArray<AttemptPlan>,
) {
  const worker = yield* slottedExecutor(plans);
  const reserves = yield* Ref.make(0);
  const executor = Layer.effect(
    StepExecutor,
    Effect.gen(function* () {
      const scripted = yield* StepExecutor;
      return StepExecutor.of({
        ...scripted,
        reserve: (...args) =>
          Ref.update(reserves, (count) => count + 1).pipe(
            Effect.andThen(scripted.reserve(...args)),
          ),
      });
    }),
  ).pipe(Layer.provide(worker.executor));
  return { ...worker, reserves, executor };
});

const until = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
  Effect.repeat(read, { until: done, schedule: Schedule.spaced("10 millis"), times: 500 });

describe("loop pause", () => {
  it.live(
    "holds a Run queued for a worker when its Loop pauses and a slot frees, and starts it after the unpause",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const worker = yield* countingExecutor([
            Deferred.await(gate).pipe(Effect.as(stepResult("running before the pause"))),
            Effect.succeed(stepResult("held until the unpause")),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const controls = yield* LoopControl;
            const running = yield* engine.submit(submission({ number: 1, item: "running" }));
            assert(running._tag === "Claimed");
            yield* waitFor(engine, running.runId, ({ attempts }) => attempts.length === 1);
            const queued = yield* engine.submit(submission({ number: 2, item: "queued" }));
            assert(queued._tag === "Claimed");
            // The queued Run waits for the only slot.
            yield* until(Ref.get(worker.reserves), (count) => count === 2);

            yield* controls.pause(submission({ number: 2 }).loop);
            yield* Deferred.succeed(gate, undefined);

            // The running Attempt finishes, and the queued Run gives back the slot it got.
            yield* waitFor(engine, running.runId, ({ run }) => run.state._tag === "Succeeded");
            yield* until(TxRef.get(worker.leased), (count) => count === 0);
            yield* Effect.sleep("100 millis");
            const waiting = yield* engine.inspect(queued.runId);
            const leased = yield* TxRef.get(worker.leased);
            const reserves = yield* Ref.get(worker.reserves);
            assert.isEmpty(waiting.attempts);
            assert.strictEqual(leased, 0);
            assert.strictEqual(reserves, 2, "the held Run reserves no slot again");

            yield* controls.unpause(submission({ number: 2 }).loop);
            const started = yield* waitFor(
              engine,
              queued.runId,
              ({ run }) => run.state._tag === "Succeeded",
            );
            assert.lengthOf(started.attempts, 1);
          }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
        }),
      ),
  );

  it.live(
    "holds a Run of a paused Loop before it reserves a slot, and starts it after the unpause",
    () =>
      withInstance((directory) =>
        Effect.gen(function* () {
          const worker = yield* countingExecutor([
            Effect.succeed(stepResult("held until the unpause")),
          ]);
          yield* Effect.gen(function* () {
            const engine = yield* RunEngine;
            const controls = yield* LoopControl;
            const held = submission({ number: 3, item: "held" });
            yield* controls.pause(held.loop);
            const accepted = yield* engine.submit(held);
            assert(accepted._tag === "Claimed");

            yield* Effect.sleep("100 millis");
            const waiting = yield* engine.inspect(accepted.runId);
            const reserves = yield* Ref.get(worker.reserves);
            assert.isEmpty(waiting.attempts);
            assert.strictEqual(reserves, 0);

            yield* controls.unpause(held.loop);
            yield* waitFor(engine, accepted.runId, ({ run }) => run.state._tag === "Succeeded");
            const after = yield* Ref.get(worker.reserves);
            assert.strictEqual(after, 1);
          }).pipe(Effect.provide(engineLayer(directory, worker.executor)));
        }),
      ),
  );
});
