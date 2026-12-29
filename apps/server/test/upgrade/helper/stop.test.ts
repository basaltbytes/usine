// @module-tag timing
import { hasUpgradeTools, run, secondsWaited, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper stop (requires GNU tools and flock)", () => {
  it("starts the previous version again when the copy after the stop fails", slowCli, () => {
    const result = run("bad-final-backup");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toContain("The previous version runs again");
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
  });

  it.each([
    { scenario: "bad-stop", shutdown: "normal" },
    { scenario: "unconfirmed-stop", shutdown: "normal" },
    { scenario: "pid-fails", shutdown: "exit-term" },
  ] as const)(
    "starts the previous version and replaces no package when the stop fails: $scenario",
    slowCli,
    ({ scenario, shutdown }) => {
      const result = run(scenario, shutdown);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe(
        "Could not stop the server. The previous version runs again and no package was changed. Check the upgrade service output.",
      );
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands.trimEnd().split("\n").at(-1)).toBe("start usine.service");
      expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
    },
  );

  it.each(["systemd", "launchd"] as const)(
    "asks for a manual start when %s refuses to start the stopped server again",
    slowCli,
    (manager) => {
      const result = run("refused-restart", "normal", manager);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe(
        "Could not stop the server, and could not start it again. No package was changed. Start it manually and check the upgrade service output.",
      );
      expect(result.running).toBe("");
      expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
    },
  );

  it("does not install after failed signals when the unit remains deactivating", slowCli, () => {
    const result = run("good", "stuck");
    expect(result.failed).toBe(true);
    expect(result.record.status).toBe("failed");
    expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
  });

  it("sends no further signal once systemd didn't name the process for a minute", slowCli, () => {
    const result = run("pid-fails", "exit-term");
    // 390 seconds of handover, then 60 seconds of questions.
    expect(secondsWaited(result.commands)).toBeLessThanOrEqual(450);
  });
});
