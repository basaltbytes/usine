// @module-tag timing
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { RunEngine } from "@usine/engine/engine";
import { Context, Effect, FileSystem, Layer, Option, Path, Result } from "effect";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  committedBeforeCrash,
  engineLayer,
  slottedExecutor,
  submission,
  waitFor,
} from "../../../../packages/engine/test/support.ts";
import { hasUpgradeTools, helperTimeoutMs, run, secondsWaited } from "./helper-fixture.ts";

import { assert, describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper (requires GNU tools and flock)", () => {
  const slowCli = { timeout: 30_000 };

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

  it("records a healthy upgrade when an old backup cannot be removed", slowCli, () => {
    const result = run("failed-prune");
    expect(result.failed).toBe(false);
    expect(result.record.status).toBe("good");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.retained).toHaveLength(4);
    expect(result.retained).toContain(result.current);
    expect(result.output).toContain("status=failed; check the upgrade service output");
  });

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

  it(
    "rolls back to the state that the attempts had when the previous server stopped",
    slowCli,
    () => {
      const result = run("open-attempts");
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("rolled-back");
      expect(result.attempts).toEqual([
        { run: 1, state: "finished" },
        { run: 2, state: "running" },
      ]);
      expect(result.transcript).toEqual([
        { run: 1, entry: "started" },
        { run: 2, entry: "started" },
        { run: 1, entry: "last words" },
        { run: 2, entry: "command started" },
      ]);
      expect(result.resumed).toEqual(["2"]);
    },
  );

  it.live(
    "restores a journal from which the previous engine runs only the unfinished attempt",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const folder = yield* fileSystem.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
        });
        const directory = InstanceDirectory.make(folder);
        const worker = WorkerName.make("local");
        const finished = RunId.make("finished");
        const open = RunId.make("open");
        yield* committedBeforeCrash(directory, (store) =>
          Effect.gen(function* () {
            yield* store.recordAndClaim(submission({ number: 1, item: "finished" }), finished);
            const started = yield* store.beginAttempt(finished, worker, "local", Option.none());
            assert(started._tag === "AttemptStarted");
            yield* store.finishAttempt(
              started.execution.attempt,
              Result.succeed(StepResult.make({ message: "before the upgrade", facts: [] })),
              "UnlessUnmatched",
              {
                picked: Option.none(),
                greenLabels: {
                  inherited: [],
                  inheritedMissing: Option.none(),
                  loop: Option.none(),
                },
              },
            );
            yield* store.recordAndClaim(submission({ number: 2, item: "open" }), open);
            yield* store.beginAttempt(open, worker, "local", Option.none());
          }),
        );
        const journal = path.join(directory, ".usine", "runtime.sqlite");
        const result = run("engine-journal", "normal", "systemd", Option.some(journal));
        expect(result.record.status, result.output).toBe("rolled-back");

        const { executor } = yield* slottedExecutor([
          Effect.succeed(StepResult.make({ message: "after the rollback", facts: [] })),
        ]);
        const services = yield* Layer.build(engineLayer(directory, executor));
        const engine = Context.get(services, RunEngine);
        const resumed = yield* waitFor(
          engine,
          open,
          ({ run: { state } }) => state._tag === "Succeeded",
        );
        expect(resumed.attempts).toHaveLength(2);
        const untouched = yield* engine.inspect(finished);
        expect(untouched.run.state._tag).toBe("Succeeded");
        expect(untouched.attempts).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
    slowCli,
  );

  it("starts the previous version again when the copy after the stop fails", slowCli, () => {
    const result = run("bad-final-backup");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toContain("The previous version runs again");
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.commands).not.toContain(`--prefix ${result.prefix} `);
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

  it.each(["migrated-api", "migrated-external"] as const)(
    "restores the previous runtime store and leaves durable.sqlite unchanged after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.migrated).toBe(true);
      expect(result.failed, result.output).toBe(false);
      expect(result.record.status).toBe("rolled-back");
      expect(result.running).toBe("@usine/server@1.0.0");
      expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
      expect(result.durable).toEqual([{ value: "before" }]);
      expect(result.snapshot).toEqual({
        mode: 0o600,
        configuration: [{ kind: "settings", value: "before" }],
      });
    },
  );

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

  it.each(["missing-backup"] as const)(
    "leaves the service stopped with a database recovery error after %s",
    slowCli,
    (scenario) => {
      const result = run(scenario);
      expect(result.failed).toBe(true);
      assert(result.record.status === "failed");
      expect(result.record.reason).toContain("restore the databases");
      expect(result.running).toBe("");
    },
  );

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
    },
  );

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
    },
  );

  it("records the manual steps before systemd ends a recovery that gets no answer", slowCli, () => {
    const result = run("killed-rollback-unconfirmed-stop");
    assert(result.record.status === "failed");
    // TimeoutStopSec is 300 seconds. Up to 30 seconds for the lock, and a minute each for the stop and
    // the signal, leave time to restore.
    expect(secondsWaited(result.stopPost.commands)).toBeLessThanOrEqual(130);
  });

  it.each([
    { scenario: "unsaved-rollback", recorded: true },
    { scenario: "unsaved-unrecorded-rollback", recorded: false },
  ] as const)(
    "starts nothing when it can't save which backup to restore: $scenario",
    slowCli,
    ({ scenario, recorded }) => {
      const result = run(scenario);
      const steps = `Rollback failed: could not save which backup to restore. No version was started. Stop usine.service if it still runs, reinstall version 1.0.0, restore the backup in ${result.current}, and start usine.service.`;
      expect(result.failed).toBe(true);
      expect(result.migrated).toBe(true);
      expect(result.previousStarts).toEqual([]);
      expect(result.running, result.stopPost.output).toBe("");
      expect(result.stopPost.commands).toBe("");
      expect(result.commands).not.toContain("@usine/server@1.0.0");
      expect(result.output, "the service output has the steps").toContain(steps);
      if (recorded) {
        assert(result.record.status === "failed");
        expect(result.record.reason).toBe(steps);
      } else {
        expect(result.record.status).toBe("installing");
      }
      expect(result.unaccepted).toBe("2.0.0");
    },
  );

  it("keeps the mark of a rejected version that a rollback can't stop", slowCli, () => {
    const result = run("refused-rollback-stop");
    expect(result.failed).toBe(true);
    assert(result.record.status === "failed");
    expect(result.record.reason).toContain("Stop it manually");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.unaccepted, "a restart after a crash still waits").toBe("2.0.0");
  });

  it("finishes a rollback on a disk that filled up after the installation", slowCli, () => {
    const result = run("full-disk-rollback");
    expect(result.migrated).toBe(true);
    expect(result.record.status, result.output).toBe("installing");
    expect(result.output).toContain("status=rolled-back action=not-saved");
    expect(result.previousStarts).toEqual(["settings"]);
    expect(result.running).toBe("@usine/server@1.0.0");
    expect(result.configuration).toEqual([{ kind: "settings", value: "before" }]);
  });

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

  it.each([
    { scenario: "good", status: "good" },
    { scenario: "bad-api", status: "rolled-back" },
    { scenario: "bad-rollback", status: "failed" },
  ] as const)("removes the mark once it records $status", slowCli, ({ scenario, status }) => {
    const result = run(scenario);
    expect(result.record.status).toBe(status);
    expect(result.unaccepted, "a later start of the target is the operator's").toBeUndefined();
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

  it("sends no further signal once systemd didn't name the process for a minute", slowCli, () => {
    const result = run("pid-fails", "exit-term");
    // 390 seconds of handover, then 60 seconds of questions.
    expect(secondsWaited(result.commands)).toBeLessThanOrEqual(450);
  });

  it("lets the server finish its handover when a question about its state fails", slowCli, () => {
    const result = run("query-fails-once");
    expect(result.failed, result.output).toBe(false);
    expect(result.output).toContain("reason=state-unavailable");
    expect(result.record.status).toBe("good");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.output).not.toContain("reason=handover-exceeded");
    expect(result.commands, "no signal cuts the handover short").not.toContain("MainPID");
  });

  it.each(["exit-term", "exit-kill"] as const)(
    "asks again for the process of a server that outlives its handover: %s",
    slowCli,
    (shutdown) => {
      const result = run("pid-fails-once", shutdown);
      expect(result.failed, result.output).toBe(false);
      expect(result.output).toContain("reason=pid-unavailable");
      expect(result.record.status).toBe("good");
    },
  );

  it("starts the previous version when launchd doesn't confirm the stop", slowCli, () => {
    const result = run("unconfirmed-stop", "normal", "launchd");
    assert(result.record.status === "failed");
    expect(result.record.reason).toBe(
      "Could not stop the server. The previous version runs again and no package was changed. Check the upgrade service output.",
    );
    expect(result.running).toBe("@usine/server@1.0.0");
  });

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

  it.each(["exit-term", "exit-kill"] as const)(
    "finishes upgrades and rollback when the server disappears before %s",
    slowCli,
    (shutdown) => {
      const upgraded = run("good", shutdown);
      expect(upgraded.failed).toBe(false);
      expect(upgraded.record.status).toBe("good");
      expect(upgraded.output).toContain("reason=handover-exceeded limit_seconds=390");
      const recovered = run("bad-api", shutdown);
      expect(recovered.failed).toBe(false);
      expect(recovered.record.status).toBe("rolled-back");
      expect(recovered.commands).toContain("@usine/server@1.0.0");
    },
  );

  it("does not install after failed signals when the unit remains deactivating", slowCli, () => {
    const result = run("good", "stuck");
    expect(result.failed).toBe(true);
    expect(result.record.status).toBe("failed");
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
