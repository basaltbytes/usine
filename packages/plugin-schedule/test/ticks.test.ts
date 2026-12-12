import { assert, describe, it } from "@effect/vitest";
import type { Observation, SourceContext } from "@usine/plugin/source";
import { TestHost } from "@usine/plugin/testing";
import { StreamName } from "@usine/core/plugin";
import { DateTime, Deferred, Effect, Fiber, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { scheduleTicks } from "../src/ticks.ts";
import { recordingIntake, scheduleHost, scheduleLoop, subscribed } from "./support.ts";

const decodeTick = Schema.decodeUnknownOption(
  Schema.Struct({ tick: Schema.Struct({ scheduledAt: Schema.String }) }),
);

const ticks = (observed: ReadonlyArray<Observation>) =>
  observed.map(({ payload }) => payload["tick"]);

/** Waits for `observed` to hold `count` observations, without counting scheduler steps. */
const awaitObserved = (observed: ReadonlyArray<Observation>, count: number) =>
  Effect.gen(function* () {
    for (let spin = 0; observed.length < count; spin += 1) {
      if (spin > 1_000) return yield* Effect.die(`only ${observed.length} ticks were observed`);
      yield* Effect.yieldNow;
    }
  });

describe("The schedule source", () => {
  it.effect("hands the core the observation that keeps a tick's dedup key and item", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T09:00:30.000Z"));
      const loop = scheduleLoop("0 9 * * *", {
        name: "nightly",
        repositories: ["BasaltBytes/Usine"],
      });

      yield* tick(subscribed([loop]), recordingIntake(observed));

      // The fingerprint, item key and generation of the schedule triggers before the intake, from
      // which the core builds the dedup key `["nightly","basaltbytes/usine","2026-08-31T09:00:00.000Z"]`.
      assert.deepStrictEqual(
        observed.map(({ stream, repository, item, cycleGeneration, fingerprint, loops }) => [
          stream,
          Option.getOrThrow(repository),
          String(item),
          Number(cycleGeneration),
          fingerprint,
          loops,
        ]),
        [
          [
            loop.stream,
            loop.repositories[0] ?? assert.fail("the loop selects a repository"),
            '["schedule","basaltbytes/usine"]',
            0,
            ["basaltbytes/usine", "2026-08-31T09:00:00.000Z"],
            Option.some([loop.name]),
          ],
        ],
      );
      const [observation] = observed;
      assert(observation !== undefined);
      assert.deepStrictEqual(observation.changedAt, Option.none());
      assert.deepStrictEqual(observation.revision, Option.none());
      assert.strictEqual(observation.revokeScope, "all");
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("fans the latest due tick out once per selected repository in its IANA zone", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T08:45:30.000Z"));
      const loop = scheduleLoop("0 9 * * *", {
        tz: "Europe/Warsaw",
        repositories: ["basaltbytes/one", "basaltbytes/two"],
      });

      const cycle = yield* tick(subscribed([loop]), recordingIntake(observed));

      assert.strictEqual(cycle.loops, 1);
      assert.strictEqual(cycle.fanout, 2);
      assert.strictEqual(cycle.submissions.length, 2);
      assert.strictEqual(cycle.skipped, 0);
      assert.deepStrictEqual(cycle.failures, []);
      assert.deepStrictEqual(
        observed.map(({ repository }) => Option.getOrThrow(repository)),
        ["basaltbytes/one", "basaltbytes/two"],
      );
      for (const observation of observed) {
        assert.deepStrictEqual(observation.payload, {
          tick: {
            scheduledAt: "2026-08-31T07:00:00.000Z",
            scheduledAtLocal: "2026-08-31T09:00:00.000+02:00[Europe/Warsaw]",
            cron: "0 9 * * *",
            tz: "Europe/Warsaw",
          },
        });
      }
      assert.deepStrictEqual(
        Option.map(cycle.nextTickAt, DateTime.formatIso),
        Option.some("2026-09-01T07:00:00.000Z"),
      );
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("includes an exact-boundary tick and catches up only the latest missed one", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      const subscriptions = subscribed([scheduleLoop("* * * * *")]);
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));

      yield* tick(subscriptions, recordingIntake(observed));
      // The server is down for several occurrences: no cycles run.
      yield* TestClock.adjust("365 seconds");
      yield* tick(subscriptions, recordingIntake(observed));

      assert.deepStrictEqual(ticks(observed), [
        {
          scheduledAt: "2026-08-31T10:00:00.000Z",
          scheduledAtLocal: "2026-08-31T10:00:00.000+00:00[UTC]",
          cron: "* * * * *",
          tz: "UTC",
        },
        {
          scheduledAt: "2026-08-31T10:06:00.000Z",
          scheduledAtLocal: "2026-08-31T10:06:00.000+00:00[UTC]",
          cron: "* * * * *",
          tz: "UTC",
        },
      ]);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("sleeps until the next cron boundary", () =>
    Effect.gen(function* () {
      const { run } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:30.000Z"));
      const context: SourceContext = {
        subscriptions: Effect.succeed(subscribed([scheduleLoop("* * * * *")])),
        changed: Effect.never,
        intake: recordingIntake(observed),
      };

      const fiber = yield* Effect.forkChild(run(context));
      yield* awaitObserved(observed, 1);
      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(observed.length, 1);
      yield* TestClock.adjust("1 second");
      yield* awaitObserved(observed, 2);

      assert.deepStrictEqual(
        observed.map(({ payload }) =>
          Option.map(decodeTick(payload), ({ tick }) => tick.scheduledAt),
        ),
        [Option.some("2026-08-31T10:00:00.000Z"), Option.some("2026-08-31T10:01:00.000Z")],
      );
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("evaluates a loop that the subscriptions gain without waiting for the sleep", () =>
    Effect.gen(function* () {
      const { run } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:30.000Z"));
      const current = yield* Ref.make(subscribed([]));
      const reloaded = yield* Deferred.make<void>();
      const context: SourceContext = {
        subscriptions: Ref.get(current),
        changed: Deferred.await(reloaded),
        intake: recordingIntake(observed),
      };

      const fiber = yield* Effect.forkChild(run(context));
      yield* TestClock.adjust("1 second");
      assert.strictEqual(observed.length, 0);
      yield* Ref.set(current, subscribed([scheduleLoop("* * * * *")]));
      yield* Deferred.succeed(reloaded, undefined);
      yield* awaitObserved(observed, 1);

      assert.deepStrictEqual(ticks(observed), [
        {
          scheduledAt: "2026-08-31T10:00:00.000Z",
          scheduledAtLocal: "2026-08-31T10:00:00.000+00:00[UTC]",
          cron: "* * * * *",
          tz: "UTC",
        },
      ]);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("reports a repository whose tick the core couldn't take, and ticks the others", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));
      const loop = scheduleLoop("0 0 1 1 *", {
        repositories: ["basaltbytes/failing", "basaltbytes/healthy"],
      });
      const intake = recordingIntake(observed, ({ repository }) =>
        Option.getOrThrow(repository) === "basaltbytes/failing" ? "fail" : "submit",
      );

      const cycle = yield* tick(subscribed([loop]), intake);

      assert.strictEqual(cycle.fanout, 2);
      assert.strictEqual(cycle.submissions.length, 1);
      assert.strictEqual(cycle.failures.length, 1);
      const [failure] = cycle.failures;
      assert(failure !== undefined && failure._tag === "ScheduleTickFailure");
      assert.strictEqual(failure.repository, "basaltbytes/failing");
      assert.strictEqual(failure.errorTag, "PluginError");
      const reported = yield* (yield* TestHost).failures;
      assert.deepStrictEqual(
        reported.at(-1)?.map(({ key, code }) => [key, code]),
        [["tick:scheduled-maintenance:basaltbytes/failing", "schedule.tick_failed"]],
      );

      // The failed loop isn't remembered as fired, so the next cycle hands its tick again.
      const retried = yield* tick(subscribed([loop]), intake);
      assert.strictEqual(retried.fanout, 2);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("ticks again a loop that couldn't evaluate its tick", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));
      const broken = scheduleLoop("0 0 1 1 *", { name: "broken-prompt" });
      const healthy = scheduleLoop("0 0 1 1 *", { name: "healthy-prompt" });
      const intake = recordingIntake(observed, ({ loops }) =>
        Option.exists(loops, (names) => names.includes(broken.name))
          ? "evaluation-failure"
          : "submit",
      );

      const cycle = yield* tick(subscribed([broken, healthy]), intake);
      assert.strictEqual(cycle.submissions.length, 1);
      // The core reports the loop's failure itself.
      assert.deepStrictEqual(cycle.failures, []);

      const next = yield* tick(subscribed([broken, healthy]), intake);
      assert.strictEqual(next.fanout, 1);
      assert.strictEqual(next.alreadyFired, 1);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("fires a cron minute in a DST spring-forward gap at the instant after the gap", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      // Warsaw skips 02:00-03:00 local on 2026-03-29 (01:00Z), so 02:30 that day resolves to
      // 03:30+02:00 (01:30Z).
      yield* TestClock.setTime(Date.parse("2026-03-29T01:31:00.000Z"));

      const cycle = yield* tick(
        subscribed([scheduleLoop("30 2 * * *", { tz: "Europe/Warsaw" })]),
        recordingIntake(observed),
      );

      assert.deepStrictEqual(cycle.failures, []);
      assert(Option.isSome(cycle.nextTickAt));
      assert.deepStrictEqual(ticks(observed), [
        {
          scheduledAt: "2026-03-29T01:30:00.000Z",
          scheduledAtLocal: "2026-03-29T03:30:00.000+02:00[Europe/Warsaw]",
          cron: "30 2 * * *",
          tz: "Europe/Warsaw",
        },
      ]);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("fires a repeated local time at both instants across a DST fall-back", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      // Warsaw repeats 02:00-03:00 local on 2026-10-25, first at +02:00 and again at +01:00.
      const subscriptions = subscribed([scheduleLoop("30 2 * * *", { tz: "Europe/Warsaw" })]);
      yield* TestClock.setTime(Date.parse("2026-10-25T00:31:00.000Z"));

      const first = yield* tick(subscriptions, recordingIntake(observed));
      assert.deepStrictEqual(
        Option.map(first.nextTickAt, DateTime.formatIso),
        Option.some("2026-10-25T01:30:00.000Z"),
      );
      yield* TestClock.adjust("60 minutes");
      const second = yield* tick(subscriptions, recordingIntake(observed));
      assert.strictEqual(second.submissions.length, 1);
      assert.strictEqual(second.alreadyFired, 0);

      assert.deepStrictEqual(ticks(observed), [
        {
          scheduledAt: "2026-10-25T00:30:00.000Z",
          scheduledAtLocal: "2026-10-25T02:30:00.000+02:00[Europe/Warsaw]",
          cron: "30 2 * * *",
          tz: "Europe/Warsaw",
        },
        {
          scheduledAt: "2026-10-25T01:30:00.000Z",
          scheduledAtLocal: "2026-10-25T02:30:00.000+01:00[Europe/Warsaw]",
          cron: "30 2 * * *",
          tz: "Europe/Warsaw",
        },
      ]);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("keeps evaluating other schedules when a cron expression matches no date", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-03-29T01:30:00.000Z"));
      // February 30 is a valid five-field expression, but Cron.prev and Cron.next throw because
      // no date matches it. The cycle fails only this schedule.
      const never = scheduleLoop("0 0 30 2 *", { tz: "Europe/Warsaw" });
      const minutely = scheduleLoop("* * * * *", { name: "minutely" });

      const cycle = yield* tick(subscribed([never, minutely]), recordingIntake(observed));

      assert.strictEqual(cycle.submissions.length, 1);
      assert.strictEqual(cycle.failures.length, 1);
      const [failure] = cycle.failures;
      assert(failure !== undefined && failure._tag === "ScheduleCronFailure");
      assert.strictEqual(failure.loop, "scheduled-maintenance");
      assert.strictEqual(failure.cron, "0 0 30 2 *");
      assert.strictEqual(failure.tz, "Europe/Warsaw");
      assert.deepStrictEqual(
        observed.map(({ loops }) => loops),
        [Option.some([minutely.name])],
      );
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("has no next tick when no schedule has a computable boundary", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      yield* TestClock.setTime(Date.parse("2026-03-29T01:30:00.000Z"));

      const cycle = yield* tick(subscribed([scheduleLoop("0 0 30 2 *")]), recordingIntake([]));

      assert.strictEqual(cycle.fanout, 0);
      assert.strictEqual(cycle.failures.length, 1);
      assert(Option.isNone(cycle.nextTickAt));
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("fires a coarser schedule once, not on every finer-grained cycle", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      const minutely = scheduleLoop("* * * * *", { name: "minutely" });
      const daily = scheduleLoop("0 9 * * *", { name: "daily" });
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));
      const loopsObserved = () => observed.map(({ loops }) => String(Option.getOrThrow(loops)[0]));

      const first = yield* tick(subscribed([minutely, daily]), recordingIntake(observed));
      assert.strictEqual(first.submissions.length, 2);
      assert.strictEqual(first.alreadyFired, 0);

      yield* TestClock.adjust("60 seconds");
      const second = yield* tick(subscribed([minutely, daily]), recordingIntake(observed));
      // The daily loop's 09:00 tick already fired: no duplicate observation, and the cycle
      // reports it.
      assert.strictEqual(second.submissions.length, 1);
      assert.strictEqual(second.alreadyFired, 1);
      assert.deepStrictEqual(loopsObserved(), ["minutely", "daily", "minutely"]);

      // A trigger change that moves the daily boundary earlier forgets its fired tick, as a
      // restart does, so the moved schedule's latest tick fires.
      yield* TestClock.adjust("60 seconds");
      const moved = scheduleLoop("30 8 * * *", { name: "daily" });
      const third = yield* tick(subscribed([minutely, moved]), recordingIntake(observed));
      assert.strictEqual(third.alreadyFired, 0);
      assert.deepStrictEqual(loopsObserved(), [
        "minutely",
        "daily",
        "minutely",
        "minutely",
        "daily",
      ]);
    }).pipe(Effect.provide(scheduleHost)),
  );

  it.effect("leaves out a loop on another stream and one whose settings don't decode", () =>
    Effect.gen(function* () {
      const { tick } = yield* scheduleTicks;
      const observed: Array<Observation> = [];
      yield* TestClock.setTime(Date.parse("2026-08-31T10:00:00.000Z"));
      const valid = scheduleLoop("* * * * *", { name: "valid" });

      const cycle = yield* tick(
        subscribed([
          { ...scheduleLoop("* * * * *", { name: "invalid" }), settings: {} },
          {
            ...scheduleLoop("* * * * *", { name: "issues" }),
            stream: StreamName.make("github.issue"),
          },
          valid,
        ]),
        recordingIntake(observed),
      );

      assert.strictEqual(cycle.loops, 1);
      assert.deepStrictEqual(
        observed.map(({ loops }) => loops),
        [Option.some([valid.name])],
      );
    }).pipe(Effect.provide(scheduleHost)),
  );
});
