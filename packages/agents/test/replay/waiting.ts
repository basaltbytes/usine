import { assert } from "@effect/vitest";
import { BackgroundWork } from "@usine/core/agent/session";
import { Interrupt, Steer } from "@usine/core/attempt/channel";
import { Deferred, Effect, Exit, Fiber, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { ConversationFactory } from "../../src/harness/conversation/conversation.ts";
import { BACKGROUND_TURN_GRACE } from "../../src/harness/conversation/background.ts";
import type { RunningSession } from "../../src/runtime.ts";

/** Keeps the adapter's send in flight until the other intervention has started, even for synchronous sends. */
export const holdSend = Effect.gen(function* () {
  const make = yield* ConversationFactory;
  const started = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const factory: typeof make = (options) =>
    make({
      ...options,
      send: (...args) =>
        Effect.gen(function* () {
          const send = yield* options
            .send(...args)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
          return yield* Fiber.join(send);
        }),
    });
  const intervene = (
    running: RunningSession,
    message: string,
    action: "interrupt-during-send" | "cancelled-input",
  ) =>
    Effect.gen(function* () {
      const sending = yield* running
        .intervene(Steer.make({ message }), () => Effect.void)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      const next =
        action === "interrupt-during-send"
          ? Interrupt.make()
          : Steer.make({ message: "Reply with exactly REPLAY_CANCELLED." });
      const queued = yield* running
        .intervene(next, () => Effect.void)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      assert.isUndefined(queued.pollUnsafe(), "the second action waits behind the send");
      if (next._tag === "Steer") {
        yield* Fiber.interrupt(queued);
        const cancelled = yield* Fiber.await(queued);
        assert.isTrue(cancelled.pipe(Exit.hasInterrupts));
      }
      yield* Deferred.succeed(resume, undefined);
      assert((yield* Fiber.join(sending)).queued);
      if (next._tag === "Interrupt") assert((yield* Fiber.join(queued)).paused);
    });
  return { factory, intervene };
});

/**
 * Codex has no native work snapshots. Supply both harnesses with the same snapshots around
 * the adapter's actual answer, and run just the background timers on the test clock.
 */
export const endBackgroundWork = Effect.gen(function* () {
  const make = yield* ConversationFactory;
  const factory: typeof make = (options) =>
    make(options).pipe(
      Effect.map((conversation) => {
        const duringWork = <A, E>(finish: Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            const task = BackgroundWork.make({
              id: "work",
              kind: "command",
              description: "Waiting task",
            });
            yield* conversation.reportBackground(Option.some([task]));
            const finished = yield* finish;
            const early = yield* options.channel.isTerminal;
            assert.isFalse(early, "the answer waits for background work");
            yield* conversation.reportBackground(Option.some([]));
            const immediate = yield* options.channel.isTerminal;
            assert.isFalse(immediate, "the answer waits for a notification turn");
            yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
            return finished;
          }).pipe(Effect.provide(TestClock.layer()));
        return {
          ...conversation,
          finish: (message: string) => duringWork(conversation.finish(message)),
          finishUnlessUnread: (message: string, unread: Effect.Effect<number>) =>
            duringWork(conversation.finishUnlessUnread(message, unread)),
          settle: (turn: Parameters<typeof conversation.settle>[0]) =>
            Option.exists(turn, Result.isSuccess)
              ? duringWork(conversation.settle(turn))
              : conversation.settle(turn),
        };
      }),
    );
  return factory;
});
