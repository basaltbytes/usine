import { jsonKey } from "@usine/core/json-key";
import { type Brand, Deferred, Duration, Effect, Layer, Option, Schedule, Schema } from "effect";
// The test fixture uses native subprocess handles and synchronous process operations.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  // The synchronous fixture filesystem has no Effect FileSystem equivalent.
  // @effect-diagnostics-next-line nodeBuiltinImport:off
} from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { afterEach, assert } from "@effect/vitest";
import { appPrivateKey } from "../support/app-key.ts";
import { freePort } from "../support/port.ts";
import { type ServerOrigin } from "../../src/deployment.ts";
import { LifecycleOptions, type UpLogLevel } from "../../src/cli.ts";
import { startDetached } from "../../src/detach.ts";
import { readStartAnswer } from "../../src/instance/operator-api.ts";
import { InstanceLaunch, ProcessId, instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";

/** Limits one CLI command. */
const COMMAND_TIMEOUT = Duration.seconds(60);
/** Limits a test that runs several commands in turn, each with its own `COMMAND_TIMEOUT`. */
export const SCENARIO_TIMEOUT_MS = 180_000;
export const FIXTURE = fileURLToPath(new URL("../fixtures/instance.mjs", import.meta.url));
export const CLI = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const LOCK_READER = fileURLToPath(new URL("../fixtures/lock-reader.mjs", import.meta.url));

const folders: Array<string> = [];
export const pids = new Set<number>();

export const registerLifecycleCleanup = () => {
  afterEach(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The process has exited.
      }
    }
    pids.clear();
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
};

export const instanceFolder = () => {
  const folder = mkdtempSync(join(tmpdir(), "usine-lifecycle-"));
  folders.push(folder);
  return InstanceDirectory.make(folder);
};

export const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer);

export const run = <A, E>(
  effect: Effect.Effect<A, E, NodeServices.NodeServices | HttpClient.HttpClient>,
) => effect.pipe(Effect.provide(services));

export const options = (seconds: number, wait = false) =>
  LifecycleOptions.make({ timeout: Option.some(Duration.seconds(seconds)), wait });

/** The fallback launch of a restart that must find the instance record. */
export const recordedOnly = Effect.die(new Error("usine restart used the fallback launch"));

export const fixtureLaunch = (
  script = FIXTURE,
  logLevel: UpLogLevel = "Info",
  origin = Option.none<ServerOrigin>(),
) =>
  Effect.gen(function* () {
    return InstanceLaunch.make({
      node: process.execPath,
      nodeOptions: ["--experimental-strip-types", "--no-warnings"],
      script,
      port: yield* freePort,
      origin,
      logLevel,
      allowVolatileInstance: false,
    });
  });

/** Starts the fixture in the background, the way `usine restart` starts `usine up`. */
export const startFixture = (
  directory: InstanceDirectory,
  script = FIXTURE,
  logLevel: UpLogLevel = "Info",
  origin = Option.none<ServerOrigin>(),
) =>
  Effect.gen(function* () {
    const launch = yield* fixtureLaunch(script, logLevel, origin);
    const { pid } = yield* run(startDetached(directory, launch, Duration.seconds(30)));
    pids.add(pid);
    return { pid, launch };
  });

/** The environment of an instance with a GitHub App, whose requests to GitHub can't leave. */
export const appEnvironment = () => ({
  ...process.env,
  USINE_GITHUB_APP_ID: "4242",
  USINE_GITHUB_PRIVATE_KEY: appPrivateKey(),
  HTTPS_PROXY: "http://127.0.0.1:1",
});

class CliCommandFailed extends Schema.TaggedError<
  CliCommandFailed,
  Brand.Brand<"CliCommandFailed">
>()("CliCommandFailed", {
  message: Schema.String,
}) {}

/**
 * Runs the `usine` CLI in `directory` and returns its standard output, or fails with its standard
 * error if it fails or runs longer than `COMMAND_TIMEOUT` on the test's clock. Asynchronous, so this
 * process reaps the instance processes it started.
 */
export const runCli = Effect.fn("test.runCli")(function* (
  directory: InstanceDirectory,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const ended = yield* Deferred.make<string, CliCommandFailed>();
  const reject = (message: string) =>
    Deferred.doneUnsafe(ended, Effect.fail(CliCommandFailed.make({ message })));
  const command = yield* Effect.acquireRelease(
    Effect.sync(() =>
      execFile(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", CLI, ...args],
        { cwd: directory, env: environment },
        (error, stdout, stderr) => {
          if (error === null) Deferred.doneUnsafe(ended, Effect.succeed(stdout));
          else if (error.killed === true)
            reject(
              `usine ${args[0]} didn't end within ${Duration.toSeconds(COMMAND_TIMEOUT)} seconds\n${stderr}`,
            );
          else reject(stderr);
        },
      ),
    ),
    (child) => Effect.sync(() => child.kill()),
  );
  yield* Effect.sleep(COMMAND_TIMEOUT).pipe(
    Effect.andThen(Effect.sync(() => command.kill())),
    Effect.forkScoped,
  );
  return yield* Deferred.await(ended);
}, Effect.scoped);

/**
 * Waits until the instance answers requests, and so listens for a stop. It writes its record before
 * that, and a stop that arrives in between ends the process without a handover. Fails with the output
 * of `server` when it exits first, or after 40 seconds, because the real CLI starts slowly on a
 * loaded machine.
 */
export const started = Effect.fn("test.started")(function* (
  directory: InstanceDirectory,
  server: { readonly isAlive: () => boolean; readonly output: () => string },
) {
  const answers = yield* probeInstance(directory).pipe(
    Effect.flatMap((state) =>
      state._tag === "Running"
        ? Effect.map(readStartAnswer(state.record.launch), Option.isSome)
        : Effect.succeed(false),
    ),
    Effect.repeat({
      schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "40 seconds" })),
      until: (answered) => answered || !server.isAlive(),
    }),
    Effect.provide(services),
  );
  assert(answers, `the instance didn't start\n${server.output()}`);
});

/**
 * Waits until the instance recorded its first signal, while its handover is held. Fails after 20
 * seconds, before the scenario's own timeout.
 */
export const handingOver = Effect.fn("test.handingOver")(function* (directory: InstanceDirectory) {
  const state = yield* probeInstance(directory).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("50 millis").pipe(Schedule.upTo({ duration: "20 seconds" })),
      until: (current) => current._tag === "Running" && current.record.stoppingSince !== undefined,
    }),
    Effect.provide(services),
  );
  assert(state._tag === "Running", "the instance stopped without waiting for its handover");
  assert(state.record.stoppingSince !== undefined, "the instance recorded no signal");
});

/**
 * Starts `script` with a pipe as its standard input. By default, it takes its stop requests there,
 * as the server of the desktop app does on Windows. `requests` replaces the variable that this
 * process inherited, also when it is empty.
 */
export const startWithInput = Effect.fn("test.startWithInput")(function* (
  directory: InstanceDirectory,
  script: string,
  args: ReadonlyArray<string>,
  requests: { readonly USINE_STOP_REQUESTS?: string } = { USINE_STOP_REQUESTS: "stdin" },
) {
  const exited = yield* Deferred.make<number | null>();
  // A variable that the caller of the test run set must not reach a server that gets none.
  const { USINE_STOP_REQUESTS: _, ...inherited } = process.env;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", script, "up", ...args],
    {
      cwd: directory,
      env: { ...inherited, ...requests },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  assert(child.pid !== undefined, "the process didn't start");
  pids.add(child.pid);
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
  child.on("exit", (code) => Deferred.doneUnsafe(exited, Effect.succeed(code)));
  return {
    pid: ProcessId.make(child.pid),
    write: (text: string) => Effect.sync(() => child.stdin.write(text)),
    exited: Deferred.await(exited).pipe(Effect.timeout("20 seconds")),
    isAlive: () => child.exitCode === null && child.signalCode === null,
    /** What the process wrote to its standard output and standard error so far. */
    output: () => output,
  };
});

/** Starts a process that reads the instance lock without a pause, and waits for its first read. */
export const readLock = Effect.fn("test.readLock")(function* (directory: InstanceDirectory) {
  const { folder, lock } = instanceFiles(directory);
  mkdirSync(folder, { recursive: true });
  writeFileSync(lock, "");
  const reading = yield* Deferred.make<void>();
  const child = spawn(process.execPath, ["--no-warnings", LOCK_READER, lock], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  assert(child.pid !== undefined, "the process didn't start");
  pids.add(child.pid);
  child.stdout.once("data", () => Deferred.doneUnsafe(reading, Effect.void));
  yield* Deferred.await(reading).pipe(Effect.timeout("20 seconds"));
});

/** Returns the environment for a CLI that finds the fake commands in `bin` first. */
const environmentWith = (bin: string): NodeJS.ProcessEnv =>
  // @effect-diagnostics-next-line processEnv:off -- CLI subprocesses inherit the host environment.
  ({ ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` });

/**
 * Writes an `lsof` that answers `holder` after a second, and returns the environment for the CLI.
 * `usine up` holds the instance while `lsof` looks up the process that has its port, so a command
 * that waits for the start polls several times meanwhile.
 */
export const slowLsof = (directory: InstanceDirectory, holder: ProcessId) => {
  const bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\nsleep 1\necho ${holder}\n`, { mode: 0o755 });
  return environmentWith(bin);
};

/**
 * Gives the instance a personal GitHub identity, whose `gh` fails, so that `usine up` serves setup
 * mode. `usine up` runs `gh` once it holds the instance and before it answers. `gh` then puts a
 * folder where `usine up` stages its next record, so every later write of the record fails. Returns
 * the environment for the CLI.
 */
export const blockRecordUpdates = (directory: InstanceDirectory) => {
  const bin = join(directory, "bin");
  for (const folder of [bin, join(directory, "agents"), join(directory, "loops")])
    mkdirSync(folder);
  writeFileSync(
    join(directory, "usine.yaml"),
    "version: 1\nrepos: []\ngithub:\n  identity: personal\n",
  );
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\nmkdir -p ".usine/instance.json.$(cat .usine/instance.pid)"\nexit 1\n',
    { mode: 0o755 },
  );
  const { USINE_GITHUB_TOKEN: _, ...environment } = environmentWith(bin);
  return environment;
};

export const UNIT = "usine-test.service";

/**
 * Writes a `systemctl` that acts as systemd would for `UNIT` running the fixture in `directory`,
 * and logs its arguments to `systemctl.log` there. `show` reports the PID in `.usine/instance.pid`
 * as the main one, unless `systemctl-other-main` exists; `stop` sends it `SIGTERM`; and `start`
 * starts the fixture with `launch`'s port in the background. Once that process exits, `show` reports
 * a failed service. With `systemctl-failing`, `start`
 * starts nothing and `show` reports a service that waits to restart. With `systemctl-start-fails`,
 * `start` also fails, as for a `Type=exec` service whose command can't run. With
 * `systemctl-denied`, every verb but `show` fails as without the permission to manage the service.
 * Returns the environment for the CLI. The script is in `bin` under `parent`, which must be on a
 * file system that allows execution: `/dev/shm` can be mounted with `noexec`.
 */
export const fakeSystemctl = (
  directory: InstanceDirectory,
  launch: InstanceLaunch,
  parent: string = directory,
) => {
  const bin = join(parent, "bin");
  mkdirSync(bin);
  const script = join(bin, "systemctl");
  writeFileSync(
    script,
    `#!${process.execPath}
const { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const directory = ${jsonKey(directory)};
const args = process.argv.slice(2);
appendFileSync(join(directory, "systemctl.log"), args.join(" ") + "\\n");
const flag = (name) => existsSync(join(directory, name));
const pidFile = join(directory, ".usine", "instance.pid");
const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0);
const startedFile = join(directory, "systemctl-started");
const exited = () => {
  if (!existsSync(startedFile)) return false;
  try {
    return !process.kill(Number(readFileSync(startedFile, "utf8")), 0);
  } catch {
    return true;
  }
};
const verb = args[0];
if (verb !== "show" && flag("systemctl-denied")) {
  console.error("Failed to " + verb + " " + args.at(-1) + ": Access denied");
  process.exit(4);
}
if (verb === "show" && args.includes("--property=MainPID")) {
  console.log(flag("systemctl-other-main") ? 1 : pid());
} else if (verb === "show") {
  const failing = flag("systemctl-failing") || flag("systemctl-start-fails");
  const [active, sub] = failing ? ["activating", "auto-restart"] : exited() ? ["failed", "failed"] : ["active", "running"];
  console.log("ActiveState=" + active + "\\nSubState=" + sub);
} else if (verb === "stop" && pid() !== 0) {
  process.kill(pid(), "SIGTERM");
} else if (verb === "start" && flag("systemctl-start-fails")) {
  console.error("Job for " + args.at(-1) + " failed because the control process exited with error code.");
  process.exit(1);
} else if (verb === "start" && !flag("systemctl-failing")) {
  const log = openSync(join(directory, ".usine", "usine.log"), "a");
  const child = spawn(${jsonKey(launch.node)}, ${jsonKey([...launch.nodeOptions, launch.script, "up", "--port", String(launch.port)])}, { cwd: directory, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  writeFileSync(startedFile, String(child.pid));
}
`,
  );
  chmodSync(script, 0o755);
  return environmentWith(bin);
};

export const systemctlCalls = (directory: InstanceDirectory) =>
  readFileSync(join(directory, "systemctl.log"), "utf8").trim().split("\n");

export const LAUNCHD_SERVICE = "gui/501/dev.usine-test";

export const fakeLaunchctl = (directory: InstanceDirectory, launch: InstanceLaunch) => {
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const script = join(bin, "launchctl");
  writeFileSync(
    script,
    `#!${process.execPath}
const { appendFileSync, existsSync, openSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const directory = ${jsonKey(directory)};
const args = process.argv.slice(2);
appendFileSync(join(directory, "launchctl.log"), args.join(" ") + "\\n");
const file = (name) => join(directory, name);
const flag = (name) => existsSync(file(name));
const pidFile = file(".usine/instance.pid");
const pid = () => flag(".usine/instance.pid") ? Number(readFileSync(pidFile, "utf8")) : 0;
if (flag("launchctl-denied")) { console.error("Operation not permitted"); process.exit(1); }
if (args[0] === "print") {
  if (flag("launchctl-unloaded")) process.exit(113);
  if (flag("launchctl-failing")) console.log("state = spawn scheduled\\nlast exit code = 1");
  else console.log("state = running\\npid = " + (flag("launchctl-other-main") ? 1 : pid()));
} else if (args[0] === "bootout") {
  writeFileSync(file("launchctl-unloaded"), "");
  if (pid() !== 0) process.kill(pid(), "SIGTERM");
  if (flag("launchctl-in-progress")) process.exit(36);
} else if (args[0] === "bootstrap") {
  if (!flag("launchctl-unloaded")) process.exit(5);
  rmSync(file("launchctl-unloaded"));
} else if (args[0] === "kickstart" && !flag("launchctl-failing")) {
  const log = openSync(file(".usine/usine.log"), "a");
  spawn(${jsonKey(launch.node)}, ${jsonKey([...launch.nodeOptions, launch.script, "up", "--port", String(launch.port)])}, { cwd: directory, detached: true, stdio: ["ignore", log, log] }).unref();
}
`,
  );
  chmodSync(script, 0o755);
  writeFileSync(join(directory, ".env"), `USINE_LAUNCHD_SERVICE=${LAUNCHD_SERVICE}\n`);
  return environmentWith(bin);
};

export const pid1OfAnotherUser =
  process.platform === "linux" && statSync("/proc/1").uid !== process.getuid?.();

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
