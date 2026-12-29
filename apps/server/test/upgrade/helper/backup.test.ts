// @module-tag timing
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper backup (requires GNU tools and flock)", () => {
  it.each([
    "low-space",
    "external-low-space",
    "external-instance-low-space",
    "invalid-retention",
  ] as const)(
    "records a failure without stopping or replacing the server: %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain(
        scenario === "invalid-retention" ? "BACKUP_KEEP" : "space",
      );
      if (scenario !== "invalid-retention") {
        expect(result.output).toContain(`required_bytes=${result.databaseBytes * 2}`);
      }
      if (scenario === "low-space") expect(result.record.reason).toContain(".usine/upgrade");
      if (scenario === "external-low-space") {
        expect(result.record.reason).toContain('external backup "folder"');
      }
      if (scenario === "external-instance-low-space") {
        expect(result.record.reason).toContain(".usine/upgrade");
      }
      expect(result.retained).toEqual([]);
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands).not.toContain("stop");
      expect(result.commands).not.toContain("install");
      expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
      expect(result.durable).toEqual([{ value: "before" }]);
    },
  );

  it(
    "invokes USINE_UPGRADE_BACKUP_HOOK after recording good, and prunes older local backups",
    slowCli,
    () => {
      const result = run("backup-hook");
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("good");
      expect(result.hookLog).toBe(
        `${result.current}|1.0.0|2.0.0|@usine/server@2.0.0|{"previous":"1.0.0","target":"2.0.0","status":"good"}`,
      );
      expect(result.commands).toContain("curl http://127.0.0.1:7331/api/ready");
      expect(result.output).toContain("upgrade backup-hook ");
      expect(result.output).toContain("status=complete");
      expect(result.retained).toEqual([result.current]);
    },
  );

  it.each(["failed-backup-hook", "hung-backup-hook"] as const)(
    "keeps a healthy upgrade when USINE_UPGRADE_BACKUP_HOOK fails or hangs: %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("good");
      expect(result.running).toBe("@usine/server@2.0.0");
      expect(result.output).toContain("upgrade backup-hook ");
      expect(result.output).toContain("status=failed; check the upgrade service output");
      expect(result.retained).toEqual([result.current]);
      if (scenario === "hung-backup-hook") {
        expect(result.commands).toContain("timeout -k 30s 15m ");
      }
    },
  );

  it("does not invoke USINE_UPGRADE_BACKUP_HOOK when an upgrade rolls back", slowCli, () => {
    const result = run("rollback-backup-hook");
    expect(result.failed, result.output).toBe(false);
    expect(result.record.status).toBe("rolled-back");
    expect(result.hookLog).toBeUndefined();
    expect(result.running).toBe("@usine/server@1.0.0");
  });

  it.each(["invalid-backup-hook", "missing-backup-hook", "non-executable-backup-hook"] as const)(
    "rejects a misconfigured USINE_UPGRADE_BACKUP_HOOK before stopping the server: %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain("USINE_UPGRADE_BACKUP_HOOK");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands).not.toContain("stop");
    },
  );

  it("keeps migrated data and a private backup after a successful upgrade", slowCli, () => {
    const result = run("migrated-good");
    expect(result.failed, result.output).toBe(false);
    expect(result.record.status).toBe("good");
    expect(result.configuration).toContainEqual({ kind: "binding", value: "new" });
    expect(result.durable).toEqual([{ value: "before" }]);
    expect(result.snapshot?.configuration).toEqual([{ kind: "settings", value: "before" }]);
  });

  it("leaves the running version untouched when a database backup fails", slowCli, () => {
    const result = run("bad-backup");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toContain("back up");
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.commands).not.toContain("stop");
    expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
  });
});
