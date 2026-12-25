import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { SupervisorHandover } from "../../src/conversation/handover.ts";

it.effect("waits for a running turn and an allowed call, and starts no other turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handover = yield* SupervisorHandover;
      const answered = yield* Deferred.make<void>();
      const ran = yield* Deferred.make<void>();
      yield* Effect.forkScoped(handover.turn(Deferred.await(answered)), {
        startImmediately: true,
      });
      yield* Effect.forkScoped(handover.call(Deferred.await(ran)), { startImmediately: true });
      const finishing = yield* Effect.forkScoped(handover.finish("2 minutes"), {
        startImmediately: true,
      });
      const refused = yield* handover.turn(Effect.die("A turn started during the handover"));
      assert.isTrue(Option.isNone(refused));
      yield* Deferred.succeed(answered, undefined);
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(finishing.pollUnsafe(), "the allowed call still runs");
      yield* Deferred.succeed(ran, undefined);
      yield* Fiber.join(finishing);
    }),
  ).pipe(Effect.provide(SupervisorHandover.layer())),
);

it.effect("ends at its limit, and then starts no call that the stop would cut", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const handover = yield* SupervisorHandover;
      const calls = yield* Ref.make(0);
      const cut = yield* Effect.forkScoped(handover.turn(Effect.never), {
        startImmediately: true,
      });
      const finishing = yield* Effect.forkScoped(handover.finish("2 minutes"), {
        startImmediately: true,
      });
      yield* handover.call(Ref.update(calls, (count) => count + 1));
      yield* TestClock.adjust("119 seconds");
      assert.isUndefined(finishing.pollUnsafe());
      assert.isUndefined(cut.pollUnsafe());
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(finishing);
      const ended = yield* Fiber.join(cut);
      assert.isTrue(
        Option.isNone(ended),
        "the limit ends the turn itself, not the runtime's close",
      );
      yield* Effect.forkScoped(handover.call(Ref.update(calls, (count) => count + 1)), {
        startImmediately: true,
      });
      const started = yield* Ref.get(calls);
      assert.strictEqual(started, 1);
    }),
  ).pipe(Effect.provide(SupervisorHandover.layer())),
);
