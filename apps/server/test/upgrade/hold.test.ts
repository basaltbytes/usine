import { assert, it } from "@effect/vitest";
import { ReleaseVersion, UpgradeRecord } from "@usine/core/upgrade";
import { Effect, Fiber, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { UpgradeError } from "../../src/upgrade/control.ts";
import { upgradeHold } from "../../src/upgrade/hold.ts";

const previous = ReleaseVersion.make("1.0.0");
const target = ReleaseVersion.make("2.0.0");
const installing = UpgradeRecord.make({ previous, target, status: "installing" });

it.effect("holds the new version until the helper recorded the result", () =>
  Effect.gen(function* () {
    const outcome = yield* Ref.make<Effect.Effect<Option.Option<UpgradeRecord>, UpgradeError>>(
      Effect.succeedSome(installing),
    );
    const hold = yield* upgradeHold(
      target,
      Option.some({ outcome: Ref.get(outcome).pipe(Effect.flatten) }),
    );
    assert(Option.isSome(hold));
    const held = yield* Effect.forkChild(hold.value, { startImmediately: true });
    yield* TestClock.adjust("3 minutes");
    assert.isUndefined(held.pollUnsafe(), "the helper still checks the server");

    yield* Ref.set(outcome, Effect.fail(UpgradeError.make({ message: "unreadable" })));
    yield* TestClock.adjust("10 seconds");
    assert.isUndefined(held.pollUnsafe(), "an unreadable record releases nothing");

    const good = UpgradeRecord.make({ previous, target, status: "good" });
    yield* Ref.set(outcome, Effect.succeedSome(good));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(held);
  }),
);

it.effect("holds no other start", () =>
  Effect.gen(function* () {
    const rolledBack = yield* upgradeHold(
      previous,
      Option.some({ outcome: Effect.succeedSome(installing) }),
    );
    assert.isTrue(Option.isNone(rolledBack));
    const first = yield* upgradeHold(target, Option.some({ outcome: Effect.succeedNone }));
    assert.isTrue(Option.isNone(first));
    const unmanaged = yield* upgradeHold(target, Option.none());
    assert.isTrue(Option.isNone(unmanaged));
  }),
);
