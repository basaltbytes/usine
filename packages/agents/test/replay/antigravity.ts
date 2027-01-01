import { NodeServices } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession, RoleName, RoleSession } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Result, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import {
  antigravityAcpServerLive,
  antigravityChildLayer,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import { ANTIGRAVITY_BRIDGE } from "../../src/harness/antigravity/bridge/bundle.ts";
import {
  ANTIGRAVITY_CLI_VERSION,
  ANTIGRAVITY_HOME,
} from "../../src/harness/antigravity/descriptor.ts";
import { catalog } from "../../src/harness/catalog.ts";
import { continuationPolicy } from "../../src/harness/continuation.ts";
import { SessionSpec, StartPrompt } from "../../src/harness/contract.ts";
import { RolePlacements, RoleSpec } from "../../src/harness/role.ts";
import {
  ChildRequest,
  ChildSessionJournal,
  HostLoginLock,
  RestartState,
  WorkingDirectory,
} from "../../src/runtime.ts";
import { fixtureFile } from "./fixture.ts";
import { processTransport } from "./process.ts";
import { type Scenario, type SessionScenario, Tape, Transcript } from "./transcript.ts";

/** Session scenarios replayed through `runScenario` for Antigravity. */
export const antigravitySessionScenarios: ReadonlyArray<SessionScenario> = [
  "simple",
  "steer",
  "cancelled-input",
  "interrupt-guidance",
  "interrupt-during-send",
  "pause-idle",
  "restart",
];

/** All scenarios proving Antigravity's declared capabilities. */
export const antigravityScenarios: ReadonlyArray<Scenario> = [
  ...antigravitySessionScenarios,
  "host-tool",
  "structured-result",
  "ephemeral",
];

const MODEL = "gemini-4-neon";
const EFFORT = "high";

const decodeTranscript = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.readFileString(file).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Transcript), {
          onExcessProperty: "error",
        }),
      ),
    );
  });

const normalizeBridgeCommand = (command: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}) => ({
  command: command.command,
  args: command.args.map((arg) => (arg === ANTIGRAVITY_BRIDGE ? "$ANTIGRAVITY_BRIDGE" : arg)),
});

/** Opens a scoped Antigravity replay fixture backed by `processTransport` and its recorded tape. */
export const openAntigravityFixture = (
  scenario: Scenario,
  mode: "record" | "replay",
  live?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "usine-agy-replay-" });
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "usine-agy-home-" });
    const file = fixtureFile("antigravity", scenario);
    const environment = {
      HOME: home,
      GEMINI_API_KEY: "usine-replay-key",
      GOOGLE_GEMINI_BASE_URL: "http://llm.replay.test/google",
      [ANTIGRAVITY_HOME]: home,
    };
    const source = mode === "record" ? "record" : yield* decodeTranscript(file);
    const tape = new Tape(source);
    tape.bind(cwd, "$WORKTREE");
    tape.bind(home, "$AGY_HOME");
    const transport = processTransport(tape, live, normalizeBridgeCommand);
    const acpLayer = antigravityAcpServerLive.pipe(Layer.provide(transport));
    const loginLock = Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect });
    const backend = antigravityChildLayer.pipe(
      Layer.provide(acpLayer),
      Layer.provide(loginLock),
      Layer.provide(transport),
      Layer.provide(NodeServices.layer),
      Layer.provideMerge(Layer.succeed(ChildSessionJournal, ChildSessionJournal.noop)),
    );
    const brain = BrainSpec.make({
      harness: Harness.make("antigravity"),
      model: ModelId.make(MODEL),
      options: { effort: Effort.make(EFFORT) },
    });
    const session = ChildSession.make({
      id: AgentSessionId.make(`replay-antigravity-${scenario}`),
      parentId: AgentSessionId.make("replay-parent"),
      agent: AgentName.make("worker"),
      brain,
    });
    const request = ChildRequest.make({
      session,
      cwd: WorkingDirectory.make(cwd),
      prompt: "Reply with exactly REPLAY_OK. Do not use tools.",
      host: LocalProcess.make({}),
      worker: WorkerName.make("local"),
      machine: Option.none(),
      environment,
    });
    const runtimeLayer = Layer.mergeAll(acpLayer, loginLock, transport, NodeServices.layer);

    const openRole = (role: RoleSpec, text: string) =>
      Effect.gen(function* () {
        const admitted = admitBrain(
          catalog,
          role,
          brain,
          AdmissionContext.make({ placement: "local", credential: "api-key" }),
        );
        assert(Result.isSuccess(admitted));
        const spec = SessionSpec.make({
          session: RoleSession.make({
            id: AgentSessionId.make(`replay-antigravity-${scenario}`),
            role: role.name,
            agent: AgentName.make("worker"),
            brain,
          }),
          admitted: admitted.success,
          host: LocalProcess.make({}),
          worker: WorkerName.make("local"),
          machine: Option.none(),
          cwd: WorkingDirectory.make(cwd),
          environment,
        });
        const policy = yield* continuationPolicy(spec, text, RestartState.make({})).pipe(
          Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
        );
        const runtime = yield* antigravityRuntime.pipe(Effect.provide(runtimeLayer));
        return { runtime, spec, policy, start: StartPrompt.make({ text }) };
      });

    const save =
      mode === "record"
        ? Effect.gen(function* () {
            const payload = Transcript.make({
              protocol: "antigravity-acp",
              harnessVersion: ANTIGRAVITY_CLI_VERSION,
              model: MODEL,
              scenario,
              environment: {
                HOME: "$AGY_HOME",
                GEMINI_API_KEY: "usine-replay-key",
                GOOGLE_GEMINI_BASE_URL: "http://llm.replay.test/google",
                [ANTIGRAVITY_HOME]: "$AGY_HOME",
              },
              entries: tape.entries,
            });
            const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Transcript))(payload);
            yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), { recursive: true });
            yield* fs.writeFileString(file, `${encoded}\n`);
          })
        : Effect.void;

    return { backend, request, runtimeLayer, openRole, tape, save, cwd };
  });

/** Role used for Antigravity structured-completion replay scenarios. */
export const structuredProbeRole = (persistence: "saved" | "ephemeral") =>
  RoleSpec.make({
    name: RoleName.make("antigravity-structured-probe"),
    placement: RolePlacements.make({
      placements: ["local"],
      reason: "The completion probe runs on the local worker",
    }),
    credential: Option.none(),
    nativeTools: "read",
    hostTools: false,
    persistence,
    interventions: false,
    output: "structured",
  });
