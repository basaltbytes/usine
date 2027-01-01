import { assert } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { GatewayCredentialKind, WorkerName } from "@usine/core/worker";
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import type { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import { claudeChildLayer } from "../../src/harness/claude/claude.ts";
import { catalog } from "../../src/harness/catalog.ts";
import { ClaudeSdk, claudeSdkLive } from "../../src/harness/claude/sdk.ts";
import { codexChildLayer } from "../../src/harness/codex/codex.ts";
import { piChildLayer } from "../../src/harness/pi/pi.ts";
import { getPackageDir, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { CodexAppServer, codexAppServerLive } from "../../src/harness/codex/app-server.ts";
import {
  ChildBackend,
  ChildRequest,
  ChildSessionJournal,
  HostLoginLock,
  WorkingDirectory,
} from "../../src/runtime.ts";
import { ownedClaudeReplay } from "./owned-claude.ts";
import { claudeTransport } from "./claude.ts";
import { processTransport } from "./process.ts";
import { piTransport } from "./pi.ts";
import { type Scenario, type SessionScenario, Tape, Transcript } from "./transcript.ts";

export type Provider = "claude" | "codex" | "pi";
/** Every harness whose contract scenarios a replay suite records. */
export type RecordedHarness = Provider | "opencode" | "antigravity";
/** The harnesses that run as a process behind a recorded transport. */
export const providers: ReadonlyArray<Exclude<Provider, "pi">> = ["claude", "codex"];
export const scenarios: ReadonlyArray<SessionScenario> = [
  "simple",
  "steer",
  "queued-message",
  "interrupt-guidance",
  "interrupt-during-send",
  "cancelled-input",
  "pause-idle",
  "hold-release",
  "background-ends-while-waiting",
  "transport-loss",
  "early-exit",
];
/**
 * The scenarios that Pi replays at its provider stream. Pi runs in the orchestrator process, so it
 * has no transport to lose and no process to exit early, and a restart reopens its saved session.
 */
export const piScenarios: ReadonlyArray<SessionScenario> = [
  "simple",
  "steer",
  "queued-message",
  "interrupt-guidance",
  "interrupt-during-send",
  "cancelled-input",
  "pause-idle",
  "hold-release",
  "restart",
];
export const recordingModel = (provider: RecordedHarness): string | undefined =>
  env[`USINE_${provider.toUpperCase()}_INTEGRATION_MODEL`];

export const recordingPid = (savedPid: string): number => {
  const pid = Number(savedPid);
  assert(Number.isSafeInteger(pid) && pid > 0, "pid file contains a positive process ID");
  return pid;
};

export const fixtureFile = (provider: RecordedHarness, scenario: Scenario) =>
  fileURLToPath(new URL(`../fixtures/replay/${scenario}/${provider}.json`, import.meta.url));
const environmentKeys = [
  "HOME",
  "PATH",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "USINE_GATEWAY_TOKEN",
] as const;

export interface FixtureOptions {
  /** Rewrites the decoded transcript before the replay tape reads it. Ignored when recording. */
  readonly transform?: (transcript: Transcript) => Transcript;
}

const decodeTranscript = (file: string, options: FixtureOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const transcript = yield* fs.readFileString(file).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Transcript), {
          onExcessProperty: "error",
        }),
      ),
    );
    return options.transform?.(transcript) ?? transcript;
  });

/**
 * Opens a Pi fixture: an in-process Pi child whose provider stream is recorded or replayed. The
 * child's tools run for real in both modes.
 */
export const openPiFixture = (
  scenario: Scenario,
  mode: "record" | "replay",
  options: FixtureOptions = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "usine-replay-" });
    const agentDir = yield* fs.makeTempDirectoryScoped({ prefix: "usine-replay-pi-" });
    const file = fixtureFile("pi", scenario);
    const source = mode === "record" ? "record" : yield* decodeTranscript(file, options);
    const tape = new Tape(source);
    tape.bind(cwd, "$WORKTREE");
    // Pi's system prompt names its installed documentation.
    tape.bind(getPackageDir(), "$PI_PACKAGE");
    // Pi reads its provider credential from this process; none of it may reach the transcript.
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const) {
      const value = env[key];
      if (source === "record" && value !== undefined) tape.bind(value, `$${key}`);
    }
    const environment =
      source === "record"
        ? Object.fromEntries(
            (["HOME", "PATH"] as const).flatMap((key) => {
              const value = env[key];
              if (value === undefined) return [];
              tape.bind(value, `$${key}`);
              return [[key, value]];
            }),
          )
        : { ...source.environment };
    if (source !== "record" && env.PATH !== undefined && environment.PATH !== undefined) {
      tape.bind(env.PATH, "$PATH");
      environment.PATH = env.PATH;
    }
    const model = source === "record" ? recordingModel("pi") : source.model;
    assert(model !== undefined, "set the integration model to record traffic");
    if (source !== "record") {
      assert.strictEqual(source.scenario, scenario);
      assert.strictEqual(source.protocol, "pi-provider-stream");
      assert.strictEqual(source.harnessVersion, PI_VERSION);
    }
    const request = ChildRequest.make({
      worker: WorkerName.make("replay-worker"),
      machine: Option.none(),
      host: LocalProcess.make(),
      environment,
      cwd: WorkingDirectory.make(cwd),
      session: ChildSession.make({
        id: AgentSessionId.make("replay-parent:child:1"),
        parentId: AgentSessionId.make("replay-parent"),
        agent: AgentName.make("replay"),
        brain: BrainSpec.make({
          harness: Harness.make("pi"),
          model: ModelId.make(model),
          options: { effort: Effort.make("low") },
        }),
      }),
      prompt: "Reply with exactly REPLAY_DONE. Do not use tools.",
    });
    const save = Effect.gen(function* () {
      // A stopped Pi session can still send its aborted request after the scenario ends.
      yield* tape.settled;
      tape.assertComplete();
      if (mode !== "record") return;
      const transcript = {
        protocol: "pi-provider-stream",
        harnessVersion: PI_VERSION,
        model,
        scenario,
        environment: tape.normalize(environment),
        entries: tape.entries,
      };
      const decoded = yield* Schema.decodeUnknownEffect(Transcript)(transcript);
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Transcript))(decoded);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, encoded + "\n");
    });
    const harness = piTransport(tape, agentDir);
    return {
      tape,
      cwd,
      request,
      /** The recorded provider stream that a Pi runtime starts its sessions on. */
      harness,
      backend: piChildLayer.pipe(
        Layer.provideMerge(ChildSessionJournal.layerNoop),
        Layer.provide(harness),
        Layer.provideMerge(NodeServices.layer),
      ),
      controls: {
        nativeReceipts: true,
        drop: Effect.void,
        boundary: Effect.void,
        sessionReleased: Effect.void,
        releaseCommand: fs.writeFileString(`${cwd}/release`, "ready").pipe(Effect.orDie),
        // Pi runs the command in this process, so its marker file shows that the tool started.
        toolReady: Effect.gen(function* () {
          while (!(yield* fs.exists(`${cwd}/started`))) yield* Effect.sleep("10 millis");
        }).pipe(Effect.timeout("30 seconds"), Effect.orDie),
      },
      save,
    };
  });

export const openFixture = (
  provider: Exclude<Provider, "pi">,
  scenario: Scenario,
  mode: "record" | "replay",
  options: FixtureOptions = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "usine-replay-" });
    const file = fixtureFile(provider, scenario);
    const source = mode === "record" ? "record" : yield* decodeTranscript(file, options);
    const tape = new Tape(source);
    tape.bind(cwd, "$WORKTREE");
    const environment =
      source === "record"
        ? Object.fromEntries(
            environmentKeys.flatMap((key) => {
              const value = env[key];
              if (value === undefined) return [];
              tape.bind(value, `$${key}`);
              return [[key, value]];
            }),
          )
        : { ...source.environment };
    if (source !== "record" && env.PATH !== undefined && environment.PATH !== undefined) {
      tape.bind(env.PATH, "$PATH");
      environment.PATH = env.PATH;
    }
    if (
      provider === "claude" &&
      (scenario === "restart" || scenario === "credential-changed" || scenario === "supervisor")
    ) {
      environment.CLAUDE_CONFIG_DIR ??= `${environment.HOME}/.claude`;
    }
    const model = source === "record" ? recordingModel(provider) : source.model;
    assert(model !== undefined, "set the integration model to record traffic");
    const brain = BrainSpec.make({
      harness: Harness.make(provider),
      model: ModelId.make(model),
      options: { effort: Effort.make("low") },
    });
    const sdk =
      mode === "record" && provider === "claude"
        ? yield* ClaudeSdk.pipe(Effect.provide(claudeSdkLive))
        : undefined;
    const descriptor = catalog.descriptors.find(({ id }) => id === provider);
    const version = descriptor?.worker.install[0]?.version;
    assert(descriptor !== undefined && version !== undefined);
    if (source !== "record") {
      assert.strictEqual(source.scenario, scenario);
      assert.strictEqual(
        source.protocol,
        provider === "claude" ? "claude-sdk" : "codex-app-server",
      );
      // A fixture stays valid while preflight accepts the release that recorded it; an empty
      // list accepts every release.
      if (descriptor.worker.versions.length > 0) {
        assert.include(descriptor.worker.versions, source.harnessVersion);
      }
    } else {
      const versionSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const installed = yield* versionSpawner.string(ChildProcess.make(provider, ["--version"]));
      assert.include(installed, version, "record fixtures with the pinned harness version");
    }
    const spawner = mode === "record" ? yield* ChildProcessSpawner.ChildProcessSpawner : undefined;
    const processes = processTransport(tape, spawner);
    const ssh = fileURLToPath(new URL("../fixtures/replay-ssh.sh", import.meta.url));
    tape.bind(ssh, "$SSH_SHIM");
    const host =
      scenario === "transport-loss"
        ? RemoteShell.make({
            ssh: { command: ssh, args: [] },
            destination: "recorded-worker",
            sshEnvironment: { ...environment, REPLAY_DROP: `${cwd}/drop` },
          })
        : LocalProcess.make();
    const interruptAtTool =
      scenario === "interrupt-guidance" || scenario === "interrupt-during-send";
    const boundary = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    /** The recorded transport and the services a harness runtime needs on top of it. */
    const harness = Layer.mergeAll(
      provider === "claude"
        ? claudeTransport(
            tape,
            sdk,
            scenario === "early-exit" ? "early-exit" : "none",
            interruptAtTool ? { boundary, started, released } : undefined,
          )
        : Layer.succeed(ClaudeSdk)({ open: () => assert.fail("A Codex replay opens no Claude") }),
      Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect }),
      codexAppServerLive,
    ).pipe(Layer.provideMerge(processes));
    const childLayer: Layer.Layer<
      ChildBackend,
      never,
      | ClaudeSdk
      | CodexAppServer
      | HostLoginLock
      | ChildProcessSpawner.ChildProcessSpawner
      | SecureRandom.SecureRandom
    > = provider === "claude" ? claudeChildLayer : codexChildLayer;
    const backend = childLayer.pipe(
      Layer.provideMerge(ChildSessionJournal.layerNoop),
      Layer.provide(harness),
      Layer.provideMerge(NodeServices.layer),
    );
    const earlyExitCodex = provider === "codex" && scenario === "early-exit";
    let requestEnvironment = environment;
    if (earlyExitCodex) {
      yield* fs.writeFileString(
        `${cwd}/codex`,
        "#!/usr/bin/env node\nprocess.stderr.write('replayed early exit'); process.exitCode = 7;\n",
      );
      yield* fs.chmod(`${cwd}/codex`, 0o755);
      requestEnvironment = {
        ...environment,
        PATH: environment.PATH === undefined ? cwd : `${cwd}:${environment.PATH}`,
      };
    }
    const request = ChildRequest.make({
      worker: WorkerName.make("replay-worker"),
      machine: Option.none(),
      host,
      environment: requestEnvironment,
      cwd: WorkingDirectory.make(cwd),
      session: ChildSession.make({
        id: AgentSessionId.make("replay-parent:child:1"),
        parentId: AgentSessionId.make("replay-parent"),
        agent: AgentName.make("replay"),
        brain,
        gatewayCredential: Option.some(GatewayCredentialKind.make("subscription")),
      }),
      prompt: "Reply with exactly REPLAY_DONE. Do not use tools.",
    });
    if (mode === "replay" && earlyExitCodex) {
      return {
        tape: new Tape("record"),
        cwd,
        request,
        backend: codexChildLayer.pipe(
          Layer.provideMerge(ChildSessionJournal.layerNoop),
          Layer.provide(codexAppServerLive),
          Layer.provide(NodeServices.layer),
        ),
        save: Effect.void,
        controls: {
          nativeReceipts: true,
          drop: Effect.void,
          boundary: Effect.void,
          toolReady: Effect.void,
          releaseCommand: Effect.void,
          sessionReleased: Effect.void,
        },
      };
    }
    if (
      mode === "replay" &&
      provider === "claude" &&
      (scenario === "transport-loss" || scenario === "early-exit")
    ) {
      assert(source !== "record");
      const owned = yield* ownedClaudeReplay(request, source, scenario);
      const idleTape = new Tape("record");
      return {
        ...owned,
        tape: idleTape,
        cwd,
        controls: {
          nativeReceipts: false,
          drop: Effect.gen(function* () {
            const savedPid = yield* fs.readFileString(`${cwd}/drop.pid`);
            yield* fs.writeFileString(`${cwd}/drop`, "drop");
            process.kill(recordingPid(savedPid), "SIGKILL");
          }).pipe(Effect.orDie),
          releaseCommand: fs.writeFileString(`${cwd}/release`, "ready").pipe(Effect.orDie),
          sessionReleased: Effect.void,
          boundary: Effect.void,
          toolReady: Effect.void,
        },
      };
    }
    const drop = Effect.gen(function* () {
      tape.outbound("scenario", { method: "drop" });
      if (mode !== "record") return;
      const savedPid = yield* fs.readFileString(`${cwd}/drop.pid`);
      const pid = recordingPid(savedPid);
      yield* fs.writeFileString(`${cwd}/drop`, "drop");
      process.kill(pid, "SIGKILL");
    });
    const save = Effect.gen(function* () {
      tape.assertComplete();
      if (scenario === "interrupt-guidance") {
        const traffic = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          tape.entries,
        );
        assert.include(traffic, provider === "claude" ? '"method":"interrupt"' : "turn/interrupt");
      }
      if (provider === "codex" && scenario === "interrupt-guidance") {
        const recorded = tape.source === "record" ? tape.entries : tape.source.entries;
        const method = (name: string) => Schema.is(Schema.Struct({ method: Schema.Literal(name) }));
        const interrupt = recorded.findIndex(
          (entry) =>
            entry.type === "expect_outbound" &&
            entry.port === "process:1/stdin" &&
            method("turn/interrupt")(entry.payload),
        );
        const completed = recorded.findIndex(
          (entry) =>
            entry.type === "emit_inbound" &&
            entry.port === "process:1/stdout" &&
            Schema.is(
              Schema.Struct({
                method: Schema.Literal("turn/completed"),
                params: Schema.Struct({
                  turn: Schema.Struct({ status: Schema.Literal("interrupted") }),
                }),
              }),
            )(entry.payload),
        );
        const guided = recorded.findIndex(
          (entry, index) =>
            index > completed &&
            entry.type === "expect_outbound" &&
            entry.port === "process:1/stdin" &&
            method("turn/start")(entry.payload),
        );
        assert(
          interrupt >= 0 && completed > interrupt && guided > completed,
          "interrupt completes before guidance starts a new turn",
        );
      }
      if (provider === "codex" && scenario === "transport-loss") {
        const recorded = tape.source === "record" ? tape.entries : tape.source.entries;
        assert(
          recorded.some(
            (entry) =>
              entry.type === "runtime_exit" &&
              entry.port === "process:1/exit" &&
              entry.code === 255,
          ),
          "the first SSH relay exits with a transport failure",
        );
        const ready = Schema.decodeUnknownOption(
          Schema.Struct({ ready: Schema.Literal(true), offset: Schema.Int }),
        );
        const connections = recorded.flatMap((entry) => {
          if (entry.type !== "emit_inbound") return [];
          const frame = ready(entry.payload);
          return Option.isSome(frame) ? [frame.value] : [];
        });
        assert.lengthOf(connections, 2, "transport loss reattaches the running supervisor");
        assert.strictEqual(connections[0]?.offset, 0);
        assert((connections[1]?.offset ?? 0) > 0, "reattachment resumes the saved output offset");
        const input = Schema.decodeUnknownOption(
          Schema.Struct({ sequence: Schema.Int, data: Schema.Json }),
        );
        const inputs = tape.entries.flatMap((entry) => {
          if (entry.type !== "expect_outbound" || !entry.port.endsWith("/stdin")) return [];
          const frame = input(entry.payload);
          return Option.isSome(frame) ? [{ port: entry.port, payload: frame.value }] : [];
        });
        const acknowledgement = Schema.decodeUnknownOption(Schema.Struct({ ack: Schema.Int }));
        const acknowledged = recorded.reduce((sequence, entry) => {
          if (entry.type !== "emit_inbound" || entry.port !== "process:1/stdout") return sequence;
          const frame = acknowledgement(entry.payload);
          return Option.isSome(frame) ? Math.max(sequence, frame.value.ack) : sequence;
        }, 0);
        assert.deepStrictEqual(
          inputs.filter((entry) => entry.port === "process:2/stdin").map((entry) => entry.payload),
          inputs
            .filter(
              (entry) => entry.port === "process:1/stdin" && entry.payload.sequence > acknowledged,
            )
            .map((entry) => entry.payload),
          "the replacement relay replays only unacknowledged input without starting a new thread",
        );
        const sequences = new Map<string, Set<number>>();
        for (const entry of tape.entries) {
          if (entry.type !== "expect_outbound") continue;
          const frame = Schema.decodeUnknownOption(Schema.Struct({ sequence: Schema.Int }))(
            entry.payload,
          );
          if (Option.isNone(frame)) continue;
          const seen = sequences.get(entry.port) ?? new Set<number>();
          assert(!seen.has(frame.value.sequence), "a relay sends each input sequence once");
          seen.add(frame.value.sequence);
          sequences.set(entry.port, seen);
        }
      }
      if (mode !== "record") return;
      // A Claude replay answers at the SDK boundary, so it never starts the Claude Code process
      // whose traffic a recording sees beneath the SDK. The owned-process replays read it.
      const sdkBoundary =
        provider === "claude" && scenario !== "transport-loss" && scenario !== "early-exit";
      const transcript = {
        protocol: provider === "claude" ? "claude-sdk" : "codex-app-server",
        harnessVersion: version,
        model,
        scenario,
        environment: tape.normalize(environment),
        entries: sdkBoundary
          ? tape.entries.filter(({ port }) => !port.startsWith("process:"))
          : tape.entries,
      };
      const decoded = yield* Schema.decodeUnknownEffect(Transcript)(transcript);
      const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Transcript))(decoded);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, encoded + "\n");
    });
    return {
      tape,
      cwd,
      backend,
      harness,
      request,
      controls: {
        nativeReceipts: true,
        drop: drop.pipe(Effect.orDie),
        // Release must precede this connection's clean exit, independently of later launches.
        sessionReleased:
          provider === "claude" && interruptAtTool
            ? Effect.sync(() => tape.outbound("claude:1/scenario", { method: "release" }))
            : Effect.void,
        releaseCommand: Effect.gen(function* () {
          // A recorded completion cannot overtake the operator's command release.
          if (interruptAtTool)
            tape.outbound(`${provider === "claude" ? "claude" : "process"}:1/scenario`, {
              method: "release-command",
            });
          yield* fs.writeFileString(`${cwd}/release`, "ready");
          yield* Deferred.succeed(released, undefined);
        }).pipe(Effect.asVoid, Effect.orDie),
        boundary: Deferred.await(boundary).pipe(Effect.timeout("30 seconds"), Effect.orDie),
        toolReady: Effect.gen(function* () {
          if (!interruptAtTool) return;
          if (provider === "claude") yield* Deferred.await(started);
          if (mode === "record") {
            while (!(yield* fs.exists(`${cwd}/started`))) yield* Effect.sleep("10 millis");
          }
        }).pipe(Effect.timeout("30 seconds"), Effect.orDie),
      },
      save,
    };
  });
