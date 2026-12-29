// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, RoleName, RoleSession } from "@usine/core/agent/session";
import { MachineId, WorkerName } from "@usine/core/worker";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
  Semaphore,
  Sink,
  Stream,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import {
  type ChildHost,
  LocalProcess,
  RemoteShell,
  STDIN_ENVIRONMENT_PREFIX,
} from "../../src/child-host/child-host.ts";
import { withAntigravityHostLogin } from "../../src/harness/antigravity/acp-server.ts";
import {
  AntigravityAcpServer,
  antigravityAcpServerLive,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import type {
  AntigravityClient,
  AntigravityConnection,
} from "../../src/harness/antigravity/connection.ts";
import {
  ANTIGRAVITY_CLI_VERSION,
  ANTIGRAVITY_HOST_LOGIN_ENV,
} from "../../src/harness/antigravity/descriptor.ts";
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
  WorkingDirectory,
} from "../../src/runtime.ts";
import { makeAntigravitySpec, neonBrain, noLoginLock, sampleSession } from "./support.ts";

const readStdinVar = (host: ChildHost, key: string): string | undefined => {
  if (host._tag === "LocalProcess") return undefined;
  const entry = host.stdinEnvironment?.[key];
  return entry === undefined ? undefined : Redacted.value(entry);
};

const decodeBase64 = (value: string): string => Buffer.from(value, "base64").toString("utf8");

describe("Antigravity file-backed host login", () => {
  it("injects file-backed host-login environment without overriding caller values", () => {
    const localWithPath = withAntigravityHostLogin(LocalProcess.make({}), { PATH: "/usr/bin" });
    assert.deepStrictEqual(localWithPath.environment, {
      ...ANTIGRAVITY_HOST_LOGIN_ENV,
      PATH: "/usr/bin",
    });

    const localWithOverrides = withAntigravityHostLogin(LocalProcess.make({}), {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
    });
    assert.deepStrictEqual(localWithOverrides.environment, {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
    });

    const remote = RemoteShell.make({
      ssh: { command: "ssh", args: [] },
      sshEnvironment: {},
      stdinEnvironment: { AGY_CLI_DISABLE_AUTO_UPDATE: Redacted.make("false") },
      destination: "usine@worker.test",
    });
    const resolvedRemote = withAntigravityHostLogin(remote, {});
    assert.deepStrictEqual(resolvedRemote.environment, {});
    assert.strictEqual(readStdinVar(resolvedRemote.host, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"), "1");
    assert.strictEqual(readStdinVar(resolvedRemote.host, "AGY_ACP_FORCE_FILE_STORAGE"), "1");
    assert.strictEqual(readStdinVar(resolvedRemote.host, "AGY_CLI_DISABLE_AUTO_UPDATE"), "false");
  });

  it.effect(
    "injects host-login env on host-login sessions but keeps api-key route env intact",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const openedClients: Array<AntigravityClient> = [];
          const fakeServer = Layer.succeed(AntigravityAcpServer, {
            stop: () => Effect.void,
            runPrint: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
            open: (client) =>
              Effect.sync((): AntigravityConnection => {
                openedClients.push(client);
                return {
                  close: Effect.void,
                  notifications: Stream.empty,
                  mcpServers: [],
                  notify: () => Effect.void,
                  request: (_op, method) =>
                    Effect.succeed(
                      method === "initialize"
                        ? { protocolVersion: 1 }
                        : method === "session/new"
                          ? sampleSession
                          : method === "session/prompt"
                            ? { stopReason: "end_turn" }
                            : {},
                    ),
                };
              }),
          });
          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([fakeServer, noLoginLock, NodeServices.layer]),
          );

          const hostLoginSpec = makeAntigravitySpec({
            credential: "host-login",
            environment: { HOME: "/home/usine", PATH: "/usr/bin" },
          });
          const hostLoginPolicy = yield* continuationPolicy(
            hostLoginSpec,
            "Hello",
            RestartState.make({}),
          ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));
          yield* runtime.open(hostLoginSpec, StartPrompt.make({ text: "Hello" }), hostLoginPolicy);

          const apiKeySpec = makeAntigravitySpec({
            credential: "api-key",
            environment: {
              HOME: "/home/usine",
              GEMINI_API_KEY: "test-key",
              GOOGLE_GEMINI_BASE_URL: "http://llm.gw.test/google",
            },
          });
          const apiKeyPolicy = yield* continuationPolicy(
            apiKeySpec,
            "Hello",
            RestartState.make({}),
          ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));
          yield* runtime.open(apiKeySpec, StartPrompt.make({ text: "Hello" }), apiKeyPolicy);

          const [hostLoginClient, apiKeyClient] = openedClients;
          assert(hostLoginClient !== undefined && apiKeyClient !== undefined);
          assert.deepStrictEqual(hostLoginClient.environment, {
            ...ANTIGRAVITY_HOST_LOGIN_ENV,
            HOME: "/home/usine",
            PATH: "/usr/bin",
          });
          assert.deepStrictEqual(apiKeyClient.environment, {
            HOME: "/home/usine",
            GEMINI_API_KEY: "test-key",
            GOOGLE_GEMINI_BASE_URL: "http://llm.gw.test/google",
          });
        }),
      ),
  );

  it.effect(
    "preserves caller stdinEnvironment overrides on remote host-login completions without holding HostLoginLock",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        let capturedStdin = "";
        let lockAcquisitions = 0;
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
        const countingLock = Layer.succeed(HostLoginLock)({
          withLock: () => (effect) =>
            Effect.suspend(() => {
              lockAcquisitions += 1;
              return effect;
            }),
        });
        const acpLive = antigravityAcpServerLive.pipe(Layer.provide(fakeSpawner));
        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([acpLive, countingLock, fakeSpawner]),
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
          environment: { CUSTOM_FLAG: "yes" },
        });
        const completion = yield* runtime.complete(
          spec,
          "Reply ok",
          Schema.Struct({ ok: Schema.Boolean }),
        );
        assert.deepStrictEqual(completion.value, { ok: true });
        assert.strictEqual(lockAcquisitions, 0);

        const exported = decodeBase64(capturedStdin.trim());
        assert.include(exported, "export AGY_CLI_DISABLE_AUTO_UPDATE='false'");
        assert.include(exported, "export AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'");
        assert.include(exported, "export AGY_ACP_FORCE_FILE_STORAGE='1'");
        assert.include(exported, "export CUSTOM_FLAG='yes'");
      }),
  );

  it.effect(
    "checks agy --version and agy login --status with forced env, distinguishes exit 1 from crashes, and lists models when signed in",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: ChildProcess.StandardCommand["options"]["env"];
        }> = [];
        let acpOpened = 0;
        const fakeSpawner = (statusExitCode: number, statusStderr = "") =>
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
            ChildProcessSpawner.make((command) =>
              Effect.sync(() => {
                assert(command._tag === "StandardCommand");
                const args = command.args.map((arg) =>
                  Redacted.isRedacted(arg) ? Redacted.value(arg) : arg,
                );
                spawned.push({
                  command: command.command,
                  args,
                  env: command.options.env,
                });
                const line = [command.command, ...args].join(" ");
                const stdout = line.includes("'node'")
                  ? "v24.0.0"
                  : line.includes("--version")
                    ? `agy ${ANTIGRAVITY_CLI_VERSION}`
                    : "";
                const isStatus = line.includes("--status");
                const exitCode = isStatus ? statusExitCode : 0;
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.make(encoder.encode(stdout)),
                  stderr: Stream.make(encoder.encode(isStatus ? statusStderr : "")),
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              }),
            ),
          );
        const fakeServer = Layer.succeed(AntigravityAcpServer, {
          stop: () => Effect.void,
          runPrint: () => Effect.die("unused"),
          open: (client) =>
            Effect.sync((): AntigravityConnection => {
              acpOpened += 1;
              if (client.host._tag === "RemoteShell") {
                assert.strictEqual(
                  readStdinVar(client.host, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
                  "1",
                );
                assert.strictEqual(readStdinVar(client.host, "AGY_ACP_FORCE_FILE_STORAGE"), "1");
                assert.strictEqual(
                  readStdinVar(client.host, "AGY_CLI_DISABLE_AUTO_UPDATE"),
                  "true",
                );
              }
              return {
                close: Effect.void,
                notifications: Stream.empty,
                mcpServers: [],
                notify: () => Effect.void,
                request: (_op, method) =>
                  Effect.succeed(
                    method === "initialize"
                      ? { protocolVersion: 1 }
                      : method === "session/new"
                        ? sampleSession
                        : {},
                  ),
              };
            }),
        });

        const remoteHost = RemoteShell.make({
          ssh: { command: "ssh", args: ["-o", "BatchMode=yes"] },
          sshEnvironment: { PATH: "/usr/bin" },
          destination: "usine@worker.test",
        });

        // Exit code 1 fails fast as unauthenticated without opening ACP.
        const unauthRuntime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, fakeSpawner(1, "not logged in")]),
        );
        const unauth = yield* unauthRuntime.preflight(
          neonBrain(),
          ProbeTarget.make({
            host: remoteHost,
            environment: {},
            placement: "ssh",
            credential: "host-login",
            worker: WorkerName.make("ssh-worker"),
            machine: Option.none(),
            modelHost: Effect.succeedSome(remoteHost),
            modelPolicy: "report",
          }),
        );
        assert.strictEqual(unauth._tag, "HarnessUnavailableError");
        if (unauth._tag === "HarnessUnavailableError") {
          assert.strictEqual(unauth.capability, "login");
          assert.include(
            unauth.message,
            "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy login --no-browser",
          );
        }
        assert.strictEqual(acpOpened, 0);
        const versionCall = spawned.find((c) => c.args.join(" ").includes("'agy' '--version'"));
        assert(versionCall !== undefined);
        assert.include(versionCall.args.at(-1) ?? "", STDIN_ENVIRONMENT_PREFIX);
        const statusCall = spawned.find((c) => c.args.join(" ").includes("--status"));
        assert(statusCall !== undefined);
        assert.include(statusCall.args.at(-1) ?? "", STDIN_ENVIRONMENT_PREFIX);
        assert.include(statusCall.args.at(-1) ?? "", "exec 'agy' 'login' '--status'");

        // Unexpected exit code (e.g. 2) reports a probe failure rather than "not signed in".
        const crashRuntime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, fakeSpawner(2, "fatal crash")]),
        );
        const crashed = yield* crashRuntime.preflight(
          neonBrain(),
          ProbeTarget.make({
            host: remoteHost,
            environment: {},
            placement: "ssh",
            credential: "host-login",
            worker: WorkerName.make("ssh-worker"),
            machine: Option.none(),
          }),
        );
        assert.strictEqual(crashed._tag, "HarnessUnavailableError");
        if (crashed._tag === "HarnessUnavailableError") {
          assert.strictEqual(crashed.capability, "login");
          assert.strictEqual(
            crashed.message,
            "agy login --status failed. Check the antigravity installation and login on the worker.",
          );
        }
        assert.strictEqual(acpOpened, 0);

        // Exit code 0 passes and lists models through modelHost.
        spawned.length = 0;
        const authRuntime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, fakeSpawner(0)]),
        );
        const ready = yield* authRuntime.preflight(
          neonBrain(),
          ProbeTarget.make({
            host: remoteHost,
            environment: {},
            placement: "ssh",
            credential: "host-login",
            worker: WorkerName.make("ssh-worker"),
            machine: Option.none(),
            modelHost: Effect.succeedSome(remoteHost),
            modelPolicy: "report",
          }),
        );
        assert.strictEqual(ready._tag, "HarnessReady");
        if (ready._tag === "HarnessReady") {
          assert(Option.isSome(ready.models));
          assert.deepStrictEqual(ready.models.value.models, [
            ModelId.make("gemini-4-neon"),
            ModelId.make("gemini-4-carbon"),
            ModelId.make("gemini-3.1-pro"),
          ]);
        }
        assert.strictEqual(acpOpened, 1);

        // Local host-login passes the forced env on both --version and login --status.
        spawned.length = 0;
        const localUnauth = yield* unauthRuntime.preflight(
          neonBrain(),
          ProbeTarget.make({
            host: LocalProcess.make({}),
            environment: { PATH: "/usr/bin" },
            placement: "local",
            credential: "host-login",
            worker: WorkerName.make("local"),
            machine: Option.none(),
          }),
        );
        assert.strictEqual(localUnauth._tag, "HarnessUnavailableError");
        const localVersion = spawned.find(
          (c) => c.command === "agy" && c.args.includes("--version"),
        );
        const localStatus = spawned.find((c) => c.command === "agy" && c.args.includes("--status"));
        assert(localVersion !== undefined && localStatus !== undefined);
        assert.deepStrictEqual(localVersion.env, {
          ...ANTIGRAVITY_HOST_LOGIN_ENV,
          PATH: "/usr/bin",
        });
        assert.deepStrictEqual(localStatus.env, {
          ...ANTIGRAVITY_HOST_LOGIN_ENV,
          PATH: "/usr/bin",
        });
      }),
  );

  it.effect(
    "serializes concurrent host-login preflight and session startup and bounds lock hold time",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mutex = yield* Semaphore.make(1);
          const lockKeys: Array<readonly [string, string, string | null]> = [];
          const queuedSignals = yield* Effect.all([
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
          ]);
          let queuedCount = 0;
          const lockLayer = Layer.succeed(HostLoginLock)({
            withLock: (harness, worker, machine) => (effect) =>
              Effect.gen(function* () {
                lockKeys.push([harness, worker, Option.getOrNull(machine)]);
                const signal = queuedSignals[queuedCount];
                queuedCount += 1;
                if (signal !== undefined) yield* Deferred.succeed(signal, undefined);
                return yield* mutex.withPermits(1)(effect);
              }),
          });

          const firstEntered = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          const secondEntered = yield* Deferred.make<void>();
          let opens = 0;
          const fakeServer = Layer.succeed(AntigravityAcpServer, {
            stop: () => Effect.void,
            runPrint: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
            open: () =>
              Effect.gen(function* () {
                opens += 1;
                const index = opens;
                if (index === 1) {
                  yield* Deferred.succeed(firstEntered, undefined);
                  yield* Deferred.await(releaseFirst);
                } else {
                  yield* Deferred.succeed(secondEntered, undefined);
                }
                return {
                  close: Effect.void,
                  notifications: Stream.empty,
                  mcpServers: [],
                  notify: () => Effect.void,
                  request: (_op, method) =>
                    Effect.succeed(
                      method === "initialize"
                        ? { protocolVersion: 1 }
                        : method === "session/new"
                          ? sampleSession
                          : method === "session/prompt"
                            ? { stopReason: "end_turn" }
                            : {},
                    ),
                } satisfies AntigravityConnection;
              }),
          });

          const encoder = new TextEncoder();
          const preflightEntered = yield* Deferred.make<void>();
          const fakeSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                assert(command._tag === "StandardCommand");
                const args = command.args.map((arg) =>
                  Redacted.isRedacted(arg) ? Redacted.value(arg) : arg,
                );
                if (args.includes("--status")) {
                  yield* Deferred.succeed(preflightEntered, undefined);
                }
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.make(encoder.encode(`agy ${ANTIGRAVITY_CLI_VERSION}`)),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                });
              }),
            ),
          );

          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([fakeServer, lockLayer, fakeSpawner]),
          );
          const worker = WorkerName.make("ssh-worker");
          const machine = Option.some(MachineId.make("m-1"));
          const hostLoginSpec = makeAntigravitySpec({
            credential: "host-login",
            environment: { HOME: "/home/usine" },
            worker,
            machine,
          });
          const policy1 = yield* continuationPolicy(
            hostLoginSpec,
            "One",
            RestartState.make({}),
          ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));
          const policy2 = yield* continuationPolicy(
            hostLoginSpec,
            "Two",
            RestartState.make({}),
          ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));

          const first = yield* runtime
            .open(hostLoginSpec, StartPrompt.make({ text: "One" }), policy1)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(firstEntered);

          const second = yield* runtime
            .open(hostLoginSpec, StartPrompt.make({ text: "Two" }), policy2)
            .pipe(Effect.forkScoped);
          const check = yield* runtime
            .preflight(
              neonBrain(),
              ProbeTarget.make({
                host: LocalProcess.make({}),
                environment: { HOME: "/home/usine" },
                placement: "local",
                credential: "host-login",
                worker,
                machine,
              }),
            )
            .pipe(Effect.forkScoped);

          // Wait deterministically until both waiters have actually queued on the lock.
          yield* Deferred.await(queuedSignals[1]);
          yield* Deferred.await(queuedSignals[2]);
          const secondDoneBefore = yield* Deferred.isDone(secondEntered);
          const preflightDoneBefore = yield* Deferred.isDone(preflightEntered);
          assert.isFalse(secondDoneBefore);
          assert.isFalse(preflightDoneBefore);

          // Even if the first startup hangs past LOGIN_WINDOW (60s), the lock releases so waiters proceed.
          yield* TestClock.adjust("60 seconds");
          yield* Fiber.join(second);
          const readiness = yield* Fiber.join(check);
          assert.strictEqual(readiness._tag, "HarnessReady");
          const secondDoneAfter = yield* Deferred.isDone(secondEntered);
          const preflightDoneAfter = yield* Deferred.isDone(preflightEntered);
          assert.isTrue(secondDoneAfter);
          assert.isTrue(preflightDoneAfter);

          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Fiber.join(first);
          assert.deepStrictEqual(lockKeys, [
            ["antigravity", "ssh-worker", "m-1"],
            ["antigravity", "ssh-worker", "m-1"],
            ["antigravity", "ssh-worker", "m-1"],
          ]);
        }),
      ),
  );
});
