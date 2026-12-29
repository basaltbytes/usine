import { assert } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { type MachineId, WorkerName } from "@usine/core/worker";
import { Layer, Option, Result } from "effect";
import { type ChildHost, LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import type { AcpSessionResult } from "../../src/harness/antigravity/codec.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import { catalog, codingAgent } from "../../src/harness/catalog.ts";
import { SessionSpec } from "../../src/harness/contract.ts";
import { HostLoginLock, WorkingDirectory } from "../../src/runtime.ts";

export const noLoginLock = Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect });

/** The variables that a host login needs, spelled out so that a changed default fails a test. */
export const LOGIN_DEFAULTS = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
};

export const neonBrain = (effort = "high", model = "gemini-4-neon") =>
  BrainSpec.make({
    harness: Harness.make("antigravity"),
    model: ModelId.make(model),
    effort: Effort.make(effort),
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

export const makeAntigravitySpec = (options?: {
  readonly model?: string;
  readonly effort?: string;
  readonly credential?: "host-login" | "api-key" | "gateway-api-key";
  readonly environment?: Record<string, string>;
  readonly remote?: boolean;
  readonly host?: ChildHost;
  readonly worker?: WorkerName;
  readonly machine?: Option.Option<MachineId>;
}) => {
  const brain = neonBrain(options?.effort ?? "high", options?.model ?? "gemini-4-neon");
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
