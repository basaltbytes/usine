// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { isUnansweredCheck, withinCheckLimit } from "../src/check-limit.ts";

/** A check that never answers and whose command takes 5 minutes to stop. */
const hangingCheck = Effect.gen(function* () {
  const stopping = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const check = Effect.never.pipe(
    Effect.onInterrupt(() =>
      Deferred.succeed(stopping, undefined).pipe(
        Effect.andThen(Effect.sleep("5 minutes")),
        Effect.andThen(Deferred.succeed(stopped, undefined)),
      ),
    ),
  );
  return { check, stopping, stopped };
});

describe("the limit of a check", () => {
  it.effect("fails on time and stops the command of a check that runs out of time", () =>
    Effect.gen(function* () {
      const { check, stopping, stopped } = yield* hangingCheck;
      const limited = yield* withinCheckLimit(check).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("60 seconds");
      const error = yield* Fiber.join(limited);
      assert.isTrue(isUnansweredCheck(error));
      yield* Deferred.await(stopping);
      const early = yield* Deferred.isDone(stopped);
      assert.isFalse(early, "the failure doesn't wait for the stop");
      yield* TestClock.adjust("5 minutes");
      yield* Deferred.await(stopped);
    }),
  );

  it.effect("stops the command of a check whose caller is interrupted", () =>
    Effect.gen(function* () {
      const { check, stopping, stopped } = yield* hangingCheck;
      const limited = yield* withinCheckLimit(check).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(limited).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      const interrupted = yield* Deferred.isDone(stopping);
      assert.isTrue(interrupted);
      yield* TestClock.adjust("5 minutes");
      yield* Deferred.await(stopped);
    }),
  );
});
