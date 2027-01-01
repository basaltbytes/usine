// @stub-spawner
import { assert } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { type MachineId, WorkerName } from "@usine/core/worker";
import {
  Effect,
  Layer,
  Option,
  Predicate,
  Queue,
  Redacted,
  Result,
  type Schema,
  Semaphore,
  Sink,
  Stream,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { type ChildHost, LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import type { antigravityRuntime } from "../../src/harness/antigravity/antigravity.ts";
import type { AcpSessionResult } from "../../src/harness/antigravity/codec.ts";
import { ANTIGRAVITY_CLI_VERSION } from "../../src/harness/antigravity/descriptor.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import { catalog, codingAgent } from "../../src/harness/catalog.ts";
import { continuationPolicy } from "../../src/harness/continuation.ts";
import { SessionSpec, type Start, StartPrompt } from "../../src/harness/contract.ts";
import { ProbeTarget } from "../../src/harness/runtime.ts";
import { type HostToolSet, noHostTools } from "../../src/harness/tools.ts";
import {
  ChildSessionJournal,
  HostLoginLock,
  RestartState,
  WorkingDirectory,
} from "../../src/runtime.ts";

const encoder = new TextEncoder();

export const decodeBase64 = (value: string): string =>
  Buffer.from(value, "base64").toString("utf8");

export const worker = WorkerName.make("ssh-worker");

export const noLoginLock = Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect });

/** The variables that a host login needs, spelled out so that a changed default fails a test. */
export const LOGIN_DEFAULTS = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};

/** A brain on `model` with `effort`, or without one for `null`. */
export const neonBrain = (effort: string | null = "high", model = "gemini-4-neon") =>
  BrainSpec.make({
    harness: Harness.make("antigravity"),
    model: ModelId.make(model),
    options: effort === null ? {} : { effort: Effort.make(effort) },
  });

export const sampleSession: AcpSessionResult = {
  sessionId: "conv-123",
  models: {
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" },
    ],
    currentModelId: "gemini-4-neon-high",
  },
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
        { value: "xhigh", name: "Extra" },
      ],
    },
  ],
};

export const acpReply = (method: string): Schema.Json =>
  method === "initialize"
    ? { protocolVersion: 1 }
    : method === "session/new" || method === "session/resume"
      ? { ...sampleSession }
      : method === "session/prompt"
        ? { stopReason: "end_turn" }
        : {};

export const makeAntigravitySpec = (options?: {
  readonly model?: string;
  readonly effort?: string | null;
  readonly credential?: "host-login" | "api-key" | "gateway-api-key";
  readonly environment?: Record<string, string>;
  readonly remote?: boolean;
  readonly host?: ChildHost;
  readonly worker?: WorkerName;
  readonly machine?: Option.Option<MachineId>;
}) => {
  const brain = neonBrain(options?.effort, options?.model ?? "gemini-4-neon");
  const isRemote =
    options?.host !== undefined ? options.host._tag !== "LocalProcess" : options?.remote === true;
  const context = AdmissionContext.make({
    placement: isRemote ? "ssh" : "local",
    credential: options?.credential ?? "api-key",
  });
  const admitted = admitBrain(catalog, codingAgent, brain, context);
  assert(Result.isSuccess(admitted));
  const session = ChildSession.make({
    id: AgentSessionId.make("session-agy-1"),
    parentId: AgentSessionId.make("parent-1"),
    agent: AgentName.make("worker"),
    brain,
  });
  return SessionSpec.make({
    session,
    admitted: admitted.success,
    host:
      options?.host ??
      (isRemote
        ? RemoteShell.make({
            ssh: { command: "ssh", args: [] },
            sshEnvironment: {},
            destination: "usine@worker.test",
          })
        : LocalProcess.make({})),
    worker: options?.worker ?? WorkerName.make("local"),
    machine: options?.machine ?? Option.none(),
    cwd: WorkingDirectory.make("/tmp/workspace"),
    // Admission takes a session with GEMINI_API_KEY as an API-key session.
    environment:
      options?.environment ??
      (options?.credential === "host-login"
        ? {}
        : { GEMINI_API_KEY: "test-key", GOOGLE_GEMINI_BASE_URL: "http://llm.gw.test/google" }),
  });
};

/** One mutex for each harness, worker, and machine. `queued` gets an item for each request. */
export const makeLoginLock = Effect.gen(function* () {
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
 * that the command gets: those of a remote command come from its standard input. `respond` returns
 * the output of a command line that `agyCli` doesn't answer itself; the command exits with 0 once the
 * output ends.
 */
export const agyCli = (options: {
  readonly status: number;
  readonly stderr?: string;
  readonly version?: string;
  readonly unreachable?: (line: string) => boolean;
  readonly respond?: (
    line: string,
    options: ChildProcess.CommandOptions,
  ) => Option.Option<Stream.Stream<Uint8Array>>;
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
        const response = unreachable
          ? Option.none()
          : (options.respond?.(line, command.options) ?? Option.none());
        const env =
          command.command !== "ssh"
            ? command.options.env
            : unreachable || Option.isSome(response)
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
          stdout: Option.getOrElse(response, () => Stream.make(encoder.encode(stdout))),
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

export const remoteHost = RemoteShell.make({
  ssh: { command: "ssh", args: ["-o", "BatchMode=yes"] },
  sshEnvironment: { PATH: "/usr/bin" },
  destination: "usine@worker.test",
});

export const remoteProbe = (options?: Partial<ProbeTarget>) =>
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

export const openSession = Effect.fn("HostLoginTest.openSession")(function* (
  runtime: Runtime,
  spec: SessionSpec,
  start: Start = StartPrompt.make({ text: "Hello" }),
  hostTools: HostToolSet = noHostTools,
) {
  const policy = yield* continuationPolicy(spec, "Hello", RestartState.make({})).pipe(
    Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
  );
  return yield* runtime.open<Record<never, never>>(spec, start, policy, hostTools);
});
