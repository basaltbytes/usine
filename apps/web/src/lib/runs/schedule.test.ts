import { Option } from "effect";
import { assert, describe, it } from "vitest";
import { scheduleLabel } from "~/lib/runs/schedule";

const label = (cron: string, tz = "Europe/Paris") =>
  Option.getOrNull(scheduleLabel({ tick: { cron, tz } }, "Europe/Paris"));

describe("scheduleLabel", () => {
  // Catches a schedule that reads as another one, such as Sundays for 7 or every 7 minutes.
  it("puts common cron expressions in words, and shows any other as written", () => {
    for (const [cron, expected] of [
      ["50 15 * * *", "Every day at 15:50"],
      ["5 9 * * 1-5", "Weekdays at 09:05"],
      ["0 9 * * MON-FRI", "Weekdays at 09:00"],
      ["50 15 * * 1", "Mondays at 15:50"],
      ["50 15 * * 7", "Sundays at 15:50"],
      ["50 15 * * sat", "Saturdays at 15:50"],
      ["50 * * * *", "Every hour at :50"],
      ["*/15 * * * *", "Every 15 minutes"],
      ["*/7 * * * *", "*/7 * * * *"],
      ["* * * * *", "* * * * *"],
      ["0 9 1 * *", "0 9 1 * *"],
      ["0 9,17 * * *", "0 9,17 * * *"],
      ["0 9 * * 1,3", "0 9 * * 1,3"],
      ["*/15 9 * * *", "*/15 9 * * *"],
    ] as const)
      assert.strictEqual(label(cron), expected);
  });

  it("names a time zone other than the viewer's", () => {
    assert.strictEqual(label("50 15 * * *", "UTC"), "Every day at 15:50 (UTC)");
    assert.strictEqual(
      Option.getOrNull(scheduleLabel({ tick: { cron: "50 15 * * *", tz: "Etc/UTC" } }, "UTC")),
      "Every day at 15:50",
    );
  });

  it("returns none for the event of an issue", () => {
    assert.isTrue(Option.isNone(scheduleLabel({ number: 31, title: "Fix it" })));
  });
});
