// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { MachineId, WorkerName } from "@usine/core/worker";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Result,
  Semaphore,
  Sink,
  Stream,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  LocalProcess,
  RemoteShell,
  STDIN_ENVIRONMENT_PREFIX,
} from "../../src/child-host/child-host.ts";
import {
  antigravityHostLoginEnvironment,
  withAntigravityHostLogin,
} from "../../src/harness/antigravity/acp-server.ts";
import {
  AntigravityAcpServer,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import type { AcpSessionResult } from "../../src/harness/antigravity/codec.ts";
import type {
  AntigravityClient,
  AntigravityConnection,
} from "../../src/harness/antigravity/connection.ts";
import {
  ANTIGRAVITY_CLI_VERSION,
  ANTIGRAVITY_HOST_LOGIN_ENV,
  antigravity,
} from "../../src/harness/antigravity/descriptor.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import { catalog, codingAgent } from "../../src/harness/catalog.ts";
import { continuationPolicy } from "../../src/harness/continuation.ts";
import { SessionSpec, StartPrompt } from "../../src/harness/contract.ts";
import { ProbeTarget } from "../../src/harness/runtime.ts";
import {
  ChildSessionJournal,
  HostLoginLock,
  RestartState,
  WorkingDirectory,
} from "../../src/runtime.ts";

const noLoginLock = Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect });

const neonBrain = (effort = "high", model = "gemini-4-neon") =>
  BrainSpec.make({
    harness: Harness.make("antigravity"),
    model: ModelId.make(model),
    effort: Effort.make(effort),
  });

const sampleSession: AcpSessionResult = {
  sessionId: "conv-host-login",
  modes: {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept edits" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ],
};

const makeSpec = (options: {
  readonly credential: "host-login" | "api-key";
  readonly environment: Record<string, string>;
  readonly worker?: WorkerName;
  readonly machine?: Option.Option<MachineId>;
}) => {
  const brain = neonBrain();
  const admitted = admitBrain(
    catalog,
    codingAgent,
    brain,
    AdmissionContext.make({ placement: "local", credential: options.credential }),
  );
  assert(Result.isSuccess(admitted));
  return SessionSpec.make({
    session: ChildSession.make({
      id: AgentSessionId.make("session-agy-host-login"),
      parentId: AgentSessionId.make("parent-1"),
      agent: AgentName.make("worker"),
      brain,
    }),
    admitted: admitted.success,
    host: LocalProcess.make({}),
    worker: options.worker ?? WorkerName.make("local"),
    machine: options.machine ?? Option.none(),
    cwd: WorkingDirectory.make("/tmp/workspace"),
    environment: options.environment,
  });
};

describe("Antigravity file-backed host login", () => {
  it("declares the OAuth token file as a mounted login file on the Antigravity descriptor", () => {
    assert.include(
      antigravity.worker.login.mounted,
      ".gemini/antigravity-cli/antigravity-oauth-token",
    );
    assert.include(antigravity.worker.login.seeded, ".gemini/antigravity-cli/settings.json");
  });

  it("injects file-backed host-login environment without overriding caller values", () => {
    const withPath: Readonly<Record<string, string>> = antigravityHostLoginEnvironment({
      PATH: "/usr/bin",
    });
    assert.deepStrictEqual(withPath, {
      ...ANTIGRAVITY_HOST_LOGIN_ENV,
      PATH: "/usr/bin",
    });
    const withOverrides: Readonly<Record<string, string>> = antigravityHostLoginEnvironment({
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      AGY_CLI_DISABLE_AUTO_UPDATE: "false",
    });
    assert.deepStrictEqual(withOverrides, {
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
    assert.strictEqual(resolvedRemote.host._tag, "RemoteShell");
    if (resolvedRemote.host._tag === "RemoteShell") {
      assert.strictEqual(
        Redacted.value(resolvedRemote.host.stdinEnvironment!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE!),
        "1",
      );
      assert.strictEqual(
        Redacted.value(resolvedRemote.host.stdinEnvironment!.AGY_ACP_FORCE_FILE_STORAGE!),
        "1",
      );
      assert.strictEqual(
        Redacted.value(resolvedRemote.host.stdinEnvironment!.AGY_CLI_DISABLE_AUTO_UPDATE!),
        "false",
      );
    }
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

          const hostLoginSpec = makeSpec({
            credential: "host-login",
            environment: { HOME: "/home/usine", PATH: "/usr/bin" },
          });
          const hostLoginPolicy = yield* continuationPolicy(
            hostLoginSpec,
            "Hello",
            RestartState.make({}),
          ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));
          yield* runtime.open(hostLoginSpec, StartPrompt.make({ text: "Hello" }), hostLoginPolicy);

          const apiKeySpec = makeSpec({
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

          assert.strictEqual(openedClients.length, 2);
          assert.deepStrictEqual(openedClients[0]!.environment, {
            ...ANTIGRAVITY_HOST_LOGIN_ENV,
            HOME: "/home/usine",
            PATH: "/usr/bin",
          });
          assert.deepStrictEqual(openedClients[1]!.environment, {
            HOME: "/home/usine",
            GEMINI_API_KEY: "test-key",
            GOOGLE_GEMINI_BASE_URL: "http://llm.gw.test/google",
          });
        }),
      ),
  );

  it.effect(
    "checks agy login --status on host-login preflight and fails fast without opening ACP when unauthenticated",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: ChildProcess.StandardCommand["options"]["env"];
        }> = [];
        let acpOpened = 0;
        const fakeSpawner = (statusExitCode: number) =>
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
                const exitCode = line.includes("--status") ? statusExitCode : 0;
                return ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  stdout: Stream.make(encoder.encode(stdout)),
                  stderr: Stream.empty,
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
                  Redacted.value(client.host.stdinEnvironment!.AGY_CLI_FORCE_FILE_TOKEN_STORAGE!),
                  "1",
                );
                assert.strictEqual(
                  Redacted.value(client.host.stdinEnvironment!.AGY_ACP_FORCE_FILE_STORAGE!),
                  "1",
                );
                assert.strictEqual(
                  Redacted.value(client.host.stdinEnvironment!.AGY_CLI_DISABLE_AUTO_UPDATE!),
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

        // Unauthenticated remote worker fails fast without opening ACP.
        const unauthRuntime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, fakeSpawner(1)]),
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
        const statusCall = spawned.find((c) => c.args.join(" ").includes("--status"));
        assert(statusCall !== undefined);
        assert.include(statusCall.args.at(-1) ?? "", STDIN_ENVIRONMENT_PREFIX);
        assert.include(statusCall.args.at(-1) ?? "", "exec 'agy' 'login' '--status'");

        // Signed-in remote worker passes status check and lists models through modelHost.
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

        // Local host-login passes the forced env directly on the status command.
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
        const localStatus = spawned.find((c) => c.command === "agy" && c.args.includes("--status"));
        assert(localStatus !== undefined);
        assert.deepStrictEqual(localStatus.env, {
          ...ANTIGRAVITY_HOST_LOGIN_ENV,
          PATH: "/usr/bin",
        });
      }),
  );

  it.effect(
    "serializes concurrent host-login preflight and session startup through HostLoginLock",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mutex = yield* Semaphore.make(1);
          const lockKeys: Array<readonly [string, string, string | null]> = [];
          const lockLayer = Layer.succeed(HostLoginLock)({
            withLock: (harness, worker, machine) => (effect) =>
              Effect.suspend(() => {
                lockKeys.push([harness, worker, Option.getOrNull(machine)]);
                return mutex.withPermits(1)(effect);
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
                if (command.args.includes("--status")) {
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
          const hostLoginSpec = makeSpec({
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

          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const secondDoneBefore = yield* Deferred.isDone(secondEntered);
          const preflightDoneBefore = yield* Deferred.isDone(preflightEntered);
          assert.isFalse(secondDoneBefore);
          assert.isFalse(preflightDoneBefore);

          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
          const readiness = yield* Fiber.join(check);
          assert.strictEqual(readiness._tag, "HarnessReady");
          const secondDoneAfter = yield* Deferred.isDone(secondEntered);
          const preflightDoneAfter = yield* Deferred.isDone(preflightEntered);
          assert.isTrue(secondDoneAfter);
          assert.isTrue(preflightDoneAfter);
          assert.deepStrictEqual(lockKeys, [
            ["antigravity", "ssh-worker", "m-1"],
            ["antigravity", "ssh-worker", "m-1"],
            ["antigravity", "ssh-worker", "m-1"],
          ]);
        }),
      ),
  );
});
