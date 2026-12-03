import { Duration, Effect, Option } from "effect";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
import {
  createServer as createHttpServer, // The Node server adapter requires native HTTP server and connection types.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:http";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { type InstanceDirectory } from "@usine/core/instance";
import { HttpClient } from "effect/http";
import { assert, describe, it } from "@effect/vitest";
import { type Port, SERVER_HOST } from "../../src/cli.ts";
import { startDetached } from "../../src/detach.ts";
import { InstanceLaunch, instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { restart } from "../../src/restart.ts";
import { stop } from "../../src/stop.ts";
import {
  alive,
  FIXTURE,
  fixtureLaunch,
  freePort,
  instanceFolder,
  options,
  pids,
  recordedOnly,
  registerLifecycleCleanup,
  run,
  runCli,
  SCENARIO_TIMEOUT_MS,
  services,
  startFixture,
} from "./support.ts";

registerLifecycleCleanup();

/** Returns the status of `GET /api/setup` on `port` with the instance's admin token. */
const setupStatus = (directory: InstanceDirectory, port: Port) =>
  Effect.flatMap(HttpClient.HttpClient, (client) =>
    client.get(`http://${SERVER_HOST}:${port}/api/setup`, {
      headers: {
        authorization: `Bearer ${readFileSync(join(directory, ".usine/admin-token"), "utf8").trim()}`,
      },
    }),
  ).pipe(Effect.map(({ status }) => status));

describe("instance startup lifecycle", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live("keeps waiting past the timeout while the starting process writes to its log", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      // Allow cold module loading, then require recovery to outlast the silence timeout.
      writeFileSync(join(directory, "fixture-startup"), "24 500");

      const launch = yield* fixtureLaunch();
      const started = yield* startDetached(directory, launch, Duration.seconds(10)).pipe(
        Effect.provide(services),
      );
      pids.add(started.pid);

      const log = readFileSync(instanceFiles(directory).log, "utf8");
      assert.match(log, /fixture reconciled checkout 24\n[\s\S]*fixture listening/u, log);
      yield* stop(directory, options(20)).pipe(Effect.provide(services));
    }),
  );

  it.live(
    "reports a background start that neither listens nor writes to its log within the timeout",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        writeFileSync(join(directory, "fixture-startup"), "never");

        const actual1 = yield* fixtureLaunch();
        const error = yield* startDetached(directory, actual1, Duration.seconds(2)).pipe(
          Effect.flip,
          Effect.provide(services),
        );
        assert(error._tag === "DetachedStartError");
        assert(Option.isSome(error.pid));
        pids.add(error.pid.value);
        assert.strictEqual(error.outcome, "silent");
        assert.isTrue(alive(error.pid.value), "the command leaves the process running");
      }),
  );

  it.live("fails a background start as soon as its readiness probe fails", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      mkdirSync(files.folder, { recursive: true });
      writeFileSync(files.lock, "not a database");
      const port = yield* freePort;
      // Another server answers on the port, so the probe reads the instance lock and fails.
      const server = createHttpServer((_, response) => response.end("ok"));
      yield* Effect.callback<void>((resume) => {
        const resolve = (value: void) => resume(Effect.succeed(value));
        server.listen({ host: SERVER_HOST, port }, resolve);
      });
      try {
        const launch = InstanceLaunch.make({
          node: process.execPath,
          // Runs without listening for longer than the probe takes, then exits on its own.
          nodeOptions: ["--eval", "setTimeout(() => {}, 5000)"],
          script: FIXTURE,
          port,
          logLevel: "Info",
          allowVolatileInstance: false,
        });
        const error = yield* startDetached(directory, launch, Duration.seconds(20)).pipe(
          Effect.flip,
          Effect.provide(services),
        );
        assert(error._tag === "InstanceLockError", error._tag);
        assert.strictEqual(error.directory, files.folder);
      } finally {
        yield* Effect.callback<void>((resume) => {
          const resolve = (value: void) => resume(Effect.succeed(value));
          server.close(() => resolve());
        });
      }
    }),
  );

  it.live("reports a background start whose process exits before it listens", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const launch = InstanceLaunch.make({
        node: process.execPath,
        nodeOptions: ["--eval", "console.error('cannot start'); process.exit(3)"],
        script: FIXTURE,
        port: yield* freePort,
        logLevel: "Info",
        allowVolatileInstance: false,
      });
      const error = yield* startDetached(directory, launch, Duration.seconds(20)).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(error._tag === "DetachedStartError");
      assert.strictEqual(error.outcome, "exited");
      assert.deepStrictEqual(error.exit, Option.some("status 3"));
      assert.include(error.tail, "cannot start");
    }),
  );

  it.live("reports a restart whose new process fails after its port answered", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const first = yield* startFixture(directory);
      writeFileSync(join(directory, "fixture-startup"), "fail");
      const error = yield* restart(directory, options(20), recordedOnly).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(error._tag === "DetachedStartError", error._tag);
      assert.strictEqual(error.outcome, "exited");
      assert.deepStrictEqual(error.exit, Option.some("status 1"));
      assert.include(error.tail, "fixture migration failed");
      assert.isFalse(alive(first.pid));
    }),
  );
});

describe("usine up", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live("refuses a volatile instance folder before it takes the instance lock", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const { USINE_ALLOW_VOLATILE_INSTANCE: _, ...environment } = process.env;
      const failed = yield* runCli(directory, ["up", "--port", String(port)], environment).pipe(
        Effect.flip,
      );
      // `up` names the folder by `process.cwd()`, which is the physical path, `/private/var/…` on macOS.
      assert.include(
        failed.message,
        `usine up did not start: ${realpathSync(directory)} is inside`,
      );
      assert.isFalse(existsSync(instanceFiles(directory).folder), "usine up created .usine/");
    }),
  );
});

describe("usine up --detach and usine restart", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  it.live(
    "return after a setup-mode start has written the admin token, logged the sign-in line, and installed its routes",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const files = instanceFiles(directory);
        const port = yield* freePort;
        yield* runCli(directory, [
          "up",
          "--detach",
          "--port",
          String(port),
          "--allow-volatile-instance",
        ]);
        const first = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(first._tag === "Running");
        pids.add(first.record.pid);
        const status = yield* run(setupStatus(directory, port));
        assert.strictEqual(status, 200);
        const log = readFileSync(files.log, "utf8");
        assert.strictEqual(log.match(/running in setup mode/gu)?.length, 1, log);
        assert.include(log, "Run usine sign-in-link in the instance folder to sign in.");

        yield* runCli(directory, ["restart"]);
        const second = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(second._tag === "Running");
        pids.add(second.record.pid);
        assert.notStrictEqual(second.record.pid, first.record.pid);
        const restartedStatus = yield* run(setupStatus(directory, port));
        assert.strictEqual(restartedStatus, 200);
        const restarted = readFileSync(files.log, "utf8");
        assert.strictEqual(restarted.match(/running in setup mode/gu)?.length, 2, restarted);
        yield* runCli(directory, ["stop"]);
      }),
  );

  it.live("fail when usine up exits after its port opened, as with an unreadable store", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      mkdirSync(join(directory, ".usine"));
      writeFileSync(join(directory, ".usine/runtime.sqlite"), "not a database");
      const port = yield* freePort;
      const failed = yield* runCli(directory, [
        "up",
        "--detach",
        "--port",
        String(port),
        "--allow-volatile-instance",
      ]).pipe(Effect.flip);
      assert.include(failed.message, `before it finished starting on port ${port}`);
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Stopped");
    }),
  );
});
