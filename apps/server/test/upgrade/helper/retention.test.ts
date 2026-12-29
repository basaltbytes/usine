// @module-tag timing
import { hasUpgradeTools, helperTimeoutMs, run, slowCli } from "../helper-fixture.ts";

import { describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper retention (requires GNU tools and flock)", () => {
  it.each(["retention", "external-retention"] as const)(
    "keeps the newest backups after four successful upgrades: %s",
    { timeout: 4 * helperTimeoutMs + 10_000 },
    (scenario) => {
      const result = run(scenario);
      expect(result.record.status).toBe("good");
      expect([...result.retained].sort()).toEqual(
        result.created.slice(scenario === "retention" ? -3 : -2).sort(),
      );
      expect(result.operatorFiles).toBe(true);
      expect(result.notes).toBe(true);
      expect(result.snapshot?.mode).toBe(0o600);
    },
  );

  it("records a healthy upgrade when an old backup cannot be removed", slowCli, () => {
    const result = run("failed-prune");
    expect(result.failed).toBe(false);
    expect(result.record.status).toBe("good");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.retained).toHaveLength(4);
    expect(result.retained).toContain(result.current);
    expect(result.output).toContain("status=failed; check the upgrade service output");
  });

  it("retains every backup when an upgrade rolls back", slowCli, () => {
    const result = run("failed-retention");
    expect(result.record.status).toBe("rolled-back");
    expect(result.retained).toHaveLength(4);
    expect(result.retained).toContain(result.current);
  });

  it("keeps the current backup even when older backups have future timestamps", slowCli, () => {
    const result = run("clock-skew-retention");
    expect(result.record.status).toBe("good");
    expect(result.retained).toHaveLength(3);
    expect(result.retained).toContain(result.current);
    expect(result.retained.some((path) => path.endsWith("backup.old00000"))).toBe(false);
  });
});
