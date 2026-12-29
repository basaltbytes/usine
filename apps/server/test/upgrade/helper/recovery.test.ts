// @module-tag timing
import { hasUpgradeTools, run, secondsWaited, slowCli } from "../helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper recovery (requires GNU tools and flock)", () => {
  it("leaves the target marked as unaccepted when it is killed before a result", slowCli, () => {
    const result = run("killed-after-install");
    expect(result.failed, result.output).toBe(true);
    expect(result.record.status).toBe("installing");
    expect(result.unaccepted).toBe("2.0.0");
    expect(result.running).toBe("@usine/server@2.0.0");
  });

  it(
    "starts the previous version when it is killed between the stop and the start",
    slowCli,
    () => {
      const result = run("killed-after-stop");
      expect(result.failed, result.output).toBe(true);
      expect(result.record.status).toBe("installing");
      expect(result.stopPost.output).toContain("action=start");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
    },
  );

  it(
    "restores the database before the previous version starts when it is killed in a rollback",
    slowCli,
    () => {
      const result = run("killed-rollback-install");
      expect(result.failed, result.output).toBe(true);
      expect(result.migrated).toBe(true);
      expect(result.running, result.stopPost.output).toBe("@usine/server@1.0.0");
      expect(result.previousStarts).toEqual(["settings"]);
      expect(result.stopPost.failed).toBe(false);
    },
  );

  it("recovers once a process of the killed helper releases the lock", slowCli, () => {
    const result = run("killed-rollback-held-lock");
    expect(result.failed, result.output).toBe(true);
    expect(result.lockProbe, "another process holds the lock when the recovery starts").toBe("1");
    expect(result.stopPost.output).toContain("action=start reason=helper-stopped");
    expect(result.previousStarts).toEqual(["settings"]);
    expect(result.running).toBe("@usine/server@1.0.0");
  });

  it(
    "stops a rejected version that still runs before it restores the database under it",
    slowCli,
    () => {
      const result = run("killed-rollback-stop");
      expect(result.record.status, result.stopPost.output).toBe("installing");
      expect(result.running).toBe("@usine/server@2.0.0");
      expect(result.unaccepted).toBe("2.0.0");
      // The second start migrated the restored database again.
      expect(result.configuration).toEqual([
        { kind: "binding", value: "new" },
        { kind: "settings", value: "before" },
      ]);
      expect(result.stopPost.output).toContain("upgrade restore previous=1.0.0 status=complete");
    },
  );

  it(
    "restores no second time over what the previous version wrote after a rollback",
    slowCli,
    () => {
      const result = run("killed-after-rollback");
      expect(result.failed, result.output).toBe(true);
      expect(result.migrated).toBe(true);
      expect(result.record.status).toBe("installing");
      expect(result.stopPost.failed, result.stopPost.output).toBe(false);
      expect(result.previousStarts).toEqual(["settings"]);
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.configuration).toEqual([
        { kind: "settings", value: "before" },
        { kind: "settings", value: "written after the rollback" },
      ]);
    },
  );

  it.each([
    {
      scenario: "killed-rollback-unconfirmed-stop",
      reason: "The rollback was interrupted, and systemd didn't confirm that the server stopped.",
    },
    { scenario: "killed-rollback-missing-copy", reason: "could not restore the databases" },
  ] as const)(
    "starts nothing on the rejected version's database and says how to recover: $scenario",
    slowCli,
    ({ scenario, reason }) => {
      const result = run(scenario);
      expect(result.migrated).toBe(true);
      expect(result.stopPost.failed, result.stopPost.output).toBe(true);
      expect(result.previousStarts).toEqual([]);
      expect(result.running).toBe("");
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain(reason);
      expect(result.record.reason).toContain(`restore the backup in ${result.current}`);
      expect(result.stopPost.output).toContain(`restore the backup in ${result.current}`);
      expect(result.unaccepted, "a start of the rejected version still waits").toBe("2.0.0");
      // TimeoutStopSec is 300 seconds. Up to 30 seconds for the lock, and a minute each for the stop and
      // the signal, leave time to restore.
      expect(secondsWaited(result.stopPost.commands)).toBeLessThanOrEqual(130);
    },
  );

  it("asks for a manual start when systemd refuses the start after a restore", slowCli, () => {
    const result = run("killed-rollback-refused-start");
    expect(result.stopPost.failed).toBe(true);
    expect(result.stopPost.output).toContain("status=failed; start usine.service manually");
    expect(result.running).toBe("");
    expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
  });

  it("does nothing while another process keeps the lock for longer than the wait", slowCli, () => {
    const result = run("locked");
    expect(result.failed, result.output).toBe(false);
    expect(result.record.status).toBe("installing");
    expect(result.lockRequest, "the recovery still waits for the lock after 0.2 seconds").toBe(
      "124",
    );
    expect(result.commands).toBe("");
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.stopPost.failed).toBe(false);
    expect(result.stopPost.output).toBe(
      "upgrade recover unit=usine.service previous=1.0.0 target=2.0.0 action=none reason=lock-held\n",
    );
  });

  it("fails without touching the server when flock itself fails", slowCli, () => {
    const result = run("broken-lock");
    expect(result.failed).toBe(true);
    expect(result.stopPost.failed).toBe(true);
    expect(result.stopPost.output).toContain("reason=lock-failed exit_status=69");
    expect(result.commands).toBe("");
    expect(result.running).toBe("@usine/server@1.0.0");
  });
});
