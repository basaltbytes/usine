// SDK sessions answer through Promises, including the test's.
// @effect-diagnostics newPromise:off -- the scripted SDK speaks promises.
// @effect-diagnostics asyncFunction:off -- the scripted SDK speaks promises.
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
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

const turn = (brain: BrainSpec, saved = Option.none<HarnessSession>()) =>
  runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make("conversation-1"),
      brain,
      seat,
      saved,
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
  [
    "thread/resume",
    { thread: { id: "thread-1", turns: [] }, model: "gpt-6-astra", modelProvider: "openai" },
  ],
  ["turn/start", { turn: { id: "turn-1" } }],
]);

/**
 * The first hook decision about a call, which fails when no installed hook decides. Claude Code
 * doesn't ask `canUseTool` about a call that a managed rule allows, but it runs every hook, and one
 * that denies wins.
 */
const hookDecision = (options: ClaudeQueryOptions, name: string, input: Schema.Json) =>
  Promise.any(
    (options.hooks?.PreToolUse ?? [])
      .flatMap(({ hooks }) => hooks)
      .map(async (hook) => {
        const output = await hook(
          {
            hook_event_name: "PreToolUse",
            session_id: "session-1",
            transcript_path: "/transcript",
            cwd: "/conversation",
            tool_name: name,
            tool_input: input,
            tool_use_id: "call-2",
          },
          "call-2",
          { signal: new AbortController().signal },
        );
        const decided = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
        if (decided?.hookEventName !== "PreToolUse") throw new Error("The hook decides nothing");
        return decided.permissionDecision;
      }),
  );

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

      const read = yield* Effect.promise(() =>
        hookDecision(options, "Read", { file_path: "/etc/hosts" }),
      );
      assert.strictEqual(read, "deny");
      const command = yield* Effect.promise(() =>
        hookDecision(options, "Bash", { command: "cat /etc/hosts" }),
      );
      assert.strictEqual(command, "deny");
    }).pipe(
      Effect.provide([NodeServices.layer, NodeCrypto.layer]),
      Effect.provideService(HostLoginLock, { withLock: () => (effect) => effect }),
      Effect.scoped,
    ),
  );

  it.effect(
    "runs a new and a resumed Codex thread in its sandbox, without the member's tools",
    () =>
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
        const saved = HarnessSession.make({
          id: HarnessSessionId.make("thread-1"),
          cwd: "/conversation",
        });
        const newTurn = requests.get("turn/start");
        requests.delete("turn/start");
        yield* turn(brainOf("codex", "gpt-6-astra"), Option.some(saved)).pipe(
          Effect.provide(registry("codex", codexRuntime).pipe(Layer.provide(appServer))),
        );
        const confined = {
          sandbox: "read-only",
          approvalPolicy: "never",
          config: { mcp_servers: { "team.files": { enabled: false } } },
        };
        const sandboxPolicy = { type: "readOnly", networkAccess: false };
        for (const method of ["thread/start", "thread/resume"])
          assert.deepInclude(requests.get(method), confined, method);
        assert.deepInclude(newTurn, { sandboxPolicy });
        assert.deepInclude(requests.get("turn/start"), { sandboxPolicy });
        assert.lengthOf(clients, 2);
        for (const client of clients) {
          const command = codexAppServerCommand(client);
          assert(command._tag === "StandardCommand");
          assert.includeMembers(
            [...command.args],
            [
              'sandbox_mode="read-only"',
              'web_search="disabled"',
              "features.hooks=false",
              "notify=[]",
            ],
          );
          assert.notInclude(command.args, 'cli_auth_credentials_store="file"');
        }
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
