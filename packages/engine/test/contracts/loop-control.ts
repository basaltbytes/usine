import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { Clock, Context, Duration, Effect, Fiber, Latch, Layer } from "effect";
import { TestClock } from "effect/testing";

import { LoopControl } from "../../src/loop-control/loop-control.ts";
import { progressTimeout } from "../support.ts";
import { type PersistenceAdapter } from "./adapter.ts";

export const loopControlContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} LoopControl contract`, () => {
    it.live("persists pause without changing authored Loop files", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const loop = LoopName.make("review");

        yield* Effect.gen(function* () {
          const control = yield* LoopControl;
          const currentPaused = yield* control.isPaused(loop);
          assert.strictEqual(currentPaused, false);
          assert.strictEqual((yield* control.pause(loop)).paused, true);
          assert.strictEqual((yield* control.pause(loop)).paused, true);
        }).pipe(Effect.provide(fixture.open));

        yield* Effect.gen(function* () {
          const control = yield* LoopControl;
          const currentPaused = yield* control.isPaused(loop);
          assert.strictEqual(currentPaused, true);
          assert.deepStrictEqual(
            (yield* control.states).map((state) => [state.loop, state.paused]),
            [[loop, true]],
          );
          assert.strictEqual((yield* control.unpause(loop)).paused, false);
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );

    it.effect("ends a wait for the unpause when another instance unpauses the Loop", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const loop = LoopName.make("review");
        const control = (services: Context.Context<LoopControl>) =>
          Context.get(services, LoopControl);
        const waitingServices = yield* Layer.build(fixture.open);
        const writingServices = yield* Layer.build(fixture.open);
        const waiting = control(waitingServices);
        const writing = control(writingServices);
        yield* writing.pause(loop);
        const clock = yield* TestClock.testClockWith(Effect.succeed);
        const recheckScheduled = yield* Latch.make();
        const wait = yield* waiting.awaitUnpaused(loop).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Duration.equals(duration, Duration.minutes(1))
                ? Effect.andThen(recheckScheduled.open, clock.sleep(duration))
                : clock.sleep(duration),
          }),
          Effect.forkScoped,
        );
        yield* recheckScheduled.await.pipe(Effect.timeout(progressTimeout), TestClock.withLive);
        assert.isUndefined(wait.pollUnsafe());
        yield* writing.unpause(loop);
        yield* TestClock.adjust("59 seconds");
        assert.isUndefined(wait.pollUnsafe());
        yield* TestClock.adjust("1 second");
        yield* wait.pipe(Fiber.join, Effect.timeout(progressTimeout), TestClock.withLive);
      }).pipe(Effect.scoped),
    );
  });
};
