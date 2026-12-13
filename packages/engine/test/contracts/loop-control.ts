import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { Clock, Context, Deferred, Duration, Effect, Fiber, Layer } from "effect";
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

        // The first read must see the pause before the other instance unpauses the Loop.
        const recheckInterval = Duration.minutes(1);
        const recheckScheduled = yield* Deferred.make<void>();
        const recheckDue = yield* Deferred.make<void>();
        const wait = yield* waiting.awaitUnpaused(loop).pipe(
          Effect.updateService(Clock.Clock, (clock) => ({
            ...clock,
            sleep: (duration) => {
              if (!Duration.equals(duration, recheckInterval)) return clock.sleep(duration);
              return Effect.gen(function* () {
                yield* Deferred.succeed(recheckScheduled, undefined);
                yield* clock.sleep(duration);
                yield* Deferred.succeed(recheckDue, undefined);
              });
            },
          })),
          Effect.forkScoped,
        );
        yield* Deferred.await(recheckScheduled).pipe(
          Effect.timeout(progressTimeout),
          TestClock.withLive,
        );
        assert.strictEqual(wait.pollUnsafe(), undefined);
        yield* writing.unpause(loop);
        assert.strictEqual(wait.pollUnsafe(), undefined);

        yield* TestClock.adjust(recheckInterval);
        yield* Fiber.join(wait).pipe(Effect.timeout(progressTimeout), TestClock.withLive);
        // A write that woke the wait would cancel the timer even if its read was still in flight.
        const timerElapsed = yield* Deferred.isDone(recheckDue);
        assert.isTrue(timerElapsed);
      }).pipe(Effect.scoped),
    );
  });
};
