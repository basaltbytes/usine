// @module-tag timing
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper install (requires GNU tools and flock)", () => {
  it.each([
    "migrated-startup-exit",
    "migrated-startup-signal",
    "migrated-startup-deadline",
  ] as const)(
    "restores the package and the runtime database when the version answers but readiness fails: %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed, result.output).toBe(false);
      expect(result.migrated).toBe(true);
      assert(result.record.status === "rolled-back");
      expect(result.record.failureStage).toBe("health-check");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
      expect(result.durable).toEqual([{ value: "before" }]);
      expect(result.output).toContain(
        scenario === "migrated-startup-deadline"
          ? "reason=deadline-exceeded"
          : "reason=service-stopped",
      );
      if (scenario === "migrated-startup-deadline") {
        expect(result.record.reason).toBe(
          "The new server did not become ready within three minutes.",
        );
        const elapsed = Number(
          result.output.match(/reason=deadline-exceeded elapsed_seconds=(\d+)/u)?.[1],
        );
        expect(elapsed).toBeGreaterThanOrEqual(180);
        expect(elapsed).toBeLessThan(183);
      } else {
        expect(result.record.reason).toBe(
          scenario === "migrated-startup-signal"
            ? "The server service stopped during its health check (state=failed, signal=15)."
            : "The server service stopped during its health check (state=failed, exit status=1).",
        );
      }
    },
  );

  it.each([
    { scenario: "migrated-startup-failure", status: 1 },
    { scenario: "hung-start", status: 124 },
  ] as const)(
    "records a start failure separately from a readiness deadline: $scenario",
    slowCli,
    ({ scenario, status }) => {
      const result = run(scenario);
      expect(result.failed, result.output).toBe(false);
      assert(result.record.status === "rolled-back");
      expect(result.record.failureStage).toBe("health-check");
      expect(result.record.reason).toContain(
        `could not be started (systemctl exit status=${status})`,
      );
      expect(result.running).toBe("@usine/server@1.0.0");
    },
  );

  it("waits for recovery after the target version answers before recording good", slowCli, () => {
    const result = run("migrated-startup-wait");
    expect(result.failed, result.output).toBe(false);
    expect(result.record.status).toBe("good");
    expect(result.commands).toContain("sleep 3");
    expect(result.configuration).toContainEqual({ kind: "binding", value: "new" });
    expect(result.durable).toEqual([{ value: "before" }]);
  });

  it("waits for 180 elapsed seconds when health requests fail immediately", slowCli, () => {
    const result = run("bad-api");
    expect(result.failed, result.output).toBe(false);
    const elapsed = Number(
      result.output.match(/reason=deadline-exceeded elapsed_seconds=(\d+)/u)?.[1],
    );
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(183);
    const retryDelays = (result.commands.match(/^sleep \d+$/gmu) ?? []).map((line) =>
      Number(line.slice(6)),
    );
    expect(retryDelays.reduce((total, delay) => total + delay, 0)).toBeGreaterThan(160);
    expect(result.record.status).toBe("rolled-back");
    expect(result.unaccepted, "a later start of the target is the operator's").toBeUndefined();
  });

  it(
    "marks a version good only after startup recovery finishes, using the original npm prefix",
    slowCli,
    () => {
      const result = run("good");
      expect(result.failed).toBe(false);
      expect(result.record.status).toBe("good");
      expect(result.commands).toContain(
        `install --global --prefix ${result.prefix} @usine/server@2.0.0`,
      );
      expect(result.commands).not.toContain("--property=MainPID");
      expect(result.commands).not.toContain("@usine/server@1.0.0");
      expect(
        result.commands.match(/^start .*/gmu),
        "ExecStopPost doesn't start the server after a recorded result",
      ).toEqual(["start usine.service"]);
      expect(result.unaccepted, "a later start of the target is the operator's").toBeUndefined();
    },
  );

  it("installs nothing when it can't save the plan of a rollback", slowCli, () => {
    const result = run("unsaved-plan");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toBe(
      "Could not save how to recover the server. The previous version runs again and no package was changed. Check the upgrade service output.",
    );
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.unaccepted).toBeUndefined();
    expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
  });

  it.each(["transient-target", "transient-404"] as const)(
    "retries the download for %s while the server runs, then installs from the cache",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(false);
      expect(result.record.status).toBe("good");
      const stop = result.commands.indexOf("stop --no-block");
      const beforeStop = result.commands.slice(0, stop);
      const stopped = result.commands.slice(stop, result.commands.indexOf("start usine.service"));
      expect(beforeStop.match(/\/download @usine\/server@2\.0\.0/gu)).toHaveLength(3);
      expect(beforeStop.match(/sleep 60/gu)).toHaveLength(2);
      expect(stopped.match(/@usine\/server@2\.0\.0.*/gu)).toEqual([
        "@usine/server@2.0.0 --prefer-offline --no-audit",
      ]);
      expect(stopped).not.toContain("sleep 60");
      expect(result.output.match(/^upgrade download retry /gmu)).toHaveLength(2);
      expect(result.commands).not.toContain("@usine/server@1.0.0");
    },
  );

  it(
    "records a failed upgrade without stopping the server when the download never succeeds",
    slowCli,
    () => {
      const result = run("missing-404");
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toBe(
        "Could not download the target version; the server and packages were not changed. Check the upgrade service output.",
      );
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands.match(/\/download @usine\/server@2\.0\.0/gu)).toHaveLength(3);
      expect(result.output.match(/^upgrade download retry /gmu)).toHaveLength(2);
      expect(result.commands).not.toContain("stop");
      expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
      expect(result.retained).toEqual([]);
    },
  );
});
