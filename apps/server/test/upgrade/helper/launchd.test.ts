// @module-tag timing
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper launchd (requires GNU tools and flock)", () => {
  it("starts the previous version when launchd doesn't confirm the stop", slowCli, () => {
    const result = run("unconfirmed-stop", "normal", "launchd");
    assert(result.record.status === "failed");
    expect(result.record.reason).toBe(
      "Could not stop the server. The previous version runs again and no package was changed. Check the upgrade service output.",
    );
    expect(result.running).toBe("@usine/server@1.0.0");
  });

  it.each(["bootout-36", "bootout-124", "bootout-exceeded"] as const)(
    "copies the database only once the launchd server exited: %s",
    slowCli,
    (shutdown) => {
      const result = run("good", shutdown, "launchd");
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("good");
      expect(result.commands).toContain("final backup while server=exited");
      const stopped = result.commands.slice(
        result.commands.indexOf("launchctl bootout"),
        result.commands.indexOf("final backup"),
      );
      const waited = stopped.split("sleep 1\n").length - 1;
      if (shutdown === "bootout-exceeded") {
        expect(waited, "the handover gets its whole time").toBeGreaterThanOrEqual(390);
        expect(result.output).toContain("reason=handover-exceeded limit_seconds=390");
      } else {
        expect(waited).toBeGreaterThanOrEqual(5);
        expect(result.output).not.toContain("handover-exceeded");
      }
    },
  );

  it.each([
    "good",
    "migrated-startup-exit",
    "migrated-startup-signal",
    "migrated-startup-failure",
    "bad-stop",
  ] as const)(
    "runs launchd upgrade and recovery through the independent helper: %s",
    slowCli,
    (scenario) => {
      const result = run(scenario, "normal", "launchd");
      expect(result.commands).toContain("launchctl bootout gui/501/dev.usine");
      if (scenario === "bad-stop") {
        expect(result.failed).toBe(true);
        assert(result.record.status === "failed");
        expect(result.record.reason).toContain("The previous version runs again");
        expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
        return;
      }
      expect(result.failed, result.output).toBe(false);
      expect(result.commands).toContain("launchctl bootstrap");
      expect(result.commands).toContain("launchctl kickstart");
      expect(result.commands).not.toContain("show --property=ExecMain");
      if (scenario === "migrated-startup-exit" || scenario === "migrated-startup-signal") {
        assert(result.record.status === "rolled-back");
        expect(result.record.reason).toBe(
          scenario === "migrated-startup-signal"
            ? "The server service stopped during its health check (state=inactive, signal=Terminated: 15)."
            : "The server service stopped during its health check (state=inactive, exit status=1).",
        );
      }
      if (scenario === "migrated-startup-failure") {
        assert(result.record.status === "rolled-back");
        expect(result.record.reason).toContain("could not be started (launchctl exit status=1)");
      }
      expect(result.record.status).toBe(scenario === "good" ? "good" : "rolled-back");
      expect(result.running).toBe(
        scenario === "good" ? "@usine/server@2.0.0" : "@usine/server@1.0.0",
      );
      expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
      expect(result.durable).toEqual([{ value: "before" }]);
    },
  );
});
