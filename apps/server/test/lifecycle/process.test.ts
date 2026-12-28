// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { DateTime, Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { ServerOrigin } from "../../src/deployment.ts";
import { writeAdminToken } from "../../src/auth/local.ts";
import { holdInstance } from "../../src/instance/lock.ts";
import { ListeningPortsError } from "../../src/instance/ports.ts";
import {
  InstanceLaunch,
  InstanceRecord,
  ProcessId,
  instanceFiles,
} from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { restart } from "../../src/restart.ts";
import { stop } from "../../src/stop.ts";
import {
  alive,
  FIXTURE,
  handingOver,
  instanceFolder,
  options,
  pid1OfAnotherUser,
  pids,
  recordedOnly,
  registerLifecycleCleanup,
  runCli,
  SCENARIO_TIMEOUT_MS,
  services,
  startFixture,
} from "./support.ts";
import { freePort } from "../support/port.ts";

registerLifecycleCleanup();

describe("instance lifecycle", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live(
    "starts in the background, records the new process, and stops it after the handover",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const files = instanceFiles(directory);
        const record = yield* startFixture(directory);
        assert.match(
          readFileSync(files.log, "utf8"),
          new RegExp(`fixture listening on ${record.launch.port}`),
        );
        assert.strictEqual(readFileSync(files.pid, "utf8").trim(), String(record.pid));

        const handover = join(directory, "fixture-handover");
        writeFileSync(handover, "never");
        const stopping = yield* Effect.forkChild(
          stop(directory, options(20)).pipe(Effect.provide(services)),
        );
        yield* handingOver(directory);
        yield* Effect.sleep("1 second");
        assert.strictEqual(stopping.pollUnsafe(), undefined, "the stop waits for the handover");
        assert.isTrue(alive(record.pid));
        assert.isTrue(existsSync(files.pid));
        rmSync(handover);
        yield* Fiber.join(stopping);

        assert.isFalse(alive(record.pid));
        assert.isFalse(existsSync(files.record));
        assert.isFalse(existsSync(files.pid));
        const state = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(state._tag === "Stopped");
        assert.deepStrictEqual(state.stale, Option.none());
      }),
  );

  it.live.each([
    ["stop", ["--wait"]],
    ["restart", []],
  ] as const)(
    "refuses stop and restart before signaling when the admin token is unsafe or missing: %s %j",
    ([command, flags]) =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const first = yield* startFixture(directory);
        const path = join(directory, ".usine/admin-token");
        const expectRefusal = () =>
          Effect.gen(function* () {
            const error = yield* runCli(directory, [command, ...flags]).pipe(Effect.flip);
            assert.include(error.message, path);
            assert.include(error.message, `uid ${process.getuid?.()}`);
            assert.include(error.message, "0600");
            assert.isTrue(alive(first.pid));
          });
        chmodSync(path, 0o644);
        yield* expectRefusal();
        chmodSync(path, 0o600);
        renameSync(path, `${path}.real`);
        symlinkSync(`${path}.real`, path);
        yield* expectRefusal();
        rmSync(path);
        yield* expectRefusal();
        writeFileSync(instanceFiles(directory).record, "unreadable");
        yield* expectRefusal();
      }),
  );

  it.live("restarts into a new process with the recorded launch, port, origin, and log level", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      const first = yield* startFixture(
        directory,
        FIXTURE,
        "Debug",
        Option.some(ServerOrigin.make("https://usine-orchestrator.tail1234.ts.net")),
      );

      yield* restart(directory, options(20), recordedOnly).pipe(Effect.provide(services));

      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.notStrictEqual(state.record.pid, first.pid);
      assert.isFalse(alive(first.pid));
      assert.strictEqual(state.record.launch.port, first.launch.port);
      assert.deepStrictEqual(state.record.launch.nodeOptions, first.launch.nodeOptions);
      // Both starts passed --log-level and --origin to the fixture, which recorded them as usine up does.
      assert.strictEqual(state.record.launch.logLevel, "Debug");
      assert.deepStrictEqual(state.record.launch.origin, first.launch.origin);
      assert.strictEqual(readFileSync(files.pid, "utf8").trim(), String(state.record.pid));
      const log = readFileSync(files.log, "utf8");
      assert.strictEqual(log.match(/fixture listening/gu)?.length, 2, log);
      yield* stop(directory, options(20)).pipe(Effect.provide(services));
    }),
  );

  it.live("restarts while a run has a live attempt, and says that it stays unfinished", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const first = yield* startFixture(directory);
      writeFileSync(
        join(directory, "fixture-runs.json"),
        jsonKey([
          { id: "run-live", state: "Running" },
          { id: "run-done", state: "Succeeded" },
        ]),
      );

      const output = yield* runCli(directory, ["restart", "--timeout", "20"]);
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.isFalse(alive(first.pid));
      assert.include(output, "Handing over 1 attempt (run run-live)");
      assert.include(
        output,
        "usine stopped. 1 attempt (run run-live) stays unfinished and resumes at the next start.",
      );
      yield* stop(directory, options(20)).pipe(Effect.provide(services));
    }),
  );

  it.live("counts the unfinished attempts after the handover, not before it", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const record = yield* startFixture(directory);
      const runs = join(directory, "fixture-runs.json");
      const handover = join(directory, "fixture-handover");
      writeFileSync(runs, jsonKey([{ id: "run-live", state: "Running" }]));
      writeFileSync(handover, "never");

      const stopping = yield* Effect.forkChild(runCli(directory, ["stop", "--timeout", "20"]));
      yield* handingOver(directory);
      // The attempt finishes in the last moment of the handover.
      writeFileSync(runs, jsonKey([{ id: "run-live", state: "Succeeded" }]));
      rmSync(handover);
      const output = yield* Fiber.join(stopping);

      assert.include(output, "Handing over 1 attempt (run run-live)");
      assert.match(output, /^usine stopped\.$/mu);
      assert.isFalse(alive(record.pid));
    }),
  );

  it.live("checks an instance without a readable record on its own port, then restarts it", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      const first = yield* startFixture(directory);
      const json2 = jsonKey({
        pid: "unreadable",
      });
      const unreadable = json2;
      writeFileSync(files.record, unreadable);
      const variable = `USINE_TEST_GATEWAY_TOKEN_${process.pid}`;
      writeFileSync(join(directory, "fixture-gateway-env"), variable);
      const json3 = jsonKey([{ id: "run-live", state: "Running" }]);
      writeFileSync(join(directory, "fixture-runs.json"), json3);
      writeFileSync(join(directory, "fixture-handover"), "never");
      // Nothing answers on the new port, so checks that asked it would pass and signal the instance.
      const fallback = InstanceLaunch.make({
        node: first.launch.node,
        nodeOptions: first.launch.nodeOptions,
        script: FIXTURE,
        port: yield* freePort,
        logLevel: "Debug",
        allowVolatileInstance: false,
      });
      assert.notStrictEqual(fallback.port, first.launch.port);

      const missing = yield* restart(directory, options(1), Effect.succeed(fallback)).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(missing._tag === "MissingEnvironmentError");
      assert.deepStrictEqual(missing.variables, [variable]);
      rmSync(join(directory, "fixture-gateway-env"));
      // A signal would make the fixture record its stop over the unreadable record.
      assert.strictEqual(readFileSync(files.record, "utf8"), unreadable, "no signal was sent");
      assert.isTrue(alive(first.pid), "a refused restart leaves the instance running");

      yield* restart(directory, options(8), Effect.succeed(fallback)).pipe(
        Effect.provide(services),
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      assert.notStrictEqual(state.record.pid, first.pid);
      assert.isFalse(alive(first.pid));
      assert.strictEqual(state.record.launch.port, fallback.port);
      assert.strictEqual(state.record.launch.logLevel, "Debug");
      rmSync(join(directory, "fixture-handover"));
      yield* stop(directory, options(20)).pipe(Effect.provide(services));
    }),
  );

  it.live(
    "restarts and stops an instance of an older release without its checks, and says so",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const first = yield* startFixture(directory);
        writeFileSync(join(directory, "fixture-older"), "");
        writeFileSync(
          join(directory, "fixture-runs.json"),
          jsonKey([{ id: "run-live", state: "Running" }]),
        );
        writeFileSync(
          join(directory, "fixture-gateway-env"),
          `USINE_TEST_GATEWAY_TOKEN_${process.pid}`,
        );
        const older = "The running usine is older than this CLI's release, so";

        const restarted = yield* runCli(directory, ["restart", "--timeout", "20"]);
        assert.include(
          restarted,
          `${older} usine restart didn't check that the next start has the gateway variables it needs.`,
        );
        assert.include(restarted, `${older} usine restart can't list its running attempts.`);
        const restartedState = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(restartedState._tag === "Running");
        pids.add(restartedState.record.pid);
        assert.isFalse(alive(first.pid));

        // Without a readable record, the older instance's port answers, and the checks pass there.
        writeFileSync(instanceFiles(directory).record, "unreadable");
        const fallback = InstanceLaunch.make({
          node: first.launch.node,
          nodeOptions: first.launch.nodeOptions,
          script: FIXTURE,
          port: yield* freePort,
          logLevel: "Info",
          allowVolatileInstance: false,
        });
        yield* restart(directory, options(20), Effect.succeed(fallback)).pipe(
          Effect.provide(services),
        );
        const state = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(state._tag === "Running");
        pids.add(state.record.pid);
        assert.isFalse(alive(restartedState.record.pid));

        const stopped = yield* runCli(directory, ["stop", "--timeout", "20"]);
        assert.include(stopped, `${older} usine stop can't list its running attempts.`);
        assert.include(stopped, "usine stopped. It left no count of unfinished attempts;");
        assert.isFalse(alive(state.record.pid));
      }),
  );

  // Another user's descriptors are unreadable, so this runs where pid 1 belongs to someone else.
  it.live.skipIf(!pid1OfAnotherUser)(
    "refuses to restart an instance without a readable record whose ports it can't list",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const files = instanceFiles(directory);
        const fallback = InstanceLaunch.make({
          node: process.execPath,
          nodeOptions: [],
          script: FIXTURE,
          port: yield* freePort,
          logLevel: "Info",
          allowVolatileInstance: false,
        });
        const refused = yield* Effect.gen(function* () {
          yield* holdInstance(
            directory,
            InstanceRecord.make({
              pid: ProcessId.make(1),
              version: "0.3.0",
              startedAt: yield* DateTime.now,
              launch: fallback,
            }),
          );
          yield* writeAdminToken(directory);
          writeFileSync(files.record, "unreadable");
          return yield* restart(directory, options(1), Effect.succeed(fallback)).pipe(Effect.flip);
        }).pipe(Effect.scoped, Effect.provide(services));
        assert.instanceOf(refused, ListeningPortsError);
        assert.strictEqual(refused.pid, 1);
      }),
  );

  it.live("waits for the running attempts with --wait, and a stop without it takes over", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const record = yield* startFixture(directory);
      const marker = instanceFiles(directory).waitForAttempts;
      writeFileSync(join(directory, "fixture-handover"), "never");

      const timedOut = yield* stop(directory, options(1, true)).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(timedOut._tag === "StopTimeoutError");
      assert.isTrue(alive(record.pid));
      assert.strictEqual(readFileSync(marker, "utf8").trim(), String(record.pid));
      const stopping = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(stopping._tag === "Running");
      assert.isDefined(stopping.record.stoppingSince, "the stop is recorded");

      // A second stop must not send the signal that ends the work.
      const again = yield* stop(directory, options(1, true)).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(again._tag === "StopTimeoutError");
      assert.isTrue(alive(record.pid));

      const output = yield* runCli(directory, ["stop", "--timeout", "1"]);
      assert.isFalse(existsSync(marker), "the server no longer waits");
      assert.include(output, "is already stopping");
      assert.include(output, "did not exit within 1s. Sent a second SIGTERM");
      assert.isFalse(alive(record.pid));
    }),
  );

  // Without the command's own limit, a stalled command uses up the limit of the whole test, and the
  // failure doesn't name the command.
  it.effect(
    "ends a stalled CLI command at its own limit, and names only that command's timeout",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const record = yield* TestClock.withLive(startFixture(directory));
        writeFileSync(join(directory, "fixture-handover"), "never");

        const refused = yield* runCli(directory, ["stop", "--timeout", "bogus"]).pipe(Effect.flip);
        assert.match(refused.message, /^--timeout must be a whole number/u);

        const stalled = yield* Effect.forkChild(
          runCli(directory, ["stop", "--wait"]).pipe(Effect.flip),
        );
        yield* TestClock.withLive(handingOver(directory));
        assert.strictEqual(
          readFileSync(instanceFiles(directory).waitForAttempts, "utf8").trim(),
          String(record.pid),
        );

        yield* TestClock.adjust("59 seconds");
        // A command that was ended too early needs real time to exit.
        yield* TestClock.withLive(Effect.sleep("1 second"));
        assert.strictEqual(stalled.pollUnsafe(), undefined, "the command still runs");

        yield* TestClock.adjust("1 second");
        const failure = yield* Fiber.join(stalled).pipe(
          Effect.timeout("40 seconds"),
          TestClock.withLive,
        );
        assert.include(failure.message, "usine stop didn't end within 60 seconds");
        assert.isTrue(alive(record.pid), "the instance still waits for its handover");
      }),
  );

  it.live("sends SIGKILL to a process that outlives the second signal, and says so", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const record = yield* startFixture(directory);
      writeFileSync(join(directory, "fixture-close"), "never");
      writeFileSync(join(directory, "fixture-handover"), "never");

      const output = yield* runCli(directory, ["stop", "--timeout", "1"]);

      assert.match(
        output,
        new RegExp(`usine \\(pid ${record.pid}\\) did not exit within 1s\\. Sent SIGKILL`, "u"),
      );
      assert.include(
        output,
        "usine stopped. It left no count of unfinished attempts; the next start resumes any.",
      );
      assert.isFalse(alive(record.pid));
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Stopped");
    }),
  );
});
