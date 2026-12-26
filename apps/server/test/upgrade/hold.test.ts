import { assert, it } from "@effect/vitest";
import { ReleaseVersion, UpgradeRecord } from "@usine/core/upgrade";
import { type Duration, Effect, Exit, Fiber, Option, Ref, Scope } from "effect";
import { TestClock } from "effect/testing";
import { UpgradeError } from "../../src/upgrade/control.ts";
import { type UpgradeAcceptance, upgradeHold } from "../../src/upgrade/hold.ts";

const previous = ReleaseVersion.make("1.0.0");
const target = ReleaseVersion.make("2.0.0");
const installing = UpgradeRecord.make({ previous, target, status: "installing" });
/** What the platform reads after the helper stopped without recording a result. */
const stopped = UpgradeRecord.make({ previous, target, status: "failed", reason: "stopped" });

/** The records of a helper that left no mark, as one of a release before the mark. */
const unmarked = (outcome: UpgradeAcceptance["outcome"]) =>
  Option.some<UpgradeAcceptance>({
    outcome,
    unaccepted: Effect.succeedNone,
    recover: Effect.void,
  });

it.effect("holds the new version until the helper recorded the result", () =>
  Effect.gen(function* () {
    const outcome = yield* Ref.make<Effect.Effect<Option.Option<UpgradeRecord>, UpgradeError>>(
      Effect.succeedSome(installing),
    );
    const hold = yield* upgradeHold(target, outcome.pipe(Ref.get, Effect.flatten, unmarked));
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

it.effect.each([
  {
    ending: "fails",
    outcome: Option.some(
      UpgradeRecord.make({ previous, target, status: "failed", reason: "The helper stopped" }),
    ),
  },
  {
    ending: "is rolled back",
    outcome: Option.some(
      UpgradeRecord.make({
        previous,
        target,
        status: "rolled-back",
        reason: "The new server was not ready",
        failureStage: "health-check",
      }),
    ),
  },
  { ending: "loses its record", outcome: Option.none<UpgradeRecord>() },
  {
    ending: "accepts another version",
    outcome: Option.some(
      UpgradeRecord.make({ previous, target: ReleaseVersion.make("3.0.0"), status: "good" }),
    ),
  },
])("keeps holding the new version when its upgrade $ending", ({ outcome: ended }) =>
  Effect.gen(function* () {
    const outcome = yield* Ref.make(Option.some(installing));
    const hold = yield* upgradeHold(target, outcome.pipe(Ref.get, unmarked));
    assert(Option.isSome(hold));
    const held = yield* Effect.forkChild(hold.value, { startImmediately: true });
    yield* Ref.set(outcome, ended);
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(held.pollUnsafe(), "only an accepted version is released");

    // The helper recorded its result just after the platform saw it stop.
    const good = UpgradeRecord.make({ previous, target, status: "good" });
    yield* Ref.set(outcome, Option.some(good));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(held);
  }),
);

it.effect(
  "holds a version whose helper was killed before it started, until an orderly restart",
  () =>
    Effect.gen(function* () {
      const mark = yield* Ref.make(Option.some<string>(target));
      const outcome = yield* Ref.make(Option.some(stopped));
      const records = Option.some({
        outcome: Ref.get(outcome),
        unaccepted: Ref.get(mark),
        recover: Ref.set(mark, Option.none()),
      });
      /** Runs one start of the target for `duration`, ends it with `exit`, and returns if it was held. */
      const start = (duration: Duration.Input, exit: Exit.Exit<void>) =>
        Effect.gen(function* () {
          const process = yield* Scope.make();
          const hold = yield* upgradeHold(target, records).pipe(Scope.provide(process));
          if (Option.isSome(hold)) {
            const held = yield* Effect.forkIn(hold.value, process, { startImmediately: true });
            yield* TestClock.adjust(duration);
            assert.isUndefined(held.pollUnsafe(), "no start runs without the helper's record");
          }
          yield* Scope.close(process, exit);
          return Option.isSome(hold);
        });
      const stop = Exit.interrupt();
      const first = yield* start("500 millis", stop);
      const afterEarlyStop = yield* start("1 minute", Exit.die("crash"));
      const afterCrash = yield* start("1 minute", stop);
      const afterReport = yield* start("1 minute", stop);
      assert.deepStrictEqual(
        { first, afterEarlyStop, afterCrash, afterReport },
        { first: true, afterEarlyStop: true, afterCrash: true, afterReport: false },
        "only an orderly stop after the report is the operator's recovery",
      );

      yield* Ref.set(mark, Option.some(target));
      yield* Ref.set(
        outcome,
        Option.some(UpgradeRecord.make({ previous, target, status: "good" })),
      );
      const accepted = yield* start("1 minute", stop);
      assert.isFalse(accepted, "the helper stopped before it removed the mark");
    }),
);

it.effect("holds no start after its upgrade ended without accepting it", () =>
  Effect.gen(function* () {
    const restarted = yield* upgradeHold(target, unmarked(Effect.succeedSome(stopped)));
    assert.isTrue(Option.isNone(restarted));
  }),
);

it.effect("holds no other start", () =>
  Effect.gen(function* () {
    const marked = {
      outcome: Effect.succeedSome(installing),
      unaccepted: Effect.succeedSome(target),
      recover: Effect.void,
    };
    const rolledBack = yield* upgradeHold(previous, Option.some(marked));
    assert.isTrue(Option.isNone(rolledBack));
    const first = yield* upgradeHold(target, unmarked(Effect.succeedNone));
    assert.isTrue(Option.isNone(first));
    const unmanaged = yield* upgradeHold(target, Option.none());
    assert.isTrue(Option.isNone(unmanaged));
  }),
);
