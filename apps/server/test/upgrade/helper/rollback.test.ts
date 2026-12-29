// @module-tag timing
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper rollback (requires GNU tools and flock)", () => {
  it("keeps the mark of a rejected version that a rollback can't stop", slowCli, () => {
    const result = run("refused-rollback-stop");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toContain("Stop it manually");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.unaccepted, "a restart after a crash still waits").toBe("2.0.0");
  });

  it.each(["bad-install"] as const)(
    "reinstalls and starts the previous version after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(false);
      assert(result.record.status === "rolled-back");
      expect(result.record.reason).not.toBe("");
      expect(result.record.failureStage).toBe(
        scenario === "bad-install" ? "install" : "health-check",
      );
      expect(
        result.commands.split(`--prefix ${result.prefix} @usine/server@2.0.0`).length - 1,
      ).toBe(1);
      expect(result.commands).not.toContain("sleep 60");
      expect(result.commands).toContain("@usine/server@1.0.0");
      expect(result.running).toBe("@usine/server@1.0.0");
    },
  );

  it(
    "records a failed rollback and leaves the previous version in the recovery record",
    slowCli,
    () => {
      const result = run("bad-rollback");
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.previous).toBe("1.0.0");
      expect(result.record.reason).not.toContain("reinstall the previous version");
      expect(result.running).toBe("");
    },
  );

  it(
    "restarts the unchanged previous version after a failed target install without reinstalling",
    slowCli,
    () => {
      const result = run("unchanged-install");
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe("The package could not be installed.");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands).not.toContain("@usine/server@1.0.0");
    },
  );

  it(
    "starts the previous version when the rollback install fails with that version on disk",
    slowCli,
    () => {
      const result = run("previous-rollback");
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe(
        "The new server did not become ready within three minutes.",
      );
      expect(result.commands).toContain("@usine/server@1.0.0");
      expect(result.running).toBe("@usine/server@1.0.0");
    },
  );

  it(
    "reports recovery failure when the unchanged previous version fails its health check",
    slowCli,
    () => {
      const result = run("unchanged-unhealthy");
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe("Rollback failed. Check the upgrade service output.");
      expect(result.running).toBe("");
    },
  );

  it.each(["missing-rollback"] as const)(
    "requests a manual reinstall when neither known version can be identified after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain("reinstall the previous version");
      expect(result.running).toBe("");
    },
  );

  it.each([
    { scenario: "good", status: "good" },
    { scenario: "bad-api", status: "rolled-back" },
    { scenario: "bad-rollback", status: "failed" },
  ] as const)("removes the mark once it records $status", slowCli, ({ scenario, status }) => {
    const result = run(scenario);
    expect(result.record.status).toBe(status);
    expect(result.unaccepted, "a later start of the target is the operator's").toBeUndefined();
  });
});
