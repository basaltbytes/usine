// @module-tag timing
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion } from "@usine/core/upgrade";
import { UpgradeRequest } from "@usine/api/upgrade";
import { Config, DateTime, Deferred, Effect, Exit, Option, Ref, Result, Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { assert, expect, it } from "@effect/vitest";
import { Port } from "../../src/cli.ts";
import { InstanceLaunch, InstanceRecord, ProcessId } from "../../src/instance/record.ts";
import { LaunchdService } from "../../src/instance/launchd.ts";
import { SystemdUnit } from "../../src/instance/systemd.ts";
import { makeUpgrades, UpgradeError } from "../../src/upgrade/control.ts";
import { type UpgradeAcceptance, upgradeHold } from "../../src/upgrade/hold.ts";
import { systemUpgradePlatform } from "../../src/upgrade/platform.ts";
import { hasUpgradeTools } from "./helper-fixture.ts";

const platformAt = (folder: string, manager: "systemd" | "launchd" = "systemd") =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* systemUpgradePlatform(
      InstanceDirectory.make(folder),
      InstanceRecord.make({
        pid: ProcessId.make(4242),
        version: "1.0.0",
        startedAt: DateTime.nowUnsafe(),
        systemdUnit:
          manager === "systemd" ? Option.some(SystemdUnit.make("usine.service")) : Option.none(),
        launchdService:
          manager === "launchd"
            ? Option.some(LaunchdService.make("gui/501/dev.usine"))
            : Option.none(),
        launch: InstanceLaunch.make({
          node: process.execPath,
          nodeOptions: [],
          script: join(folder, "lib/node_modules/@usine/server/dist/main.js"),
          port: Port.make(7331),
          logLevel: "Info",
          allowVolatileInstance: false,
        }),
      }),
    ).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          spawner.spawn(command.pipe(ChildProcess.setEnv({ PATH: folder }))),
        ),
      ),
    );
  });

/**
 * Starts the version `running`, waits until a held start has reported the state of the upgrade, stops
 * it in an orderly way, and returns whether it was held.
 */
const heldStart = Effect.fn("Test.heldStart")(function* (
  platform: UpgradeAcceptance,
  running: string,
) {
  const polled = yield* Deferred.make<void>();
  const reads = yield* Ref.make(0);
  const process = yield* Scope.make();
  return yield* Effect.gen(function* () {
    const hold = yield* upgradeHold(
      running,
      Option.some({
        ...platform,
        // The first read decides about the hold, and the third follows the report of the second.
        outcome: Ref.updateAndGet(reads, (count) => count + 1).pipe(
          Effect.tap((count) => (count === 3 ? Deferred.succeed(polled, undefined) : Effect.void)),
          Effect.andThen(platform.outcome),
        ),
      }),
    ).pipe(Scope.provide(process));
    if (Option.isSome(hold)) {
      yield* Effect.forkIn(hold.value, process);
      yield* Deferred.await(polled).pipe(Effect.timeout("20 seconds"));
    }
    return Option.isSome(hold);
  }).pipe(Effect.ensuring(Scope.close(process, Exit.interrupt())));
});

const commands = ["node", "npm", "curl", "timeout", "flock", "stat", "df", "find", "sort"];

it.live.each(["node", "flock"])(
  "rejects missing %s before draining and accepts the complete dependency set",
  (missing) =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-preflight-"));
      const executable = (name: string, body: string) =>
        writeFileSync(join(folder, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
      try {
        symlinkSync("/bin/bash", join(folder, "bash"));
        executable(
          "systemctl",
          'case "$2" in --property=MainPID) echo 4242;; --property=LoadState) echo loaded;; --property=ActiveState) state=inactive; if [ -f "$PATH/helper-state" ]; then state=$(<"$PATH/helper-state"); fi; echo "ActiveState=$state";; *) exit 1;; esac',
        );
        for (const command of commands) {
          if (command !== missing) executable(command, "exit 0");
        }
        yield* Effect.gen(function* () {
          const platform = yield* platformAt(folder);
          assert(Option.isSome(platform));
          const drained = yield* Ref.make(false);
          const upgrades = yield* makeUpgrades({
            running: "1.0.0",
            settings: Effect.succeed({ upgradeChannel: "latest", upgradeMode: "propose" }),
            platform: Result.succeed(platform.value),
            defer: () => Effect.void,
            attempts: Effect.succeedNone,
            drain: () => Ref.set(drained, true),
            resume: Effect.void,
          });
          const error = yield* upgrades
            .request(
              UpgradeRequest.make({
                timing: "idle",
                version: Option.some(ReleaseVersion.make("1.1.0")),
              }),
            )
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(UpgradeError);
          expect(error.message).toContain(`Missing required executable: ${missing}`);
          const drainedState = yield* Ref.get(drained);
          expect(drainedState).toBe(false);
          expect((yield* upgrades.status).phase).toBe("idle");
          executable(missing, "exit 0");
          yield* platform.value.preflight;
          for (const state of ["activating", "active", "deactivating"]) {
            writeFileSync(join(folder, "helper-state"), state);
            const busy = yield* platform.value.preflight.pipe(Effect.flip);
            expect(busy.message, state).toContain("still archives the backup of the last upgrade");
          }
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
);

it.live(
  "waits for a transitive package, deduplicates shared dependencies, and checks again before draining",
  () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-registry-"));
      const executable = (name: string, body: string) =>
        writeFileSync(join(folder, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
      try {
        symlinkSync("/bin/bash", join(folder, "bash"));
        executable(
          "systemctl",
          'case "$2" in --property=MainPID) echo 4242;; --property=LoadState) echo loaded;; --property=ActiveState) state=inactive; if [ -f "$PATH/helper-state" ]; then state=$(<"$PATH/helper-state"); fi; echo "ActiveState=$state";; *) exit 1;; esac',
        );
        for (const command of commands.filter((name) => name !== "npm"))
          executable(command, "exit 0");
        executable(
          "npm",
          `echo "$2 $3" >> "$PWD/lookups"
case "$2:$3" in
  @usine/server@next:version|@usine/server@1.1.0:version|@usine/engine@^1.1.0:version|@usine/executor@1.1.0:version) echo '"1.1.0"';;
  @usine/server@1.1.0:dependencies) echo '{"@usine/engine":"^1.1.0","@usine/executor":"1.1.0","effect":"4.0.6"}';;
  @usine/engine@1.1.0:dependencies) echo '{}';;
  @usine/executor@1.1.0:dependencies) echo '{"@usine/engine":"^1.1.0","@usine/cloudflare":"1.1.0","@usine/server":"1.1.0"}';;
  @usine/cloudflare@1.1.0:version)
    if [ ! -f "$PWD/ready" ]; then echo 'npm error code ETARGET' >&2; exit 1; fi
    echo '"1.1.0"';;
  @usine/cloudflare@1.1.0:dependencies) echo '{}';;
  *) exit 1;;
esac`,
        );
        yield* Effect.gen(function* () {
          const platform = yield* platformAt(folder);
          assert(Option.isSome(platform));
          const drained = yield* Ref.make(false);
          const launched = yield* Ref.make(false);
          const upgrades = yield* makeUpgrades({
            running: "1.0.0",
            settings: Effect.succeed({ upgradeChannel: "next", upgradeMode: "propose" }),
            platform: Result.succeed({
              ...platform.value,
              launch: () => Ref.set(launched, true),
            }),
            defer: () => Effect.void,
            attempts: Effect.succeedNone,
            drain: () => Ref.set(drained, true),
            resume: Effect.void,
          });
          const unavailable = yield* upgrades.check().pipe(Effect.flip);
          expect(unavailable.message).toContain("@usine/cloudflare@1.1.0");
          expect((yield* upgrades.status).available).toBeNull();
          const drainedState = yield* Ref.get(drained);
          expect(drainedState).toBe(false);
          const lookups = readFileSync(join(folder, "lookups"), "utf8");
          expect(lookups.match(/@usine\/engine@\^1\.1\.0 version/gu)).toHaveLength(1);
          expect(lookups).not.toContain("effect@");
          writeFileSync(join(folder, "ready"), "");
          yield* upgrades.check();
          expect((yield* upgrades.status).available).toBe("1.1.0");
          rmSync(join(folder, "ready"));
          const refused = yield* upgrades
            .request(UpgradeRequest.make({ timing: "idle", version: Option.none() }))
            .pipe(Effect.flip);
          expect(refused.message).toContain("@usine/cloudflare@1.1.0");
          const currentDrainedState = yield* Ref.get(drained);
          expect(currentDrainedState).toBe(false);
          const launchedState = yield* Ref.get(launched);
          expect(launchedState).toBe(false);
          expect((yield* upgrades.status).phase).toBe("idle");
          writeFileSync(join(folder, "ready"), "");
          yield* upgrades.request(UpgradeRequest.make({ timing: "idle", version: Option.none() }));
          yield* Effect.yieldNow;
          const nextDrainedState = yield* Ref.get(drained);
          expect(nextDrainedState).toBe(true);
          const currentLaunchedState = yield* Ref.get(launched);
          expect(currentLaunchedState).toBe(true);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
);

it.live.skipIf(!hasUpgradeTools)(
  "writes a run.sh that upgrades once and a recover.sh that only starts a server without a result",
  () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-recovery-"));
      const executable = (name: string, body: string) =>
        writeFileSync(join(folder, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
      const upgradeFolder = join(folder, ".usine/upgrade");
      try {
        executable(
          "systemctl",
          `case "$2" in
  --property=ActiveState) cat '${folder}/state';;
  --property=*) echo 4242;;
  *) echo "$*" >> '${folder}/calls'
    if [ "$1" = stop ]; then echo inactive > '${folder}/state'; else echo active > '${folder}/state'; fi;;
esac`,
        );
        executable("npm", `echo "npm $*" >> '${folder}/calls'`);
        // Stands in for `usine backup <file>`.
        executable("node", 'echo copy > "$3"');
        executable(
          "curl",
          `case "\${!#}" in */api/version) printf '"1.1.0"';; */api/ready) printf 200;; esac`,
        );
        mkdirSync(upgradeFolder, { recursive: true });
        writeFileSync(join(folder, ".usine/admin-token"), "a".repeat(43));
        // A rollback of an earlier upgrade that failed leaves this file.
        writeFileSync(join(upgradeFolder, "restore-pending"), join(folder, "old-backup"));
        yield* Effect.gen(function* () {
          const platform = yield* platformAt(folder);
          assert(Option.isSome(platform));
          yield* platform.value.launch(ReleaseVersion.make("1.1.0"));
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          // hasUpgradeTools found flock and the GNU tools on this PATH.
          const toolPath = yield* Config.String("PATH");
          const callsOf = Effect.fn(function* (script: string) {
            writeFileSync(join(folder, "calls"), "");
            const exitCode = yield* spawner.exitCode(
              ChildProcess.make("/bin/bash", [join(upgradeFolder, script)], {
                env: { PATH: `${folder}:${toolPath}` },
              }),
            );
            expect(exitCode, script).toBe(0);
            return readFileSync(join(folder, "calls"), "utf8").trimEnd().split("\n");
          });
          const afterKill = yield* callsOf("recover.sh");
          expect(afterKill).toEqual(["start --no-block usine.service"]);
          const upgrade = yield* callsOf("run.sh");
          expect(upgrade).toEqual([
            `npm install --global --prefix ${upgradeFolder}/download @usine/server@1.1.0 --ignore-scripts --no-audit`,
            "stop --no-block usine.service",
            `npm install --global --prefix ${folder} @usine/server@1.1.0 --prefer-offline --no-audit`,
            "start usine.service",
          ]);
          const outcome = yield* platform.value.outcome;
          assert(Option.isSome(outcome));
          expect(outcome.value.status).toBe("good");
          const afterResult = yield* callsOf("recover.sh");
          expect(afterResult).toEqual([""]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
);

it.live("returns the result that the helper records just before it exits", () =>
  Effect.gen(function* () {
    const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-late-result-"));
    try {
      symlinkSync("/bin/bash", join(folder, "bash"));
      // The helper records its result after the read of the record and before the read of its state.
      writeFileSync(
        join(folder, "systemctl"),
        `#!/bin/bash
case "$2" in
  --property=MainPID) echo 4242;;
  --property=ActiveState)
    echo '{"previous":"1.0.0","target":"1.1.0","status":"good"}' > '${folder}/.usine/upgrade/result.json'
    echo ActiveState=inactive;;
esac
`,
        { mode: 0o700 },
      );
      yield* Effect.gen(function* () {
        const platform = yield* platformAt(folder);
        assert(Option.isSome(platform));
        yield* platform.value.launch(ReleaseVersion.make("1.1.0"));
        const outcome = yield* platform.value.outcome;
        assert(Option.isSome(outcome));
        expect(outcome.value.status).toBe("good");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }),
);

it.live(
  "keeps holding a rejected version that recover.sh stops and starts again",
  () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-held-recovery-"));
      try {
        symlinkSync("/bin/bash", join(folder, "bash"));
        writeFileSync(
          join(folder, "systemctl"),
          `#!/bin/bash
case "$2" in --property=MainPID) echo 4242;; --property=ActiveState) echo "ActiveState=$(<'${folder}/helper-state')";; esac
`,
          { mode: 0o700 },
        );
        const helperState = (state: string) => writeFileSync(join(folder, "helper-state"), state);
        helperState("active");
        yield* Effect.gen(function* () {
          const platform = yield* platformAt(folder);
          assert(Option.isSome(platform));
          yield* platform.value.launch(ReleaseVersion.make("1.1.0"));
          writeFileSync(join(folder, ".usine/upgrade/unaccepted"), "1.1.0\n");
          // systemd runs ExecStopPost for the killed helper, which stops this server.
          helperState("deactivating");
          const rejected = yield* heldStart(platform.value, "1.1.0");
          helperState("failed");
          const startedAgain = yield* heldStart(platform.value, "1.1.0");
          const operatorRestart = yield* heldStart(platform.value, "1.1.0");
          expect({ rejected, startedAgain, operatorRestart }).toEqual({
            rejected: true,
            startedAgain: true,
            operatorRestart: false,
          });
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  30_000,
);

it.live.skipIf(!hasUpgradeTools)(
  "keeps holding a rejected version that recover.sh can't stop, until the operator restarts it",
  () =>
    Effect.gen(function* () {
      const folder = mkdtempSync(join(tmpdir(), "usine-upgrade-refused-stop-"));
      const upgradeFolder = join(folder, ".usine/upgrade");
      try {
        symlinkSync("/bin/bash", join(folder, "bash"));
        // The server runs, the helper's unit failed, and systemd refuses the stop.
        writeFileSync(
          join(folder, "systemctl"),
          `#!/bin/bash
echo "$*" >> '${folder}/calls'
case "$2" in --property=MainPID) echo 4242;; --property=ActiveState) echo ActiveState=failed;; esac
case "$1" in stop) exit 1;; esac
`,
          { mode: 0o700 },
        );
        yield* Effect.gen(function* () {
          const platform = yield* platformAt(folder);
          assert(Option.isSome(platform));
          yield* platform.value.launch(ReleaseVersion.make("1.1.0"));
          // The helper was killed at the stop of its rollback, while 1.1.0 ran.
          writeFileSync(join(upgradeFolder, "unaccepted"), "1.1.0\n");
          writeFileSync(join(upgradeFolder, "restore-pending"), join(folder, "backup"));
          writeFileSync(join(folder, "calls"), "");
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const toolPath = yield* Config.String("PATH");
          const exitCode = yield* spawner.exitCode(
            ChildProcess.make("/bin/bash", [join(upgradeFolder, "recover.sh")], {
              env: { PATH: `${folder}:${toolPath}` },
            }),
          );
          expect(exitCode).toBe(1);
          expect(readFileSync(join(folder, "calls"), "utf8")).toBe(
            "stop --no-block usine.service\n",
          );
          const outcome = yield* platform.value.outcome;
          assert(Option.isSome(outcome));
          expect(outcome.value.status).toBe("failed");
          // A crash runs no finalizer of the server, so only the files decide about the next start.
          const crashRestart = yield* heldStart(platform.value, "1.1.0");
          const operatorRestart = yield* heldStart(platform.value, "1.1.0");
          expect({ crashRestart, operatorRestart }).toEqual({
            crashRestart: true,
            operatorRestart: false,
          });
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }),
  30_000,
);

it.live("preflights and launches an independent launchd helper, and detects a stopped helper", () =>
  Effect.gen(function* () {
    const folder = mkdtempSync(join(tmpdir(), "usine-launchd-upgrade-"));
    const executable = (name: string, body: string) =>
      writeFileSync(join(folder, name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
    try {
      symlinkSync("/bin/bash", join(folder, "bash"));
      for (const command of commands) executable(command, "exit 0");
      executable(
        "launchctl",
        `case "$1" in
  print)
    if [ "$2" = gui/501/dev.usine ]; then printf 'state = running\\npid = 4242\\n';
    elif [ -e '${folder}/helper-unloaded' ]; then echo 'Bad request.' >&2; exit 113;
    else echo 'state = not running'; fi;;
  kickstart) echo "$2" > '${folder}/started';;
  *) exit 1;;
esac`,
      );
      yield* Effect.gen(function* () {
        const platform = yield* platformAt(folder, "launchd");
        assert(Option.isSome(platform));
        executable("stat", "exit 1");
        const dependencies = yield* platform.value.preflight.pipe(Effect.flip);
        expect(dependencies.message).toContain("GNU coreutils and findutils");
        executable("stat", "exit 0");
        writeFileSync(join(folder, "helper-unloaded"), "");
        const unloaded = yield* platform.value.preflight.pipe(Effect.flip);
        expect(unloaded.message).toContain("Load gui/501/dev.usine-upgrade from");
        expect(unloaded.message).toContain("dev.usine-upgrade.plist before upgrading");
        rmSync(join(folder, "helper-unloaded"));
        yield* platform.value.preflight;
        yield* platform.value.launch(ReleaseVersion.make("1.1.0"));
        expect(readFileSync(join(folder, "started"), "utf8").trim()).toBe(
          "gui/501/dev.usine-upgrade",
        );
        const helper = readFileSync(join(folder, ".usine/upgrade/run.sh"), "utf8");
        expect(helper).toContain("service_manager='launchd'");
        expect(helper).toContain("launchctl bootout");
        expect(helper).toContain("@usine/server@$version");
        const outcome = yield* platform.value.outcome;
        assert(Option.isSome(outcome));
        expect(outcome.value.status).toBe("failed");
        const unmarked = yield* platform.value.unaccepted;
        assert.isTrue(Option.isNone(unmarked), "the helper marks the version, not its request");
        writeFileSync(join(folder, ".usine/upgrade/unaccepted"), "1.1.0\n");
        // The helper was killed: only the mark still says that nothing accepted the version.
        const held = yield* upgradeHold("1.1.0", platform);
        assert.isTrue(Option.isSome(held));
        yield* platform.value.recover;
        const recovered = yield* upgradeHold("1.1.0", platform);
        assert.isTrue(Option.isNone(recovered));
        executable("launchctl", 'echo "Operation not permitted" >&2; exit 1');
        const error = yield* platform.value.preflight.pipe(Effect.flip);
        expect(error.message).toContain("Operation not permitted");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }),
);
