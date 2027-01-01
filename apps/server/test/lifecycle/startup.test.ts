// @module-tag timing
import { jsonKey } from "@usine/core/json-key";
import { Duration, Effect, FileSystem, Option, Schedule, Schema } from "effect";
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
  type Server,
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:http";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { type InstanceDirectory } from "@usine/core/instance";
import { HttpClient, HttpClientResponse } from "effect/http";
import { assert, describe, it } from "@effect/vitest";
import { packageVersion, type Port, SERVER_HOST } from "../../src/cli.ts";
import { startDetached } from "../../src/detach.ts";
import { InstanceLaunch, instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { restart } from "../../src/restart.ts";
import { stop } from "../../src/stop.ts";
import {
  alive,
  appEnvironment,
  blockRecordUpdates,
  FIXTURE,
  fixtureLaunch,
  instanceFolder,
  options,
  pids,
  recordedOnly,
  registerLifecycleCleanup,
  run,
  runCli,
  SCENARIO_TIMEOUT_MS,
  services,
  slowLsof,
  startFixture,
} from "./support.ts";
import {
  backupsFolder,
  backupsOf,
  storePath,
  storeVersion,
  writeOldStore,
} from "../support/old-store.ts";
import { freePort } from "../support/port.ts";

registerLifecycleCleanup();

/** Returns the response to `GET <path>` on `port` with the instance's admin token. */
const adminGet = (directory: InstanceDirectory, port: Port, path: string) =>
  Effect.flatMap(HttpClient.HttpClient, (client) =>
    client.get(`http://${SERVER_HOST}:${port}${path}`, {
      headers: {
        authorization: `Bearer ${readFileSync(join(directory, ".usine/admin-token"), "utf8").trim()}`,
      },
    }),
  );

/** Returns the status of `GET /api/setup` on `port` with the instance's admin token. */
const setupStatus = (directory: InstanceDirectory, port: Port) =>
  Effect.map(adminGet(directory, port, "/api/setup"), ({ status }) => status);

/** Listens with `server` on `port` of the server host until the scope closes. */
const listening = (server: Server, port: Port) =>
  Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen({ host: SERVER_HOST, port }, () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );

/** An HTTP proxy that records each tunnel and refuses it, so that no request leaves the machine. */
const stubProxy = Effect.gen(function* () {
  const tunnels: Array<string | undefined> = [];
  const server = createHttpServer();
  server.on("connect", (request, socket) => {
    tunnels.push(request.url);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  const port = yield* freePort;
  yield* listening(server, port);
  return { url: `http://${SERVER_HOST}:${port}`, tunnels };
});

/**
 * The environment of an instance in setup mode with a personal token, without the GitHub App and
 * proxy variables of the test run. Writes `settings` as Pi's global settings in a new folder.
 */
const setupEnvironment = (settings: { readonly httpProxy?: string }) => {
  const agentDirectory = instanceFolder();
  writeFileSync(join(agentDirectory, "settings.json"), jsonKey(settings));
  return {
    ...process.env,
    USINE_GITHUB_TOKEN: "test-token",
    USINE_GITHUB_APP_ID: undefined,
    USINE_GITHUB_PRIVATE_KEY: undefined,
    PI_CODING_AGENT_DIR: agentDirectory,
    HTTPS_PROXY: undefined,
    https_proxy: undefined,
    HTTP_PROXY: undefined,
    http_proxy: undefined,
    NO_PROXY: undefined,
    no_proxy: undefined,
    NODE_USE_ENV_PROXY: undefined,
  };
};

const WorkersUnavailable = Schema.Struct({
  workers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      slots: Schema.Struct({ capacity: Schema.Finite }),
      prerequisites: Schema.Struct({ message: Schema.String }),
    }),
  ),
});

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

  it.live("rejects another instance's answer while the new process publishes its record", () =>
    Effect.gen(function* () {
      const other = yield* startFixture(instanceFolder());
      const directory = instanceFolder();
      const files = instanceFiles(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      let reads = 0;
      // The first probe looks for the record before the new process writes it, and for the PID
      // file after.
      const publishedBetweenReads = FileSystem.make({
        ...fileSystem,
        access: (path, options) =>
          path === files.record && reads++ === 0
            ? Effect.sync(() => existsSync(files.pid)).pipe(
                Effect.repeat({
                  until: (published) => published,
                  schedule: Schedule.spaced("10 millis"),
                }),
                Effect.andThen(fileSystem.access(join(files.folder, "not-written-yet"))),
              )
            : fileSystem.access(path, options),
      });
      const error = yield* startDetached(directory, other.launch, Duration.seconds(20)).pipe(
        Effect.provideService(FileSystem.FileSystem, publishedBetweenReads),
        Effect.flip,
      );
      assert(error._tag === "DetachedStartError", error._tag);
      assert.strictEqual(error.outcome, "exited");
      assert.include(error.tail, `fixture port ${other.launch.port} is busy`);
      assert.isAbove(reads, 1);
    }).pipe(Effect.provide(services)),
  );

  it.live("rejects the answer of a process that already holds the folder", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const first = yield* startFixture(directory);
      const error = yield* startDetached(directory, first.launch, Duration.seconds(20)).pipe(
        Effect.flip,
        Effect.provide(services),
      );
      assert(error._tag === "DetachedStartError", error._tag);
      assert.strictEqual(error.outcome, "exited");
      assert.notDeepEqual(error.pid, Option.some(first.pid));
      assert.isTrue(alive(first.pid));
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

  // Catches setup mode calling GitHub before the process's HTTP requests follow the proxy settings,
  // and a proxy choice that differs from the documented precedence.
  it.live.each([
    {
      name: "HTTPS_PROXY",
      environment: (proxy: string) => ({ HTTPS_PROXY: proxy }),
      settings: () => ({}),
    },
    {
      name: "Pi's httpProxy setting instead of HTTP_PROXY",
      environment: (_: string, other: string) => ({ HTTP_PROXY: other }),
      settings: (proxy: string) => ({ httpProxy: proxy }),
    },
  ])("reads the account of a personal token in setup mode through $name", (scenario) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const proxy = yield* stubProxy;
      const other = yield* stubProxy;
      yield* runCli(
        directory,
        ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
        {
          ...setupEnvironment(scenario.settings(proxy.url)),
          ...scenario.environment(proxy.url, other.url),
        },
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);

      const status = yield* run(setupStatus(directory, port));
      assert.strictEqual(status, 200);
      const log = readFileSync(instanceFiles(directory).log, "utf8");
      assert.include(proxy.tunnels, "api.github.com:443", log);
      assert.deepStrictEqual(other.tunnels, [], log);
      yield* runCli(directory, ["stop"]);
    }),
  );

  // Catches a listener that answers requests before the proxy settings are known to be valid.
  it.live("reports an invalid proxy before it listens on its port", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      // With the port occupied, a start that listens first reports the port instead of the proxy.
      yield* listening(createHttpServer(), port);
      const failed = yield* runCli(
        directory,
        ["up", "--port", String(port), "--allow-volatile-instance"],
        { ...setupEnvironment({}), HTTPS_PROXY: "invalid-proxy" },
      ).pipe(Effect.flip);
      assert.include(
        failed.message,
        "usine up did not start: could not install the HTTP dispatcher",
      );
    }),
  );
});

describe("usine up on a store of an older version", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  // Catches a backup that a start writes only after the store has the new format.
  it.live("backs up the store before the first migration", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      const port = yield* freePort;
      yield* runCli(
        directory,
        ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
        { ...setupEnvironment({}), HTTPS_PROXY: "http://127.0.0.1:1" },
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);

      const backups = yield* run(backupsOf(directory));
      assert.lengthOf(backups, 1);
      const path = join(backupsFolder(directory), backups[0] ?? "");
      const copied = yield* run(storeVersion(path));
      assert.strictEqual(copied, "old");
      const version = yield* run(storeVersion(storePath(directory)));
      assert.strictEqual(version, "current");
      const log = readFileSync(instanceFiles(directory).log, "utf8");
      assert.include(log, `Backed up the runtime store to ${realpathSync(path)}\n`);
      yield* runCli(directory, ["stop"]);
    }),
  );

  // Catches a start that migrates the store although nothing can bring the older version back.
  it.live("stops before the migration when it can't write the backup", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      const before = readFileSync(storePath(directory));
      // A file in place of the folder also stops a test run as root, which ignores permissions.
      writeFileSync(backupsFolder(directory), "");
      const port = yield* freePort;

      const failed = yield* runCli(
        directory,
        ["up", "--port", String(port), "--allow-volatile-instance"],
        { ...setupEnvironment({}), HTTPS_PROXY: "http://127.0.0.1:1" },
      ).pipe(Effect.flip);

      assert.include(
        failed.message,
        `usine up did not start: could not back up the runtime store to ${join(realpathSync(directory), ".usine", "backups", "runtime-")}`,
      );
      assert.match(failed.message, /\.sqlite \(AlreadyExists: [^)]+\)+\. Check the folder's/u);
      const version = yield* run(storeVersion(storePath(directory)));
      assert.strictEqual(version, "old");
      assert.deepStrictEqual(readFileSync(storePath(directory)), before);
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

  it.live("fail when another instance answers on the port, and name the busy port", () =>
    Effect.gen(function* () {
      const other = yield* startFixture(instanceFolder());
      const directory = instanceFolder();
      const environment = slowLsof(directory, other.pid);
      const failed = yield* runCli(
        directory,
        ["up", "--detach", "--port", String(other.launch.port), "--allow-volatile-instance"],
        environment,
      ).pipe(Effect.flip);
      assert.include(
        failed.message,
        `port ${other.launch.port} is already in use (pid ${other.pid})`,
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Stopped");
      assert.isTrue(alive(other.pid));
    }),
  );

  it.live("fail without announcing a start when usine up can't record that it answers", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const failed = yield* runCli(
        directory,
        ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
        blockRecordUpdates(directory),
      ).pipe(Effect.flip);
      assert.include(failed.message, "before it finished starting");
      assert.include(failed.message, `could not write ${realpathSync(directory)}/.usine/`);
      const log = readFileSync(instanceFiles(directory).log, "utf8");
      assert.include(log, "setup mode serves");
      assert.notInclude(log, "usine is running");
      assert.notInclude(log, "usine sign-in-link");
    }),
  );

  it.live("serve a first start whose workers all fail their check, and name each reason", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      for (const folder of ["agents", "loops"]) mkdirSync(join(directory, folder));
      // Nothing listens on port 1.
      const worker = (name: string) =>
        `  - { name: ${name}, kind: ssh, destination: usine@127.0.0.1, port: 1, root: /srv/usine }`;
      writeFileSync(
        join(directory, "usine.yaml"),
        ["version: 1", "repos: []", "workers:", worker("eu-one"), worker("eu-two"), ""].join("\n"),
      );
      const port = yield* freePort;
      yield* runCli(
        directory,
        ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
        appEnvironment(),
      );
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      const version = yield* run(adminGet(directory, port, "/api/version"));
      assert.strictEqual(version.status, 200);

      const reason = (name: string) => `Can't connect to SSH worker "${name}" at usine@127.0.0.1`;
      const readLog = Effect.sync(() => readFileSync(instanceFiles(directory).log, "utf8"));
      const log = yield* Effect.repeat(readLog, {
        until: (text) => text.includes("Worker eu-two is unavailable"),
        schedule: Schedule.spaced("50 millis"),
      }).pipe(Effect.timeout("20 seconds"));
      for (const name of ["eu-one", "eu-two"])
        assert.include(log, `Worker ${name} is unavailable: ${reason(name)}\n`);
      const { workers } = yield* run(
        adminGet(directory, port, "/api/workers").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(WorkersUnavailable)),
        ),
      );
      assert.deepStrictEqual(
        workers,
        ["eu-one", "eu-two"].map((name) => ({
          name,
          slots: { capacity: 0 },
          prerequisites: { message: reason(name) },
        })),
      );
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

it.live(
  "keeps the UI URL and API-only listener on restart",
  () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const port = yield* freePort;
      const api = "https://usine.example.test";
      const ui = "https://app.example.test";
      yield* runCli(directory, [
        "up",
        "--allow-volatile-instance",
        "--detach",
        "--host",
        "0.0.0.0",
        "--port",
        String(port),
        "--no-web",
        "--origin",
        api,
        "--ui-url",
        ui,
      ]);
      for (const restart of [false, true]) {
        if (restart) yield* runCli(directory, ["restart"]);
        const state = yield* probeInstance(directory).pipe(Effect.provide(services));
        assert(state._tag === "Running");
        pids.add(state.record.pid);
        assert.equal(state.record.launch.host, "0.0.0.0");
        const client = yield* HttpClient.HttpClient;
        for (const [path, status] of [
          ["/", 404],
          ["/usine-client.json", 404],
          ["/api/version", 200],
        ] as const) {
          const response = yield* client.get(`http://127.0.0.1:${port}${path}`);
          assert.equal(response.status, status);
        }
        const info = yield* client.get(`http://127.0.0.1:${port}/api/auth/info`);
        const body = yield* info.json;
        assert.deepInclude(body, { uiUrl: ui });
        const link = yield* runCli(directory, ["sign-in-link"]);
        assert.include(link, ui + "/sign-in#link=");
      }
      yield* runCli(directory, ["stop"]);
    }).pipe(run),
  SCENARIO_TIMEOUT_MS,
);

it.live(
  "serves another build after checking its release",
  () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const root = join(directory, "site");
      mkdirSync(root);
      writeFileSync(join(root, "index.html"), "<main>local build</main>");
      const port = yield* freePort;
      const args = ["up", "--allow-volatile-instance", "--port", String(port), "--web", root];
      const missing = yield* runCli(directory, args).pipe(Effect.flip);
      assert.include(missing.message, "build.json");
      writeFileSync(join(root, "build.json"), '{"version":"9.9.9"}');
      const wrong = yield* runCli(directory, args).pipe(Effect.flip);
      const version = yield* packageVersion();
      assert.include(wrong.message, version);
      assert.include(wrong.message, "9.9.9");
      writeFileSync(join(root, "build.json"), `{"version":"${version}"}`);
      yield* runCli(directory, [...args, "--detach"]);
      const state = yield* probeInstance(directory).pipe(Effect.provide(services));
      assert(state._tag === "Running");
      pids.add(state.record.pid);
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`http://127.0.0.1:${port}/`);
      const text = yield* response.text;
      assert.equal(text, "<main>local build</main>");
      yield* runCli(directory, ["stop"]);
    }).pipe(run),
  SCENARIO_TIMEOUT_MS,
);
