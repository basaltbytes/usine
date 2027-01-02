import { Harness, BrainSpec, Effort, effortOptions, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession, RoleName, RoleSession } from "@usine/core/agent/session";
import { AgentName } from "@usine/core/agent";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { WorkerName } from "@usine/core/worker";
import { type ChildHost, LocalProcess } from "../../../src/child-host/child-host.ts";
import { AdmissionContext, AdmittedBrain } from "../../../src/harness/admission.ts";
import { SessionSpec } from "../../../src/harness/contract.ts";
import { RolePlacements, RoleSpec } from "../../../src/harness/role.ts";
import {
  CodexAppServer,
  type CodexClient,
  type CodexConnection,
  type CodexNotification,
} from "../../../src/harness/codex/app-server.ts";
import { ChildRequest, SessionOperationError, WorkingDirectory } from "../../../src/runtime.ts";

export const request = (
  model = "gpt-5.6-terra",
  effort: Effort | null = Effort.make("persistent"),
  host: ChildHost = LocalProcess.make(),
) =>
  ChildRequest.make({
    worker: WorkerName.make("worker-1"),
    machine: Option.none(),
    environment: { HOME: "/home/worker", PATH: "/usr/bin:/bin" },
    host,
    session: ChildSession.make({
      id: AgentSessionId.make("codex-child-1"),
      parentId: AgentSessionId.make("parent-1"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness: Harness.make("codex"),
        model: ModelId.make(model),
        options: effortOptions(effort ?? undefined),
      }),
    }),
    cwd: WorkingDirectory.make("/workspace/repo"),
    prompt: "Implement the focused task.",
    receipts: Option.some([]),
  });

export const successfulResponses = (
  models: ReadonlyArray<{
    readonly id: string;
    readonly model: string;
    readonly hidden?: boolean;
  }>,
) =>
  ({
    initialize: {},
    "account/read": {
      account: { type: "chatgpt", email: "operator@example.com" },
      requiresOpenaiAuth: true,
    },
    "model/list": { data: models },
    "thread/start": {
      modelProvider: "openai",
      thread: { id: "thread-1" },
      model: "gpt-5.6-terra",
    },
    "turn/start": { turn: { id: "turn-1" } },
    "turn/steer": {},
    "turn/interrupt": {},
  }) satisfies Readonly<Record<string, Schema.Json>>;

/** A Codex `userMessage` item that records `text`. */
export const userMessage = (id: string, text: string) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text, text_elements: [] }],
});

export const connectionLayer = (
  responses: Readonly<Record<string, Schema.Json>>,
  notifications: ReadonlyArray<CodexNotification> = [],
  calls: Array<{ readonly method: string; readonly params: Schema.Json }> = [],
  close: CodexConnection["close"] = Effect.void,
  clients: Array<CodexClient> = [],
) =>
  Layer.succeed(CodexAppServer)({
    stop: () => Effect.void,
    open: (client) =>
      Effect.sync(() => clients.push(client)).pipe(
        Effect.as({
          close,
          notifications: Stream.fromIterable(notifications),
          notify: (_operation, method, params) =>
            Effect.sync(() => {
              calls.push({ method, params });
            }),
          request: (_operation, method, params) =>
            Effect.gen(function* () {
              calls.push({ method, params });
              const response = responses[method];
              if (response === undefined) {
                return yield* SessionOperationError.make({
                  operation: "stream",
                  sessionId: Option.none(),
                  message: `Unexpected ${method}`,
                  cause: new Error(method),
                });
              }
              return response;
            }),
        } satisfies CodexConnection),
      ),
  });

/** The notifications of a turn that ends with the message `Done.`. */
export const finishedTurn: ReadonlyArray<CodexNotification> = [
  {
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      item: { type: "agentMessage", id: "m-1", text: "Done." },
    },
  },
  {
    method: "turn/completed",
    params: { turn: { id: "turn-1", status: "completed", error: null } },
  },
];

/** A structured completion session on `model` at `effort`, or without one for `null`. */
export const completionSpec = (model: string, effort: string | null = "low") => {
  const brain = BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make(model),
    options: effort === null ? {} : { effort: Effort.make(effort) },
  });
  const role = RoleSpec.make({
    name: RoleName.make("decision"),
    placement: RolePlacements.make({ placements: ["local"], reason: "The test runs locally" }),
    credential: Option.none(),
    nativeTools: "all",
    hostTools: false,
    persistence: "ephemeral",
    interventions: false,
    output: "structured",
  });
  return SessionSpec.make({
    session: RoleSession.make({
      id: AgentSessionId.make("codex-completion-1"),
      role: role.name,
      agent: AgentName.make("developer"),
      brain,
    }),
    admitted: AdmittedBrain.make({
      role,
      brain,
      context: AdmissionContext.make({ placement: "local", credential: "host-login" }),
      pool: Option.none(),
    }),
    host: LocalProcess.make(),
    worker: WorkerName.make("local"),
    machine: Option.none(),
    cwd: WorkingDirectory.make("/workspace/repo"),
    environment: { HOME: "/home/worker" },
  });
};

/** A command that ran in `turnId`. After it, the answer of the turn is no reply to a steer. */
export const ranCommand = (turnId: string) =>
  ["inProgress", "completed"].map((status) => ({
    method: status === "completed" ? "item/completed" : "item/started",
    params: {
      threadId: "thread-1",
      turnId,
      item: { type: "commandExecution", id: "after-steer", status },
    },
  }));
