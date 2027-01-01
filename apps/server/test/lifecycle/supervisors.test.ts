// @module-tag timing
import { Config, Duration, Effect, Option, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { startUnit } from "../../src/detach.ts";
import { LaunchdService } from "../../src/instance/launchd.ts";
import { instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { SystemdUnit } from "../../src/instance/systemd.ts";
import {
  alive,
  fakeLaunchctl,
  fakeSystemctl,
  fixtureLaunch,
  instanceFolder,
  LAUNCHD_SERVICE,
  pids,
  registerLifecycleCleanup,
  runCli,
  SCENARIO_TIMEOUT_MS,
  services,
  startFixture,
  systemctlCalls,
  UNIT,
} from "./support.ts";

registerLifecycleCleanup();

describe("instance service supervisors", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it("rejects launchd targets that cannot identify a per-user GUI job", () => {
    for (const target of [
      "dev.usine",
      "system/dev.usine",
      "gui/user/dev.usine",
      "gui/501/../dev.usine",
      "gui/501/dev.usine/extra",
    ]) {
      assert.isTrue(Option.isNone(Schema.decodeOption(LaunchdService)(target)));
    }
    assert.isTrue(Option.isSome(Schema.decodeOption(LaunchdService)(LAUNCHD_SERVICE)));
  });

  it.live(
    "stops, restarts, and reports an instance that a systemd service runs with systemctl",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, "fixture-unit"), UNIT);
        const first = yield* startFixture(directory);
        const environment = fakeSystemctl(directory, first.launch);

        const restarted = yield* runCli(directory, ["restart", "--timeout", "20"], environment);
        assert.match(
          restarted,
          new RegExp(`Stopping usine \\(pid ${first.pid}\\) with systemctl stop ${UNIT}`, "u"),
        );
        assert.match(
          restarted,
          new RegExp(`usine is running at .+ \\(pid \\d+\\) in ${UNIT}`, "u"),
        );
        const state = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(state._tag === "Running");
        pids.add(state.record.pid);
        assert.notStrictEqual(state.record.pid, first.pid);
        assert.isFalse(alive(first.pid));
        assert.deepStrictEqual(Option.getOrUndefined(state.record.systemdUnit), UNIT);

        const report = yield* runCli(directory, ["status"], environment);
        assert.include(report, `  service   ${UNIT}, managed with systemctl`);

        yield* runCli(directory, ["stop", "--timeout", "20"], environment);
        assert.isFalse(alive(state.record.pid));
        const calls = systemctlCalls(directory);
        assert.deepStrictEqual(
          calls.filter((call) => !call.startsWith("show")),
          [`stop --no-block ${UNIT}`, `start ${UNIT}`, `stop --no-block ${UNIT}`],
        );
        assert.include(calls, `show --property=MainPID --value ${UNIT}`);
      }),
  );

  it.live(
    "signals an instance whose systemd service has another main process, without systemctl stop",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        // As for a usine up that a script of another service started.
        writeFileSync(join(directory, "fixture-unit"), UNIT);
        writeFileSync(join(directory, "systemctl-other-main"), "");
        const record = yield* startFixture(directory);
        const environment = fakeSystemctl(directory, record.launch);

        const output = yield* runCli(directory, ["stop", "--timeout", "20"], environment);

        assert.match(output, new RegExp(`Stopping usine \\(pid ${record.pid}\\)\\.`, "u"));
        assert.isFalse(alive(record.pid));
        assert.deepStrictEqual(systemctlCalls(directory), [
          `show --property=MainPID --value ${UNIT}`,
        ]);
      }),
  );

  it.live(
    "names the systemctl command that this user may not run, and leaves the instance running",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, "fixture-unit"), UNIT);
        writeFileSync(join(directory, "systemctl-denied"), "");
        const record = yield* startFixture(directory);
        const environment = fakeSystemctl(directory, record.launch);

        const refused = yield* runCli(directory, ["stop"], environment).pipe(
          Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
        );

        assert.include(refused, `systemctl stop --no-block ${UNIT} failed`);
        assert.include(refused, "Access denied");
        assert.isTrue(alive(record.pid));
      }),
  );

  it.live(
    "stops a systemd service whose new process exits before it listens, as after a failed migration, so that it doesn't restart",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, "fixture-unit"), UNIT);
        const first = yield* startFixture(directory);
        const environment = fakeSystemctl(directory, first.launch);
        writeFileSync(join(directory, "systemctl-failing"), "");

        const failed = yield* runCli(directory, ["restart", "--timeout", "20"], environment).pipe(
          Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
        );

        assert.include(
          failed,
          `systemctl start ${UNIT} ran, but the service was activating (auto-restart)`,
        );
        assert.isFalse(alive(first.pid));
        assert.deepStrictEqual(
          systemctlCalls(directory).filter((call) => !call.startsWith("show")),
          [`stop --no-block ${UNIT}`, `start ${UNIT}`, `stop --no-block ${UNIT}`],
        );
      }),
  );

  it.live("fails a service start on a port where another instance answers", () =>
    Effect.gen(function* () {
      const other = yield* startFixture(instanceFolder());
      const directory = instanceFolder();
      writeFileSync(join(directory, "fixture-unit"), UNIT);
      yield* startFixture(directory);
      // The service starts its new process on the port of the other instance.
      const environment = fakeSystemctl(directory, other.launch);

      const failed = yield* runCli(directory, ["restart", "--timeout", "20"], environment).pipe(
        Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
      );

      assert.include(failed, `systemctl start ${UNIT} ran, but the service was failed (failed)`);
      assert.include(
        readFileSync(instanceFiles(directory).log, "utf8"),
        `fixture port ${other.launch.port} is busy`,
      );
      assert.isTrue(alive(other.pid));
    }),
  );

  it.live("waits until the service's process of an older release has started", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      writeFileSync(join(directory, "fixture-unit"), UNIT);
      const first = yield* startFixture(directory);
      const environment = fakeSystemctl(directory, first.launch);
      // The new process doesn't record whether it answers, and returns HTTP 503 for two seconds.
      writeFileSync(join(directory, "fixture-older"), "");
      writeFileSync(join(directory, "fixture-startup"), "4 500");

      yield* runCli(directory, ["restart", "--timeout", "20"], environment);

      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.isUndefined(state.record.answering);
      assert.include(
        readFileSync(instanceFiles(directory).log, "utf8"),
        "fixture reconciled checkout 4\n",
      );
    }),
  );

  it.live("doesn't take the previous process for the one that the service starts", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const previous = yield* startFixture(directory);
      // The previous process still holds the folder, so the new one exits.
      const environment = fakeSystemctl(directory, previous.launch);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const error = yield* startUnit(
        directory,
        SystemdUnit.make(UNIT),
        previous.pid,
        Duration.seconds(20),
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner.spawn(ChildProcess.setEnv(command, environment)),
          ),
        ),
        Effect.flip,
      );
      assert(error._tag === "ServiceStartError", error._tag);
      assert.strictEqual(error.outcome, "failed");
      assert.isTrue(alive(previous.pid));
    }).pipe(Effect.provide(services)),
  );

  it.live(
    "cancels the restart of a systemd service whose systemctl start fails, and names that failure",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, "fixture-unit"), UNIT);
        const first = yield* startFixture(directory);
        const environment = fakeSystemctl(directory, first.launch);
        writeFileSync(join(directory, "systemctl-start-fails"), "");

        const failed = yield* runCli(directory, ["restart", "--timeout", "20"], environment).pipe(
          Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
        );

        assert.include(failed, `systemctl start ${UNIT} failed`);
        assert.include(failed, "the control process exited with error code");
        assert.isFalse(alive(first.pid));
        assert.deepStrictEqual(
          systemctlCalls(directory).filter((call) => !call.startsWith("show")),
          [`stop --no-block ${UNIT}`, `start ${UNIT}`, `stop --no-block ${UNIT}`],
        );
      }),
  );

  it.live("restarts, reports, stops, and starts a launchd instance through launchctl", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      writeFileSync(join(directory, "fixture-launchd"), LAUNCHD_SERVICE);
      const first = yield* startFixture(directory);
      const environment = fakeLaunchctl(directory, first.launch);
      const restarted = yield* runCli(directory, ["restart", "--timeout", "20"], environment);
      assert.include(restarted, `with launchctl bootout ${LAUNCHD_SERVICE}`);
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.notStrictEqual(state.record.pid, first.pid);
      assert.isFalse(alive(first.pid));
      assert.deepStrictEqual(Option.getOrUndefined(state.record.launchdService), LAUNCHD_SERVICE);
      const report = yield* runCli(directory, ["status"], environment);
      assert.include(report, `${LAUNCHD_SERVICE}, managed with launchctl`);
      yield* runCli(directory, ["stop", "--timeout", "20"], environment);
      assert.isFalse(alive(state.record.pid));
      const started = yield* runCli(directory, ["up", "--detach"], environment);
      assert.include(started, `in ${LAUNCHD_SERVICE}`);
      const again = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(again._tag === "Running");
      pids.add(again.record.pid);
      // launchctl reports this when the process outlives its own wait, as during a handover.
      writeFileSync(join(directory, "launchctl-in-progress"), "");
      yield* runCli(directory, ["stop", "--timeout", "20"], environment);
      assert.isFalse(alive(again.record.pid));
      const home = yield* Config.String("HOME");
      const calls = readFileSync(join(directory, "launchctl.log"), "utf8").trim().split("\n");
      assert.deepStrictEqual(
        calls.filter((call) => !call.startsWith("print")),
        [
          `bootout ${LAUNCHD_SERVICE}`,
          `bootstrap gui/501 ${join(home, "Library/LaunchAgents/dev.usine-test.plist")}`,
          `kickstart ${LAUNCHD_SERVICE}`,
          `bootout ${LAUNCHD_SERVICE}`,
          `bootstrap gui/501 ${join(home, "Library/LaunchAgents/dev.usine-test.plist")}`,
          `kickstart ${LAUNCHD_SERVICE}`,
          `bootout ${LAUNCHD_SERVICE}`,
        ],
      );
    }),
  );

  it.live("unloads a launchd job during crash backoff and succeeds again once unloaded", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const launch = yield* fixtureLaunch();
      const environment = fakeLaunchctl(directory, launch);
      writeFileSync(join(directory, "launchctl-failing"), "");
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert.strictEqual(state._tag, "Stopped");

      const stopped = yield* runCli(directory, ["stop"], environment);
      assert.include(stopped, "usine stopped.");
      assert.isTrue(existsSync(join(directory, "launchctl-unloaded")));
      yield* runCli(directory, ["stop"], environment);
      assert.deepStrictEqual(
        readFileSync(join(directory, "launchctl.log"), "utf8").trim().split("\n"),
        [`print ${LAUNCHD_SERVICE}`, `bootout ${LAUNCHD_SERVICE}`, `print ${LAUNCHD_SERVICE}`],
      );
    }),
  );

  it.live(
    "reports launchctl denial during crash backoff instead of reporting a stopped instance",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const launch = yield* fixtureLaunch();
        const environment = fakeLaunchctl(directory, launch);
        writeFileSync(join(directory, "launchctl-failing"), "");
        writeFileSync(join(directory, "launchctl-denied"), "");
        const failed = yield* runCli(directory, ["stop"], environment).pipe(Effect.flip);
        assert.include(failed.message, "launchctl print");
        assert.include(failed.message, "Operation not permitted");
        assert.isFalse(existsSync(join(directory, "launchctl-unloaded")));
      }),
  );

  it.live("reports launchctl denial without signaling the supervised process", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      writeFileSync(join(directory, "fixture-launchd"), LAUNCHD_SERVICE);
      const record = yield* startFixture(directory);
      const environment = fakeLaunchctl(directory, record.launch);
      writeFileSync(join(directory, "launchctl-denied"), "");
      const failed = yield* runCli(directory, ["stop"], environment).pipe(
        Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
      );
      assert.include(failed, "launchctl print");
      assert.include(failed, "Operation not permitted");
      assert.isTrue(alive(record.pid));
      const report = yield* runCli(directory, ["status"], environment);
      assert.include(report, `${LAUNCHD_SERVICE}, unknown:`);
    }),
  );

  it.live("unloads a launchd job that waits to retry a failed start", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      writeFileSync(join(directory, "fixture-launchd"), LAUNCHD_SERVICE);
      const first = yield* startFixture(directory);
      const environment = fakeLaunchctl(directory, first.launch);
      yield* runCli(directory, ["stop", "--timeout", "20"], environment);
      writeFileSync(join(directory, "launchctl-failing"), "");
      const failed = yield* runCli(directory, ["up", "--detach"], environment).pipe(
        Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
      );
      assert.include(failed, "activating (auto-restart)");
      assert.isTrue(existsSync(join(directory, "launchctl-unloaded")));
    }),
  );
});
