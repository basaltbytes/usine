import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, References } from "effect";
import { answerWithin } from "../../src/plugins/bound.ts";

describe("answerWithin", () => {
  it.effect("interrupts the handler when its caller is interrupted as the handler starts", () =>
    Effect.gen(function* () {
      // Each budget makes the fibers yield after another step, so the handler interrupts its
      // caller at each point between the fork and the caller's wait.
      for (let budget = 1; budget <= 16; budget++) {
        const finalized = yield* Deferred.make<void>();
        const caller = yield* Effect.forkChild(
          Effect.withFiber((callerFiber) =>
            answerWithin(
              Effect.sync(() => callerFiber.interruptUnsafe()).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(finalized, undefined)),
              ),
              "1 minute",
            ),
          ),
        ).pipe(Effect.provideService(References.MaxOpsBeforeYield, budget));
        const exit = yield* Fiber.await(caller);
        assert.isTrue(Exit.hasInterrupts(exit), `the caller was interrupted, budget ${budget}`);
        for (let turn = 0; turn < 50; turn++) yield* Effect.yieldNow;
        const done = yield* Deferred.isDone(finalized);
        assert.isTrue(done, `the handler's finalizer ran, budget ${budget}`);
      }
    }),
  );
});
