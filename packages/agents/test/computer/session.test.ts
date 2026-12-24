// SDK sessions answer through Promises, including the test's.
// @effect-diagnostics newPromise:off -- the scripted SDK speaks promises.
// @effect-diagnostics asyncFunction:off -- the scripted SDK speaks promises.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, Layer, Option, Result, Schema, Stream } from "effect";
import { Toolkit } from "effect/ai";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { catalog, HarnessCatalog } from "../../src/harness/catalog.ts";
import { claudeRuntime } from "../../src/harness/claude/claude.ts";
import { ClaudeSdk, type ClaudeQueryOptions } from "../../src/harness/claude/sdk.ts";
import {
  CodexAppServer,
  type CodexClient,
  codexAppServerCommand,
} from "../../src/harness/codex/app-server.ts";
import { codexRuntime } from "../../src/harness/codex/codex.ts";
import { Harnesses } from "../../src/harness/registry.ts";
import type { HarnessRuntime } from "../../src/harness/runtime.ts";
import {
  admitSupervisor,
  runSupervisorTurn,
  SupervisorSeat,
  SupervisorTurn,
} from "../../src/harness/supervisor/turn.ts";
import { HostLoginLock, WorkingDirectory } from "../../src/runtime.ts";

const brainOf = (harness: string, model: string) =>
  BrainSpec.make({ harness: Harness.make(harness), model: ModelId.make(model), effort: "medium" });

const seat = SupervisorSeat.make({
  host: LocalProcess.make(),
  placement: "computer",
  worker: WorkerName.make("computer"),
  cwd: WorkingDirectory.make("/conversation"),
  environment: { HOME: "/Users/ada", PATH: "/usr/bin" },
  credential: "host-login",
  restored: false,
});

const registry = <E, R>(harness: string, runtime: Effect.Effect<HarnessRuntime, E, R>) =>
  Layer.unwrap(
    Effect.map(runtime, (opened) =>
      Harnesses.layerFrom(
        HarnessCatalog.make({
          descriptors: catalog.descriptors.filter(({ id }) => id === harness),
        }),
        [opened],
      ),
    ),
  );

const turn = (brain: BrainSpec) =>
  runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make("conversation-1"),
      brain,
      seat,
      saved: Option.none(),
      usage: Option.none(),
      message: "What needs me?",
    }),
    Toolkit.empty,
  );

const codexResponses = new Map<string, Schema.Json>([
  ["account/read", { account: { type: "chatgpt", planType: "plus" }, requiresOpenaiAuth: true }],
  ["config/read", { config: { mcp_servers: { "team.files": { command: "files" } } } }],
  ["model/list", { data: [{ id: "gpt-6-astra", model: "gpt-6-astra" }], nextCursor: null }],
  ["thread/start", { thread: { id: "thread-1" }, model: "gpt-6-astra", modelProvider: "openai" }],
  ["turn/start", { turn: { id: "turn-1" } }],
]);

describe("a supervisor session on a member's computer", () => {
  it.effect("keeps Claude Code's permission checks and loads none of the member's settings", () =>
    Effect.gen(function* () {
      const opened: Array<ClaudeQueryOptions> = [];
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (_input, options) => {
          opened.push(options);
          return {
            close: () => undefined,
            interrupt: () => Promise.resolve(),
            supportedModels: () => Promise.resolve([{ value: "claude-sonnet-5-5" }]),
            usesApiKey: () => Promise.resolve(false),
            async *[Symbol.asyncIterator]() {
              yield { type: "system", subtype: "init", session_id: options.sessionId ?? "" };
              yield { type: "result", subtype: "success", result: "Nothing waits for you." };
            },
          };
        },
      });
      yield* turn(brainOf("claude", "claude-sonnet-5-5")).pipe(
        Effect.provide(registry("claude", claudeRuntime).pipe(Layer.provide(sdk))),
      );
      const [options] = opened;
      assert(options !== undefined);
      assert.strictEqual(options.permissionMode, "default");
      assert.isUndefined(options.allowDangerouslySkipPermissions);
      assert.deepStrictEqual(options.settingSources, []);
      assert.sameMembers(Array.isArray(options.tools) ? options.tools : [], [
        "Read",
        "Grep",
        "Glob",
      ]);
      const { canUseTool } = options;
      assert(canUseTool !== undefined);
      const refused = yield* Effect.promise(() =>
        canUseTool(
          "Read",
          { file_path: "/etc/hosts" },
          { signal: new AbortController().signal, toolUseID: "call-1", requestId: "request-1" },
        ),
      );
      assert.strictEqual(refused?.behavior, "deny");
    }).pipe(
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect }),
      Effect.scoped,
    ),
  );

  it.effect("runs Codex in its read-only sandbox, without the member's MCP servers", () =>
    Effect.gen(function* () {
      const clients: Array<CodexClient> = [];
      const requests = new Map<string, Schema.Json>();
      const appServer = Layer.succeed(CodexAppServer)({
        stop: () => Effect.void,
        open: (client) =>
          Effect.sync(() => {
            clients.push(client);
            return {
              close: Effect.void,
              notify: () => Effect.void,
              request: (_operation: string, method: string, params: Schema.Json) =>
                Effect.sync(() => {
                  requests.set(method, params);
                  return codexResponses.get(method) ?? {};
                }),
              notifications: Stream.make(
                {
                  method: "item/completed",
                  params: {
                    threadId: "thread-1",
                    turnId: "turn-1",
                    item: { type: "agentMessage", id: "message-1", text: "Nothing." },
                  },
                },
                {
                  method: "turn/completed",
                  params: {
                    threadId: "thread-1",
                    turn: { id: "turn-1", status: "completed", error: null },
                  },
                },
              ),
            };
          }),
      });
      yield* turn(brainOf("codex", "gpt-6-astra")).pipe(
        Effect.provide(registry("codex", codexRuntime).pipe(Layer.provide(appServer))),
      );
      const thread = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          sandbox: Schema.String,
          approvalPolicy: Schema.String,
          config: Schema.Json,
        }),
      )(requests.get("thread/start"));
      assert.strictEqual(thread.sandbox, "read-only");
      assert.strictEqual(thread.approvalPolicy, "never");
      assert.deepStrictEqual(thread.config, { mcp_servers: { "team.files": { enabled: false } } });
      const { sandboxPolicy } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ sandboxPolicy: Schema.Json }),
      )(requests.get("turn/start"));
      assert.deepStrictEqual(sandboxPolicy, { type: "readOnly", networkAccess: false });
      const [client] = clients;
      assert(client !== undefined);
      const command = codexAppServerCommand(client);
      assert(command._tag === "StandardCommand");
      assert.include(command.args, 'sandbox_mode="read-only"');
      assert.notInclude(command.args, 'cli_auth_credentials_store="file"');
    }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]), Effect.scoped),
  );

  it("admits only a harness's own login, on a harness that confines itself to reading", () => {
    const at = (harness: string, credential: "host-login" | "gateway-api-key") =>
      Result.isSuccess(
        admitSupervisor(catalog, brainOf(harness, "test/model"), credential, "read", "computer"),
      );
    assert.isTrue(at("claude", "host-login"));
    assert.isTrue(at("codex", "host-login"));
    assert.isFalse(at("claude", "gateway-api-key"));
    assert.isFalse(at("codex", "gateway-api-key"));
    assert.isFalse(at("pi", "host-login"));
    assert.isFalse(at("opencode", "host-login"));
  });
});
