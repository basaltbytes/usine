// @module-tag timing
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, RoleName, RoleSession } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { MachineId, WorkerName } from "@usine/core/worker";
import {
  type Cause,
  Config,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Queue,
  Redacted,
  Result,
  Schema,
  Scope,
  Semaphore,
  Sink,
  Stream,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import { ChildProcessLost } from "../../src/child-host/process.ts";
import {
  AntigravityAcpServer,
  antigravityAcpServerLive,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import type {
  AntigravityClient,
  AntigravityConnection,
  AntigravityNotification,
} from "../../src/harness/antigravity/connection.ts";
import { ANTIGRAVITY_CLI_VERSION } from "../../src/harness/antigravity/descriptor.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import { catalog } from "../../src/harness/catalog.ts";
import { continuationPolicy } from "../../src/harness/continuation.ts";
import { SessionSpec, StartPrompt } from "../../src/harness/contract.ts";
import { RolePlacements, RoleSpec } from "../../src/harness/role.ts";
import { ProbeTarget } from "../../src/harness/runtime.ts";
import {
  ChildSessionJournal,
  HostLoginLock,
  RestartState,
  SessionOperationError,
  WorkingDirectory,
} from "../../src/runtime.ts";
import { collectLogs } from "../logs.ts";
import {
  LOGIN_DEFAULTS,
  makeAntigravitySpec,
  neonBrain,
  noLoginLock,
  sampleSession,
} from "./support.ts";

const encoder = new TextEncoder();
const decodeBase64 = (value: string): string => Buffer.from(value, "base64").toString("utf8");
const worker = WorkerName.make("ssh-worker");

/** Fails any effect that asks for the login lock. */
const unusedLoginLock = Layer.succeed(HostLoginLock)({
  withLock: () => () => Effect.die("took the host login lock"),
});

/** One mutex for each harness, worker, and machine. `queued` gets an item for each request. */
const makeLoginLock = Effect.gen(function* () {
  const queued = yield* Queue.unbounded<void>();
  const locks = new Map<string, Semaphore.Semaphore>();
  const lock = HostLoginLock.of({
    withLock: (harness, name, machine) => (effect) =>
      Effect.suspend(() => {
        const key = jsonKey([harness, name, Option.getOrNull(machine)]);
        const mutex = locks.get(key) ?? Semaphore.makeUnsafe(1);
        locks.set(key, mutex);
        return Queue.offer(queued, undefined).pipe(Effect.andThen(mutex.withPermit(effect)));
      }),
  });
  return { lock, queued };
});

const acpReply = (method: string): Schema.Json =>
  method === "initialize"
    ? { protocolVersion: 1 }
    : method === "session/new" || method === "session/resume"
      ? { ...sampleSession }
      : method === "session/prompt"
        ? { stopReason: "end_turn" }
        : {};

const acpConnection = (options?: Partial<AntigravityConnection>): AntigravityConnection => ({
  close: Effect.void,
  notifications: Stream.empty,
  mcpServers: [],
  notify: () => Effect.void,
  request: (_operation, method) => Effect.succeed(acpReply(method)),
  ...options,
});

const acpServer = (open: AntigravityAcpServer["Service"]["open"]) =>
  Layer.succeed(AntigravityAcpServer, {
    stop: () => Effect.void,
    runPrint: () => Effect.die("unused"),
    open,
  });

/** Reads the variables that a remote command gets as the first line of its standard input. */
const stdinVariables = (options: ChildProcess.CommandOptions) => {
  const stdin = Predicate.hasProperty(options.stdin, "stream") ? options.stdin.stream : undefined;
  if (!Stream.isStream(stdin)) return Effect.succeed({});
  return stdin.pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.map((text) =>
      Object.fromEntries(
        Array.from(decodeBase64(text).matchAll(/export (\w+)='([^']*)'/gu), ([, name, value]) => [
          name,
          value,
        ]),
      ),
    ),
  );
};

/**
 * A signed-in or signed-out `agy`, by the exit code of `agy login --status`. While `unreachable`
 * returns true for a command line, the SSH client exits with 255 instead. `env` has the variables
 * that the command gets: those of a remote command come from its standard input.
 */
const agyCli = (options: {
  readonly status: number;
  readonly stderr?: string;
  readonly version?: string;
  readonly unreachable?: (line: string) => boolean;
}) => {
  const commands: Array<{ readonly line: string; readonly env: unknown }> = [];
  const layer = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        assert(command._tag === "StandardCommand");
        const args = command.args.map((arg) =>
          Redacted.isRedacted(arg) ? Redacted.value(arg) : arg,
        );
        const line = [command.command, ...args].join(" ");
        const unreachable = options.unreachable?.(line) ?? false;
        const env =
          command.command !== "ssh"
            ? command.options.env
            : unreachable
              ? {}
              : yield* stdinVariables(command.options);
        commands.push({ line, env });
        const isStatus = line.includes("--status");
        const stdout = unreachable
          ? ""
          : line.includes("'node'")
            ? "v24.0.0"
            : isStatus
              ? ""
              : `agy ${options.version ?? ANTIGRAVITY_CLI_VERSION}`;
        const stderr = unreachable ? "No route to host" : isStatus ? (options.stderr ?? "") : "";
        const exitCode = unreachable ? 255 : isStatus ? options.status : 0;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(stdout)),
          stderr: Stream.make(encoder.encode(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
  return { commands, layer };
};

const remoteHost = RemoteShell.make({
  ssh: { command: "ssh", args: ["-o", "BatchMode=yes"] },
  sshEnvironment: { PATH: "/usr/bin" },
  destination: "usine@worker.test",
});

const remoteProbe = (options?: Partial<ProbeTarget>) =>
  ProbeTarget.make({
    host: remoteHost,
    environment: {},
    placement: "ssh",
    credential: "host-login",
    worker,
    machine: Option.none(),
    ...options,
  });

type Runtime = Effect.Success<typeof antigravityRuntime>;

const openSession = Effect.fn("HostLoginTest.openSession")(function* (
  runtime: Runtime,
  spec: SessionSpec,
) {
  const policy = yield* continuationPolicy(spec, "Hello", RestartState.make({})).pipe(
    Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
  );
  return yield* runtime.open(spec, StartPrompt.make({ text: "Hello" }), policy);
});

/**
 * An `agy acp` that appends its login variables to `$AGY_LAUNCHES`, exits during the first prompt,
 * and answers the prompt after `session/resume`.
 */
const AGY_ACP = `#!/usr/bin/env node
const fs = require("node:fs");
const { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: cli, AGY_ACP_FORCE_FILE_STORAGE: acp,
  AGY_CLI_DISABLE_AUTO_UPDATE: update } = process.env;
fs.appendFileSync(process.env.AGY_LAUNCHES, JSON.stringify({ cli, acp, update }) + "\\n");
const session = JSON.parse(process.env.AGY_SESSION);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let resumed = false;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "session/resume") resumed = true;
  if (method === "session/prompt") {
    if (!resumed) process.exit(137);
    send({ method: "session/update", params: { sessionId: session.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered answer" } } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, result: method === "initialize" ? { protocolVersion: 1 }
    : method.startsWith("session/") && method !== "session/set_mode" ? session : {} });
});
`;

describe("Antigravity file-backed host login", () => {
  it.effect("sets the login defaults only on local host-login sessions, below caller values", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened: Array<AntigravityClient> = [];
        const server = acpServer((client) =>
          Effect.sync(() => {
            opened.push(client);
            return acpConnection();
          }),
        );
        const launch = (
          credential: "host-login" | "api-key",
          environment: Record<string, string>,
          lock: Layer.Layer<HostLoginLock>,
        ) =>
          Effect.gen(function* () {
            const runtime = yield* antigravityRuntime.pipe(
              Effect.provide([server, lock, NodeServices.layer]),
            );
            const spec = makeAntigravitySpec({ credential, environment });
            yield* openSession(runtime, spec);
          });
        const hostLogin = { HOME: "/home/usine", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0" };
        const apiKey = {
          HOME: "/home/usine",
          GEMINI_API_KEY: "test-key",
          GOOGLE_GEMINI_BASE_URL: "http://llm.gw.test/google",
        };
        yield* launch("host-login", hostLogin, noLoginLock);
        yield* launch("api-key", apiKey, unusedLoginLock);
        assert.deepStrictEqual(
          opened.map(({ environment }) => environment),
          [{ ...LOGIN_DEFAULTS, ...hostLogin }, apiKey],
        );
      }),
    ),
  );

  // The owner of a remote child process reads Linux's /proc.
  it.live.skipIf(process.platform !== "linux")(
    "launches and recovers agy over SSH with the login defaults and the caller's overrides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "usine-agy-remote-" });
          const path = yield* Config.String("PATH");
          const session = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))({
            ...sampleSession,
          });
          const cwd = `${directory}/worktree`;
          const launches = `${directory}/launches`;
          yield* fs.makeDirectory(cwd);
          yield* fs.writeFileString(`${directory}/agy`, AGY_ACP, { mode: 0o755 });
          const base = makeAntigravitySpec({
            credential: "host-login",
            host: RemoteShell.make({
              ssh: {
                command: fileURLToPath(new URL("../fixtures/ssh-shim.sh", import.meta.url)),
                args: [],
              },
              sshEnvironment: { PATH: `${directory}:${path}`, HOME: directory },
              stdinEnvironment: { AGY_CLI_DISABLE_AUTO_UPDATE: Redacted.make("false") },
              destination: "usine@worker.test",
            }),
            environment: {
              AGY_ACP_FORCE_FILE_STORAGE: "0",
              AGY_LAUNCHES: launches,
              AGY_SESSION: session,
            },
            worker,
          });
          const spec = SessionSpec.make({ ...base, cwd: WorkingDirectory.make(cwd) });
          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([antigravityAcpServerLive, noLoginLock]),
          );
          const opened = yield* openSession(runtime, spec);
          const result = yield* opened.running.result;
          assert.strictEqual(result.message, "Recovered answer");
          const launch = '{"cli":"1","acp":"0","update":"false"}';
          const recorded = yield* fs.readFileString(launches);
          assert.strictEqual(recorded, `${launch}\n${launch}\n`);
        }),
      ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("25 seconds")),
    30_000,
  );

  it.effect(
    "keeps caller overrides on remote host-login completions, which run without the login lock",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        let capturedStdin = "";
        const fakeSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              assert(command._tag === "StandardCommand");
              const stdinOption = command.options.stdin;
              const stdinStream = Predicate.hasProperty(stdinOption, "stream")
                ? stdinOption.stream
                : stdinOption;
              if (Stream.isStream(stdinStream)) {
                capturedStdin = yield* stdinStream.pipe(Stream.decodeText(), Stream.mkString);
              }
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                stdin: Sink.drain,
                stdout: Stream.make(
                  encoder.encode('{"structured_output":{"ok":true},"usage":{"total_tokens":10}}'),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                unref: Effect.succeed(Effect.void),
              });
            }),
          ),
        );
        const acpLive = antigravityAcpServerLive.pipe(Layer.provide(fakeSpawner));
        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([acpLive, unusedLoginLock, fakeSpawner]),
        );

        const role = RoleSpec.make({
          name: RoleName.make("structured-probe"),
          placement: RolePlacements.make({ placements: ["ssh"], reason: "ssh" }),
          credential: Option.none(),
          nativeTools: "read",
          hostTools: false,
          persistence: "ephemeral",
          interventions: false,
          output: "structured",
        });
        const brain = neonBrain("medium");
        const admitted = admitBrain(
          catalog,
          role,
          brain,
          AdmissionContext.make({ placement: "ssh", credential: "host-login" }),
        );
        assert(Result.isSuccess(admitted));
        const spec = SessionSpec.make({
          session: RoleSession.make({
            id: AgentSessionId.make("comp-remote-1"),
            role: role.name,
            agent: AgentName.make("reviewer"),
            brain,
          }),
          admitted: admitted.success,
          host: RemoteShell.make({
            ssh: { command: "ssh", args: [] },
            sshEnvironment: {},
            stdinEnvironment: { AGY_CLI_DISABLE_AUTO_UPDATE: Redacted.make("false") },
            destination: "usine@worker.test",
          }),
          worker: WorkerName.make("ssh-worker"),
          machine: Option.none(),
          cwd: WorkingDirectory.make("/tmp/ws"),
          environment: { CUSTOM_FLAG: "yes", AGY_ACP_FORCE_FILE_STORAGE: "0" },
        });
        const completion = yield* runtime.complete(
          spec,
          "Reply ok",
          Schema.Struct({ ok: Schema.Boolean }),
        );
        assert.deepStrictEqual(completion.value, { ok: true });

        const exported = decodeBase64(capturedStdin.trim());
        assert.include(exported, "export AGY_CLI_DISABLE_AUTO_UPDATE='false'");
        assert.include(exported, "export AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'");
        assert.include(exported, "export AGY_ACP_FORCE_FILE_STORAGE='0'");
        assert.include(exported, "export CUSTOM_FLAG='yes'");
      }),
  );

  it.effect("names the sign-in command when agy reports no login, before any ACP session", () =>
    Effect.gen(function* () {
      const cli = agyCli({ status: 1 });
      const runtime = yield* antigravityRuntime.pipe(
        Effect.provide([acpServer(() => Effect.die("opened ACP")), noLoginLock, cli.layer]),
      );
      const remote = yield* runtime.preflight(
        neonBrain(),
        remoteProbe({ modelHost: Effect.succeedSome(remoteHost), modelPolicy: "report" }),
      );
      assert(remote._tag === "HarnessUnavailableError");
      assert.strictEqual(remote.capability, "login");
      assert.include(remote.message, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser");

      const overrides = { AGY_CLI_DISABLE_AUTO_UPDATE: "false" };
      yield* runtime.preflight(
        neonBrain(),
        remoteProbe({
          host: RemoteShell.make({
            ...remoteHost,
            stdinEnvironment: {
              AGY_CLI_DISABLE_AUTO_UPDATE: Redacted.make(overrides.AGY_CLI_DISABLE_AUTO_UPDATE),
            },
          }),
        }),
      );
      const overSsh = cli.commands.filter(({ line }) => line.includes("'agy'"));
      assert.deepStrictEqual(
        overSsh.map(({ line, env }) => [line.includes("'login' '--status'"), env]),
        [
          [false, LOGIN_DEFAULTS],
          [true, LOGIN_DEFAULTS],
          [false, { ...LOGIN_DEFAULTS, ...overrides }],
          [true, { ...LOGIN_DEFAULTS, ...overrides }],
        ],
      );

      cli.commands.length = 0;
      const local = yield* runtime.preflight(
        neonBrain(),
        remoteProbe({
          host: LocalProcess.make({}),
          environment: { PATH: "/usr/bin" },
          placement: "local",
        }),
      );
      assert.strictEqual(local._tag, "HarnessUnavailableError");
      const env = { ...LOGIN_DEFAULTS, PATH: "/usr/bin" };
      assert.deepStrictEqual(cli.commands, [
        { line: "agy --version", env },
        { line: "agy login --status", env },
      ]);
    }),
  );

  it.effect("reports a failed status command without the text that agy printed", () => {
    const sentinel = "diagnostic-sentinel-1f7c";
    const logs = collectLogs(["Debug", "Info", "Warn", "Error"]);
    return Effect.gen(function* () {
      const runtime = yield* antigravityRuntime.pipe(
        Effect.provide([
          acpServer(() => Effect.die("opened ACP")),
          noLoginLock,
          agyCli({ status: 2, stderr: sentinel }).layer,
        ]),
      );
      const crashed = yield* runtime.preflight(neonBrain(), remoteProbe());
      assert(crashed._tag === "HarnessUnavailableError");
      assert.strictEqual(crashed.capability, "login");
      assert.strictEqual(
        crashed.message,
        "agy login --status failed. Check the antigravity installation and login on the worker.",
      );
      const text = inspect(logs.records, { depth: Infinity });
      assert.include(text, "exitCode: 2");
      assert.notInclude(text, sentinel);
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("lists models through the model host, with the login defaults", () =>
    Effect.gen(function* () {
      const opened: Array<Record<string, string>> = [];
      const runtime = yield* antigravityRuntime.pipe(
        Effect.provide([
          acpServer(({ host }) =>
            Effect.sync(() => {
              assert(host._tag === "RemoteShell");
              opened.push(
                Object.fromEntries(
                  Object.entries(host.stdinEnvironment ?? {}).map(([name, value]) => [
                    name,
                    Redacted.value(value),
                  ]),
                ),
              );
              return acpConnection();
            }),
          ),
          noLoginLock,
          agyCli({ status: 0 }).layer,
        ]),
      );
      const proxy = { HTTPS_PROXY: "http://model-proxy.test" };
      const ready = yield* runtime.preflight(
        neonBrain(),
        remoteProbe({
          modelHost: Effect.succeedSome(
            RemoteShell.make({
              ...remoteHost,
              stdinEnvironment: { HTTPS_PROXY: Redacted.make(proxy.HTTPS_PROXY) },
            }),
          ),
          modelPolicy: "report",
        }),
      );
      assert(ready._tag === "HarnessReady" && Option.isSome(ready.models));
      assert.deepStrictEqual(ready.models.value.models, [
        ModelId.make("gemini-4-neon"),
        ModelId.make("gemini-4-carbon"),
        ModelId.make("gemini-3.1-pro"),
      ]);
      assert.deepStrictEqual(opened, [{ ...LOGIN_DEFAULTS, ...proxy }]);
    }),
  );

  for (const credential of ["api-key", "gateway", "gateway-api-key"] as const)
    it.effect(`accepts a signed-out CLI on the ${credential} route, without the login lock`, () =>
      Effect.gen(function* () {
        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([
            acpServer(() => Effect.die("opened ACP")),
            unusedLoginLock,
            agyCli({ status: 1 }).layer,
          ]),
        );
        const readiness = yield* runtime.preflight(neonBrain(), remoteProbe({ credential }));
        assert.strictEqual(readiness._tag, "HarnessReady");
      }),
    );

  it.effect("refuses an outdated CLI before it checks the login", () =>
    Effect.gen(function* () {
      const runtime = yield* antigravityRuntime.pipe(
        Effect.provide([
          acpServer(() => Effect.die("opened ACP")),
          noLoginLock,
          agyCli({ status: 1, version: "1.6.4" }).layer,
        ]),
      );
      const outdated = yield* runtime.preflight(neonBrain(), remoteProbe());
      assert(outdated._tag === "HarnessUnavailableError");
      assert.strictEqual(outdated.capability, "version");
      assert.include(outdated.message, "agy 1.6.4");
    }),
  );

  for (const { outage, unreachable, readiness } of [
    { outage: "the worker", unreachable: () => true, readiness: "SessionOperationError" },
    {
      outage: "only the ACP server",
      unreachable: (line: string) => line.includes("/tmp/workspace"),
      readiness: "HarnessReady",
    },
  ])
    it.effect(`fails a launch that can't reach ${outage}, then runs the waiting preflight`, () => {
      const logs = collectLogs(["Info"]);
      return Effect.scoped(
        Effect.gen(function* () {
          const { lock, queued } = yield* makeLoginLock;
          const cli = agyCli({ status: 0, unreachable });
          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([
              antigravityAcpServerLive.pipe(Layer.provide(cli.layer)),
              Layer.succeed(HostLoginLock, lock),
              cli.layer,
            ]),
          );
          const machine = Option.some(MachineId.make("m-1"));
          const spec = makeAntigravitySpec({
            credential: "host-login",
            remote: true,
            worker,
            machine,
          });
          const launch = yield* openSession(runtime, spec).pipe(Effect.flip, Effect.forkScoped);
          yield* Queue.take(queued);
          const check = yield* runtime
            .preflight(neonBrain(), remoteProbe({ machine }))
            .pipe(Effect.catch(Effect.succeed), Effect.forkScoped);
          yield* Queue.take(queued);
          const probes = () => cli.commands.filter(({ line }) => line.includes("--version"));

          yield* TestClock.adjust("59 seconds");
          assert.isUndefined(launch.pollUnsafe());
          assert.lengthOf(probes(), 0);
          const text = inspect(logs.records, { depth: Infinity, breakLength: Infinity });
          assert.include(
            text,
            "'Waiting for the host login lock to check the Antigravity login', { harness: 'antigravity', worker: 'ssh-worker', machine: 'm-1' }",
          );

          yield* TestClock.adjust("10 seconds");
          const failure = yield* Fiber.join(launch);
          assert.include(failure.message, "within 60 seconds");
          assert.strictEqual((yield* Fiber.join(check))._tag, readiness);
          const attempts = cli.commands.length;
          yield* TestClock.adjust("5 minutes");
          assert.lengthOf(cli.commands, attempts, "the failed launch stops connecting");
        }),
      ).pipe(Effect.provide(logs.layer));
    });

  it.effect(
    "keeps launches and preflights of one login waiting until a slow startup succeeds",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { lock, queued } = yield* makeLoginLock;
          const opened: Array<string> = [];
          const server = acpServer(({ cwd }) =>
            Effect.sync(() => {
              opened.push(cwd);
              return cwd === "/slow"
                ? acpConnection({
                    request: (_operation, method) =>
                      Effect.succeed(acpReply(method)).pipe(
                        Effect.delay(
                          method === "initialize"
                            ? "15 seconds"
                            : method === "session/new"
                              ? "20 seconds"
                              : method === "session/set_mode"
                                ? "35 seconds"
                                : 0,
                        ),
                      ),
                  })
                : acpConnection();
            }),
          );
          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([
              server,
              Layer.succeed(HostLoginLock, lock),
              agyCli({ status: 0 }).layer,
            ]),
          );
          const machine = Option.some(MachineId.make("m-1"));
          const launch = (cwd: string, on: typeof machine) =>
            Effect.gen(function* () {
              const base = makeAntigravitySpec({
                credential: "host-login",
                environment: { HOME: "/home/usine" },
                worker,
                machine: on,
              });
              const spec = SessionSpec.make({ ...base, cwd: WorkingDirectory.make(cwd) });
              return yield* openSession(runtime, spec);
            }).pipe(Effect.tap(Queue.take(queued)), Effect.forkScoped);

          const slow = yield* launch("/slow", machine);
          yield* TestClock.adjust(0);
          const next = yield* launch("/next", machine);
          const check = yield* runtime
            .preflight(neonBrain(), remoteProbe({ machine }))
            .pipe(Effect.forkScoped);
          const other = yield* launch("/other-machine", Option.some(MachineId.make("m-2")));
          yield* Fiber.join(other);

          yield* TestClock.adjust("69 seconds");
          assert.deepStrictEqual(opened, ["/slow", "/other-machine"]);
          assert.isUndefined(check.pollUnsafe());

          yield* TestClock.adjust("1 second");
          yield* Fiber.join(slow);
          yield* Fiber.join(next);
          const readiness = yield* Fiber.join(check);
          assert.strictEqual(readiness._tag, "HarnessReady");
          assert.deepStrictEqual(opened, ["/slow", "/other-machine", "/next"]);
        }),
      ),
  );

  for (const outcome of ["failed", "interrupted"] as const)
    it.effect(
      `starts a queued launch once the process of a startup that ${outcome === "failed" ? "failed" : "was interrupted"} stopped`,
      () => {
        const logs = collectLogs(["Info"]);
        return Effect.scoped(
          Effect.gen(function* () {
            const { lock, queued } = yield* makeLoginLock;
            const events: Array<string> = [];
            const starting = yield* Deferred.make<void>();
            const refuse = yield* Deferred.make<void>();
            const server = acpServer(() =>
              Effect.gen(function* () {
                const first = events.length === 0;
                const name = first ? "first" : "second";
                events.push(`${name} opened`);
                yield* Effect.addFinalizer(() =>
                  Effect.sleep(first ? "2 seconds" : 0).pipe(
                    Effect.andThen(Effect.sync(() => events.push(`${name} stopped`))),
                  ),
                );
                return first
                  ? acpConnection({
                      request: () =>
                        Deferred.succeed(starting, undefined).pipe(
                          Effect.andThen(Deferred.await(refuse)),
                          Effect.andThen(
                            SessionOperationError.make({
                              operation: "launch",
                              sessionId: Option.none(),
                              message: "refused",
                              cause: "refused",
                            }),
                          ),
                        ),
                    })
                  : acpConnection();
              }),
            );
            const runtime = yield* antigravityRuntime.pipe(
              Effect.provide([server, Layer.succeed(HostLoginLock, lock), NodeServices.layer]),
            );
            const machine = Option.some(MachineId.make("m-1"));
            const spec = makeAntigravitySpec({ credential: "host-login", worker, machine });
            const launch = openSession(runtime, spec);
            const first = yield* launch.pipe(Effect.forkScoped);
            yield* Deferred.await(starting);
            const second = yield* launch.pipe(Effect.forkScoped);
            yield* Effect.all([Queue.take(queued), Queue.take(queued)]);

            const ended = yield* (
              outcome === "failed" ? Deferred.succeed(refuse, undefined) : Fiber.interrupt(first)
            ).pipe(Effect.forkScoped);
            yield* TestClock.adjust("2 seconds");
            yield* Fiber.join(ended);
            const firstExit = yield* Fiber.await(first);
            assert.isTrue(Exit.isFailure(firstExit));
            yield* Fiber.join(second);
            assert.deepStrictEqual(events, ["first opened", "first stopped", "second opened"]);
            const text = inspect(logs.records, { depth: Infinity, breakLength: Infinity });
            assert.include(
              text,
              `{ sessionId: '${spec.session.id}', worker: 'ssh-worker', machine: 'm-1', hostLogin: true, outcome: '${outcome}' }`,
            );
          }),
        ).pipe(Effect.provide(logs.layer));
      },
    );

  it.effect("closes a session whose recovery waits for the login lock", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { lock, queued } = yield* makeLoginLock;
        const notifications = yield* Queue.make<
          AntigravityNotification,
          SessionOperationError | Cause.Done
        >();
        let opens = 0;
        const server = acpServer(() =>
          Effect.sync(() => {
            opens += 1;
            return acpConnection({
              notifications: Stream.fromQueue(notifications),
              request: (_operation, method) =>
                method === "session/prompt" ? Effect.never : Effect.succeed(acpReply(method)),
            });
          }),
        );
        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([server, Layer.succeed(HostLoginLock, lock), NodeServices.layer]),
        );
        const spec = makeAntigravitySpec({ credential: "host-login", remote: true, worker });
        const session = yield* Scope.make();
        yield* openSession(runtime, spec).pipe(Scope.provide(session));
        yield* lock
          .withLock(
            spec.session.brain.harness,
            worker,
            Option.none(),
          )(Effect.never)
          .pipe(Effect.forkScoped);
        yield* Effect.all([Queue.take(queued), Queue.take(queued)]);

        yield* Queue.fail(
          notifications,
          SessionOperationError.make({
            operation: "stream",
            sessionId: Option.some(spec.session.id),
            message: "lost",
            cause: ChildProcessLost.make({ exitCode: 137, stderrTail: "killed" }),
          }),
        );
        yield* Queue.take(queued);
        yield* Scope.close(session, Exit.void);
        assert.strictEqual(opens, 1);
      }),
    ),
  );
});
