import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { DateTime, Effect, Option } from "effect";
import { TestClock } from "effect/testing";

import { LoopControl } from "../../src/loop-control/loop-control.ts";
import { LoopSubscriptions } from "../../src/loop-subscriptions/loop-subscriptions.ts";
import { type PersistenceAdapter } from "./adapter.ts";

const setTime = (iso: string) => TestClock.setTime(DateTime.makeUnsafe(iso).epochMilliseconds);

/** Subscribes `loop` with `key` at `iso` and checks that its `since` is `expected`. */
const expectSubscribedSince = (iso: string, loop: LoopName, key: string, expected: string) =>
  Effect.gen(function* () {
    yield* setTime(iso);
    const subscriptions = yield* LoopSubscriptions;
    const [subscription] = yield* subscriptions.subscribe([{ loop, key }]);
    assert(subscription !== undefined);
    assert.strictEqual(subscription.key, key);
    assert.strictEqual(DateTime.formatIso(subscription.since), expected);
  });

export const loopSubscriptionsContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} LoopSubscriptions contract`, () => {
    it.effect("moves since when a loop is subscribed, its key changes, or it is unpaused", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const review = LoopName.make("review");

        yield* Effect.gen(function* () {
          const subscriptions = yield* LoopSubscriptions;
          const never = yield* subscriptions.since(review);
          assert(Option.isNone(never));
          yield* expectSubscribedSince(
            "2026-12-01T10:00:00Z",
            review,
            "first",
            "2026-12-01T10:00:00.000Z",
          );
          yield* expectSubscribedSince(
            "2026-12-01T11:00:00Z",
            review,
            "first",
            "2026-12-01T10:00:00.000Z",
          );
          yield* expectSubscribedSince(
            "2026-12-01T12:00:00Z",
            review,
            "second",
            "2026-12-01T12:00:00.000Z",
          );
        }).pipe(Effect.provide(fixture.open));

        yield* Effect.gen(function* () {
          const control = yield* LoopControl;
          const subscriptions = yield* LoopSubscriptions;
          yield* control.pause(review);
          yield* setTime("2026-12-01T13:00:00Z");
          yield* control.unpause(review);
          const since = yield* subscriptions.since(review);
          assert.deepStrictEqual(
            Option.map(since, DateTime.formatIso),
            Option.some("2026-12-01T13:00:00.000Z"),
          );
          yield* expectSubscribedSince(
            "2026-12-01T14:00:00Z",
            review,
            "second",
            "2026-12-01T13:00:00.000Z",
          );
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );

    it.effect("keeps the unpause's since for a loop the core reads after the unpause", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const created = LoopName.make("created");

        yield* Effect.gen(function* () {
          const control = yield* LoopControl;
          yield* control.pause(created);
          yield* setTime("2026-12-01T10:00:00Z");
          yield* control.unpause(created);
          yield* expectSubscribedSince(
            "2026-12-01T10:01:00Z",
            created,
            "first",
            "2026-12-01T10:00:00.000Z",
          );
          // The key it recorded is the trigger's, so a change still moves since.
          yield* expectSubscribedSince(
            "2026-12-01T10:02:00Z",
            created,
            "second",
            "2026-12-01T10:02:00.000Z",
          );
        }).pipe(Effect.provide(fixture.open));
      }).pipe(Effect.scoped),
    );
  });
};
