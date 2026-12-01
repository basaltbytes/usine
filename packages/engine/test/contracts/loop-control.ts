import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { Context, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";

import { LoopControl } from "../../src/loop-control/loop-control.ts";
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
        const wait = yield* Effect.forkScoped(waiting.awaitUnpaused(loop));
        yield* TestClock.withLive(Effect.sleep("100 millis"));
        const waitedForPause = wait.pollUnsafe() === undefined;
        yield* writing.unpause(loop);
        yield* TestClock.withLive(Effect.sleep("100 millis"));
        // The unpause doesn't wake the other instance's wait; a later read of the state ends it.
        const wokenByWrite = wait.pollUnsafe() !== undefined;
        assert.isTrue(waitedForPause);
        assert.isFalse(wokenByWrite);
        const ended = yield* Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          yield* Effect.yieldNow;
          return wait.pollUnsafe() !== undefined;
        }).pipe(Effect.repeat({ until: (done) => done, times: 20 }));
        assert.isTrue(ended);
        yield* Fiber.join(wait);
      }).pipe(Effect.scoped),
    );
  });
};
