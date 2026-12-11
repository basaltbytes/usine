import { assert, describe, it } from "@effect/vitest";
import { LoopName } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { checkFailureReport } from "@usine/plugin/host";
import { DateTime, Effect, Option } from "effect";
import { ScheduleCronFailure, ScheduleTickFailure } from "../src/cycle.ts";
import { scheduleCycleReports } from "../src/failures.ts";
import { schedulePlugin } from "../src/plugin.ts";

const loop = LoopName.make("nightly");
const repository = RepositoryName.make("acme/api");

describe("The schedule plugin's failures", () => {
  it.effect("render a cycle's failures from the schedule catalog", () =>
    Effect.gen(function* () {
      const reports = scheduleCycleReports({
        loops: 1,
        fanout: 1,
        submissions: [],
        skipped: 0,
        alreadyFired: 0,
        failures: [
          ScheduleCronFailure.make({ loop, cron: "0 0 30 2 *", tz: "UTC", message: "no date" }),
          ScheduleTickFailure.make({
            loop,
            repository,
            scheduledAt: DateTime.makeUnsafe("2026-12-10T00:00:00Z"),
            errorTag: "EnginePersistenceError",
            message: "database is locked",
          }),
        ],
        nextTickAt: Option.none(),
      });
      const rendered = yield* Effect.forEach(reports, (report) =>
        Effect.map(checkFailureReport(schedulePlugin.messages, report), (entry) => ({
          key: report.key,
          code: report.code,
          ...entry,
          loop: report.loop,
          repository: report.repository,
        })),
      );
      assert.deepStrictEqual(rendered, [
        {
          key: "cron:nightly",
          code: "schedule.cron_failed",
          title: "nightly: schedule not computed",
          message: "usine couldn't compute the times of 0 0 30 2 \\* in UTC: no date",
          loop: Option.some(loop),
          repository: Option.none(),
        },
        {
          key: "tick:nightly:acme/api",
          code: "schedule.tick_failed",
          title: "nightly: tick failed in acme/api",
          message: "database is locked",
          loop: Option.some(loop),
          repository: Option.some(repository),
        },
      ]);
    }),
  );
});
