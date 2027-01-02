import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { Effort, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleName,
  RoleSession,
  TokenCount,
  type AgentSessionEvent,
} from "@usine/core/agent/session";
import { Steer } from "@usine/core/attempt/channel";
import { jsonKey } from "@usine/core/json-key";
import { WorkerName } from "@usine/core/worker";
import {
  Cause,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Stream,
} from "effect";
import { Tool, Toolkit } from "effect/ai";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { ChildProcessLost } from "../../src/child-host/process.ts";
import {
  antigravityPrintArgs,
  resolveAntigravityHome,
} from "../../src/harness/antigravity/acp-server.ts";
import {
  AntigravityAcpServer,
  antigravityRuntime,
} from "../../src/harness/antigravity/antigravity.ts";
import {
  classifyRpcError,
  extractUsage,
  failAntigravityTurn,
  lacksAntigravitySession,
} from "../../src/harness/antigravity/codec.ts";
import type {
  AntigravityConnection,
  AntigravityNotification,
  AntigravityPrintRequest,
  AntigravityPrintResult,
} from "../../src/harness/antigravity/connection.ts";
import {
  ANTIGRAVITY_CLI_VERSION,
  ANTIGRAVITY_HOME,
  antigravityPlan,
} from "../../src/harness/antigravity/descriptor.ts";
import {
  antigravityModelNames,
  configureAntigravitySession,
  resolveAntigravityModel,
} from "../../src/harness/antigravity/model.ts";
import { unsupportedAntigravityVersion } from "../../src/harness/antigravity/preflight.ts";
import { serveAntigravityTools } from "../../src/harness/antigravity/tools.ts";
import { admitBrain, AdmissionContext } from "../../src/harness/admission.ts";
import { catalog } from "../../src/harness/catalog.ts";
import { CONTINUATION_MESSAGE, continuationPolicy } from "../../src/harness/continuation.ts";
import { SessionSpec, StartPrompt, StartResume } from "../../src/harness/contract.ts";
import { apiKeys } from "../../src/harness/pool.ts";
import { RolePlacements, RoleSpec } from "../../src/harness/role.ts";
import { hostToolSet } from "../../src/harness/tools.ts";
import {
  AgentCapacityError,
  ChildSessionJournal,
  PoolUnavailableError,
  RestartState,
  SessionOperationError,
  UnknownModelError,
  WorkingDirectory,
} from "../../src/runtime.ts";
import {
  acpReply,
  LOGIN_DEFAULTS,
  makeAntigravitySpec as makeSpec,
  neonBrain,
  noLoginLock,
  openSession,
  sampleSession,
} from "./support.ts";

describe("Antigravity harness", () => {
  it("resolves USINE_ANTIGRAVITY_HOME into a relative --gemini-dir when inside HOME, or overrides HOME when outside", () => {
    const inside = resolveAntigravityHome({
      HOME: "/home/usine",
      [ANTIGRAVITY_HOME]: "/home/usine/.usine/attempts/a1/home",
    });
    assert.deepStrictEqual(inside.args, ["--gemini-dir", ".usine/attempts/a1/home"]);
    assert.strictEqual(inside.environment.HOME, "/home/usine");

    const outside = resolveAntigravityHome({
      HOME: "/home/usine",
      [ANTIGRAVITY_HOME]: "/tmp/isolated-agy",
    });
    assert.deepStrictEqual(outside.args, ["--gemini-dir", "."]);
    assert.strictEqual(outside.environment.HOME, "/tmp/isolated-agy");

    const unset = resolveAntigravityHome({ HOME: "/home/usine" });
    assert.deepStrictEqual(unset.args, []);
    assert.strictEqual(unset.environment.HOME, "/home/usine");
  });

  it("builds read-only headless print arguments with modelProvider settings and dash-safe prompts", () => {
    const request = {
      cwd: WorkingDirectory.make("/tmp/ws"),
      sessionId: Option.none(),
      environment: {},
      host: LocalProcess.make({}),
      model: ModelId.make("gemini-4-neon"),
      effort: Effort.make("xhigh"),
      prompt: "--leading-dash prompt",
      jsonSchema: '{"type":"object"}',
      modelProvider: "gemini" as const,
    };
    const printArgs = antigravityPrintArgs(request);
    assert.include(printArgs, "--no-server");
    assert.include(printArgs, "--output-format");
    assert.include(printArgs, "json");
    assert.include(printArgs, "--json-schema");
    assert.include(printArgs, "--mode");
    assert.include(printArgs, "plan");
    assert.notInclude(printArgs, "--dangerously-skip-permissions");
    assert.include(printArgs, "--settings");
    assert.include(printArgs, '{"modelProvider":"gemini"}');
    assert.include(printArgs, "--print=--leading-dash prompt");
    assert.strictEqual(printArgs[printArgs.indexOf("--effort") + 1], "xhigh");
    // Catches an unset effort that Antigravity gets as one that it has to run at.
    assert.notInclude(antigravityPrintArgs({ ...request, effort: undefined }), "--effort");
  });

  it.effect(
    "validates models against ACP configOptions and fails with UnknownModelError for unlisted models",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(antigravityModelNames(sampleSession), [
          "gemini-4-neon",
          "gemini-4-carbon",
          "gemini-3.1-pro",
        ]);

        const neon = yield* resolveAntigravityModel(
          sampleSession,
          neonBrain("high", "gemini-4-neon"),
        );
        assert.strictEqual(neon.kind, "config");
        assert.strictEqual(neon.modelId, "gemini-4-neon");

        const suffixed = yield* resolveAntigravityModel(
          sampleSession,
          neonBrain("high", "gemini-4-neon-xhigh"),
        );
        assert.strictEqual(suffixed.kind, "direct");

        const unknown = yield* resolveAntigravityModel(
          sampleSession,
          neonBrain("high", "gemini-99-nonexistent"),
        ).pipe(Effect.flip);
        assert(Schema.is(UnknownModelError)(unknown));
        assert.strictEqual(unknown.harness, "antigravity");
        assert.strictEqual(unknown.model, "gemini-99-nonexistent");
      }),
  );

  it.effect("configures model, thought_level, and mode via ACP session RPCs", () =>
    Effect.gen(function* () {
      const sent: Array<readonly [string, Schema.Json]> = [];
      const fakeConn: AntigravityConnection = {
        close: Effect.void,
        notifications: Stream.empty,
        mcpServers: [],
        request: (_op, method, params) =>
          Effect.sync(() => {
            sent.push([method, params]);
            return {};
          }),
        notify: () => Effect.void,
      };
      const resolved = yield* configureAntigravitySession(
        fakeConn,
        sampleSession,
        neonBrain("max", "gemini-4-carbon"),
        "all",
      );
      assert.strictEqual(resolved, "gemini-4-carbon");
      assert.deepStrictEqual(sent, [
        [
          "session/set_config_option",
          { sessionId: "conv-123", configId: "model", value: "gemini-4-carbon" },
        ],
        [
          "session/set_config_option",
          { sessionId: "conv-123", configId: "thought_level", value: "xhigh" },
        ],
        ["session/set_mode", { sessionId: "conv-123", modeId: "accept-edits" }],
      ]);

      sent.length = 0;
      yield* configureAntigravitySession(
        fakeConn,
        sampleSession,
        neonBrain("off", "gemini-4-neon"),
        "read",
      );
      assert.deepStrictEqual(sent, [
        [
          "session/set_config_option",
          { sessionId: "conv-123", configId: "thought_level", value: "low" },
        ],
        ["session/set_mode", { sessionId: "conv-123", modeId: "plan" }],
      ]);
    }),
  );

  it("extracts usage and prices Gemini 4 Neon, suffixed model IDs, and long-context Gemini 3.1 Pro requests", () => {
    const neonUsage = extractUsage(
      { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, totalTokens: 1_100_000 },
      ModelId.make("gemini-4-neon"),
    );
    assert.strictEqual(neonUsage.totalTokens, TokenCount.make(1_100_000));
    assert(Option.isSome(neonUsage.costUsd));
    // 1M * $3 + 0.1M * $15 = $4.50
    assert.closeTo(neonUsage.costUsd.value, 4.5, 1e-6);

    const suffixedUsage = extractUsage(
      { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, totalTokens: 1_100_000 },
      ModelId.make("gemini-4-neon-xhigh"),
    );
    assert(Option.isSome(suffixedUsage.costUsd));
    assert.closeTo(suffixedUsage.costUsd.value, 4.5, 1e-6);

    const longProUsage = extractUsage(
      { inputTokens: 250_000, cachedTokens: 0, outputTokens: 100_000, totalTokens: 350_000 },
      ModelId.make("gemini-3.1-pro"),
    );
    assert(Option.isSome(longProUsage.costUsd));
    // Long-context tier (>200k): 0.25M * $4 + 0.1M * $18 = $2.80
    assert.closeTo(longProUsage.costUsd.value, 2.8, 1e-6);
  });

  it("classifies RPC authentication, capacity, and missing-session errors accurately", () => {
    assert.strictEqual(
      classifyRpcError(-32000, "Authentication required").reason,
      "authentication",
    );
    assert.strictEqual(classifyRpcError(-32002, "Session not found").reason, "not-found");
    assert.strictEqual(
      classifyRpcError(-32603, "429 RESOURCE_EXHAUSTED quota exceeded").reason,
      "capacity",
    );
    assert.isTrue(lacksAntigravitySession(classifyRpcError(-32002, "Session not found")));
    assert.isFalse(
      lacksAntigravitySession(
        SessionOperationError.make({
          operation: "launch",
          sessionId: Option.none(),
          message: "agy: command not found",
          cause: undefined,
        }),
      ),
    );
    assert.isFalse(
      lacksAntigravitySession(
        SessionOperationError.make({
          operation: "stream",
          sessionId: Option.none(),
          message: "Session not found (-32002)",
          cause: undefined,
        }),
      ),
    );

    const capacity = failAntigravityTurn(
      AgentSessionId.make("s1"),
      ModelId.make("gemini-4-neon"),
      apiKeys.id,
      "HTTP 429 RESOURCE_EXHAUSTED",
    );
    assert(Schema.is(AgentCapacityError)(capacity));

    const auth = failAntigravityTurn(
      AgentSessionId.make("s1"),
      ModelId.make("gemini-4-neon"),
      apiKeys.id,
      "Authentication required",
      classifyRpcError(-32000, "Authentication required"),
    );
    assert(Schema.is(PoolUnavailableError)(auth));
  });

  it("validates CLI version strings", () => {
    assert.isTrue(Option.isNone(unsupportedAntigravityVersion(ANTIGRAVITY_CLI_VERSION)));
    assert.isTrue(Option.isNone(unsupportedAntigravityVersion(`agy ${ANTIGRAVITY_CLI_VERSION}\n`)));
    assert.isTrue(Option.isNone(unsupportedAntigravityVersion("1.7.0")));
    assert.isTrue(Option.isSome(unsupportedAntigravityVersion("1.6.4")));
    assert.isTrue(Option.isSome(unsupportedAntigravityVersion("0.1.0")));
    assert.isTrue(Option.isSome(unsupportedAntigravityVersion("not-a-version")));
  });

  it.effect("serves usine host tools over MCP JSON-RPC (initialize, tools/list, tools/call)", () =>
    Effect.gen(function* () {
      const Echo = Tool.make("echo_note", {
        description: "Echoes a note.",
        parameters: Schema.Struct({ text: Schema.String }),
        success: Schema.String,
        failure: Schema.String,
      });
      const toolkit = Toolkit.make(Echo);
      const handlers = toolkit.toLayer({
        echo_note: ({ text }) =>
          text === "fail" ? Effect.fail("boom") : Effect.succeed(`echo:${text}`),
      });
      const tools = yield* hostToolSet(toolkit).pipe(Effect.provide(handlers));
      const served = yield* serveAntigravityTools(tools, AgentSessionId.make("s-tools"));
      assert.deepStrictEqual(served.mcpGroups, ["usine"]);
      assert(served.serveMcp !== undefined);

      const McpToolsList = Schema.Struct({
        tools: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            _meta: Schema.Struct({ "antigravity/alwaysLoad": Schema.Boolean }),
          }),
        ),
      });
      const McpCallResult = Schema.Struct({
        isError: Schema.Boolean,
        content: Schema.Array(Schema.Struct({ text: Schema.String })),
      });
      const listReply = yield* served.serveMcp({
        group: "usine",
        method: "tools/list",
        params: {},
      });
      assert(listReply.ok);
      const list = yield* Schema.decodeUnknownEffect(McpToolsList)(listReply.result);
      assert.deepStrictEqual(
        list.tools.map((t) => [t.name, t._meta["antigravity/alwaysLoad"]]),
        [["echo_note", true]],
      );

      const okReply = yield* served.serveMcp({
        group: "usine",
        method: "tools/call",
        params: { name: "echo_note", arguments: { text: "hello" } },
      });
      assert(okReply.ok);
      const ok = yield* Schema.decodeUnknownEffect(McpCallResult)(okReply.result);
      assert.isFalse(ok.isError);
      assert.strictEqual(ok.content[0]?.text, "echo:hello");

      const errReply = yield* served.serveMcp({
        group: "usine",
        method: "tools/call",
        params: { name: "echo_note", arguments: { text: "fail" } },
      });
      assert(errReply.ok);
      const err = yield* Schema.decodeUnknownEffect(McpCallResult)(errReply.result);
      assert.isTrue(err.isError);
      assert.include(err.content[0]?.text ?? "", "boom");

      const unknownReply = yield* served.serveMcp({
        group: "usine",
        method: "tools/nonexistent",
        params: {},
      });
      assert(!unknownReply.ok);
      assert.strictEqual(unknownReply.code, -32601);

      assert.strictEqual(
        served.resolveToolName("call_mcp_tool", { ServerName: "usine", ToolName: "echo_note" }),
        "echo_note",
      );
      assert.strictEqual(served.resolveToolName("run_command", undefined), "run_command");
    }),
  );

  it.effect("runs a full ACP session streaming reasoning, tool calls, text, and usage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const notifications = yield* Queue.make<
          AntigravityNotification,
          SessionOperationError | Cause.Done
        >();
        const methods: Array<string> = [];
        const fakeServer = Layer.succeed(AntigravityAcpServer, {
          stop: () => Effect.void,
          runPrint: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
          open: () =>
            Effect.succeed({
              close: Queue.end(notifications).pipe(Effect.asVoid),
              notifications: Stream.fromQueue(notifications),
              mcpServers: [],
              notify: (_op, method) => Effect.sync(() => void methods.push(method)),
              request: (_op, method) =>
                Effect.gen(function* () {
                  methods.push(method);
                  if (method === "initialize") return { protocolVersion: 1 };
                  if (method === "session/new") return sampleSession;
                  if (method === "session/set_mode" || method === "session/set_config_option")
                    return {};
                  if (method === "session/prompt") {
                    yield* Queue.offer(notifications, {
                      method: "session/update",
                      params: {
                        sessionId: "conv-123",
                        update: {
                          sessionUpdate: "agent_thought_chunk",
                          content: { type: "text", text: "Thinking through the task" },
                        },
                      },
                    });
                    yield* Queue.offer(notifications, {
                      method: "session/update",
                      params: {
                        sessionId: "conv-123",
                        update: {
                          sessionUpdate: "tool_call",
                          toolCallId: "tc-1",
                          title: "run_command",
                          rawInput: { command: "echo ok" },
                        },
                      },
                    });
                    yield* Queue.offer(notifications, {
                      method: "session/update",
                      params: {
                        sessionId: "conv-123",
                        update: {
                          sessionUpdate: "tool_call_update",
                          toolCallId: "tc-1",
                          status: "completed",
                          content: [{ type: "content", content: { type: "text", text: "ok" } }],
                        },
                      },
                    });
                    yield* Queue.offer(notifications, {
                      method: "session/update",
                      params: {
                        sessionId: "conv-123",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "All done!" },
                        },
                      },
                    });
                    yield* Queue.offer(notifications, {
                      method: "session/update",
                      params: {
                        sessionId: "conv-123",
                        update: {
                          sessionUpdate: "usage_update",
                          used: 1400,
                          size: 1048576,
                        },
                      },
                    });
                    return {
                      stopReason: "end_turn",
                      _meta: {
                        antigravity: {
                          turnUsage: {
                            inputTokens: 1200,
                            cachedReadTokens: 200,
                            outputTokens: 250,
                            thoughtTokens: 50,
                            totalTokens: 1700,
                          },
                        },
                      },
                    };
                  }
                  return {};
                }),
            } satisfies AntigravityConnection),
        });

        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, NodeServices.layer]),
        );
        const spec = makeSpec({ credential: "gateway-api-key" });
        const policy = yield* continuationPolicy(spec, "Run task", RestartState.make({})).pipe(
          Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
        );
        const opened = yield* runtime.open(spec, StartPrompt.make({ text: "Run echo ok" }), policy);
        const eventsFiber = yield* opened.running.events.pipe(Stream.runCollect, Effect.forkScoped);
        const result = yield* opened.running.result;
        const events: ReadonlyArray<AgentSessionEvent> = yield* Fiber.join(eventsFiber);

        assert.strictEqual(result.message, "All done!");
        assert.include(methods, "initialize");
        assert.include(methods, "session/new");
        assert.include(methods, "session/set_mode");
        assert.include(methods, "session/prompt");

        const tags = events.map((e) => e._tag);
        assert.include(tags, "SessionStarted");
        assert.include(tags, "ReasoningOutput");
        assert.include(tags, "ToolStarted");
        assert.include(tags, "ToolFinished");
        assert.include(tags, "TextOutput");
        assert.include(tags, "SessionTokensUpdated");
        assert.strictEqual(tags.at(-1), "SessionFinished");

        const toolFinished = events.find((e) => e._tag === "ToolFinished");
        assert(toolFinished !== undefined && toolFinished._tag === "ToolFinished");
        assert.strictEqual(toolFinished.output, "ok");

        const usage = events.find((e) => e._tag === "SessionTokensUpdated");
        assert(usage !== undefined && usage._tag === "SessionTokensUpdated");
        assert.strictEqual(usage.totalTokens, TokenCount.make(1500));
        assert(Option.isSome(usage.costUsd));
        assert(Option.isSome(usage.context));
        assert.strictEqual(usage.context.value.used, 1400);
        assert.strictEqual(usage.context.value.window, 1048576);
        assert.deepStrictEqual(usage.session.pool, Option.some(apiKeys.id));
      }),
    ),
  );

  // Catches a continuation that waits for a turn that never starts.
  it.effect("starts one more turn after a turn that only answered a steer", () =>
    Effect.gen(function* () {
      const notifications = yield* Queue.make<
        AntigravityNotification,
        SessionOperationError | Cause.Done
      >();
      const prompts: Array<string> = [];
      const steered = yield* Deferred.make<void>();
      const says = (text: string) =>
        Queue.offer(notifications, {
          method: "session/update",
          params: {
            sessionId: "conv-123",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        });
      const fakeServer = Layer.succeed(AntigravityAcpServer, {
        stop: () => Effect.void,
        runPrint: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        open: () =>
          Effect.succeed({
            close: Queue.end(notifications).pipe(Effect.asVoid),
            notifications: Stream.fromQueue(notifications),
            mcpServers: [],
            notify: () => Effect.void,
            request: (_op, method, params) =>
              Effect.gen(function* () {
                if (method !== "session/prompt") return acpReply(method);
                prompts.push(jsonKey(params));
                if (prompts.length === 1) {
                  yield* Deferred.await(steered);
                  yield* says("It has the parser.");
                } else if (prompts.length === 3) yield* says("Task done");
                // The reader takes the text before the turn's response arrives.
                for (let spin = 0; spin < 50; spin++) yield* Effect.yieldNow;
                return { stopReason: "end_turn" };
              }),
          } satisfies AntigravityConnection),
      });
      const runtime = yield* antigravityRuntime.pipe(
        Effect.provide([fakeServer, noLoginLock, NodeServices.layer]),
      );
      const { running } = yield* openSession(runtime, makeSpec({ credential: "api-key" }));
      const read = yield* Deferred.make<void>();
      yield* running.intervene(Steer.make({ message: "Why this file?" }), () =>
        Deferred.succeed(read, undefined).pipe(Effect.asVoid),
      );
      yield* Deferred.await(read);
      yield* Deferred.succeed(steered, undefined);
      assert.strictEqual((yield* running.result).message, "Task done");
      assert.lengthOf(prompts, 3);
      assert.include(prompts[2], CONTINUATION_MESSAGE);
    }).pipe(Effect.scoped),
  );

  // Catches a completion of a brain without an effort that asks Antigravity for one.
  it.effect.each(["medium", null])(
    "runs a structured completion in print mode at the effort %s",
    (effort) =>
      Effect.gen(function* () {
        let captured: AntigravityPrintRequest | undefined;
        const fakeServer = Layer.succeed(AntigravityAcpServer, {
          stop: () => Effect.void,
          open: () => Effect.die("not used"),
          runPrint: (req) =>
            Effect.sync((): AntigravityPrintResult => {
              captured = req;
              return {
                exitCode: 0,
                stdout:
                  '{"structured_output":{"verdict":"approved","score":9},"usage":{"input_tokens":500,"output_tokens":40,"cached_tokens":0,"total_tokens":540}}',
                stderr: "",
              };
            }),
        });
        const runtime = yield* antigravityRuntime.pipe(
          Effect.provide([fakeServer, noLoginLock, NodeServices.layer]),
        );
        const role = RoleSpec.make({
          name: RoleName.make("structured-probe"),
          placement: RolePlacements.make({ placements: ["local"], reason: "local" }),
          credential: Option.none(),
          nativeTools: "read",
          hostTools: false,
          persistence: "ephemeral",
          interventions: false,
          output: "structured",
        });
        const brain = neonBrain(effort);
        const admitted = admitBrain(
          catalog,
          role,
          brain,
          AdmissionContext.make({ placement: "local", credential: "host-login" }),
        );
        assert(Result.isSuccess(admitted));
        const spec = SessionSpec.make({
          session: RoleSession.make({
            id: AgentSessionId.make("comp-1"),
            role: role.name,
            agent: AgentName.make("reviewer"),
            brain,
          }),
          admitted: admitted.success,
          host: LocalProcess.make({}),
          worker: WorkerName.make("local"),
          machine: Option.none(),
          cwd: WorkingDirectory.make("/tmp/ws"),
          environment: {},
        });
        const Output = Schema.Struct({ verdict: Schema.String, score: Schema.Int });
        const completion = yield* runtime.complete(spec, "Grade this diff", Output);
        assert.deepStrictEqual(completion.value, { verdict: "approved", score: 9 });
        assert.strictEqual(completion.usage.totalTokens, TokenCount.make(540));
        assert.deepStrictEqual(completion.usage.session.pool, Option.some(antigravityPlan.id));
        assert(captured !== undefined);
        assert.strictEqual(captured.model, ModelId.make("gemini-4-neon"));
        assert.strictEqual(captured.effort, effort ?? undefined);
        assert.strictEqual(captured.modelProvider, "default");
        assert.deepStrictEqual(captured.environment, LOGIN_DEFAULTS);
      }),
  );

  it.effect(
    "resumes a saved conversation with session/resume and recovers on remote process loss",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let opens = 0;
          const firstQueue = yield* Queue.make<
            AntigravityNotification,
            SessionOperationError | Cause.Done
          >();
          const secondQueue = yield* Queue.make<
            AntigravityNotification,
            SessionOperationError | Cause.Done
          >();
          const resumedIds: Array<string> = [];
          const fakeServer = Layer.succeed(AntigravityAcpServer, {
            stop: () => Effect.void,
            runPrint: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
            open: () =>
              Effect.sync((): AntigravityConnection => {
                opens += 1;
                const currentOpen = opens;
                const queue = currentOpen === 1 ? firstQueue : secondQueue;
                return {
                  close: Queue.end(queue).pipe(Effect.asVoid),
                  notifications: Stream.fromQueue(queue),
                  mcpServers: [],
                  notify: () => Effect.void,
                  request: (_op, method, params) =>
                    Effect.gen(function* () {
                      if (method === "initialize") return { protocolVersion: 1 };
                      if (method === "session/resume") {
                        const { sessionId: sid } = yield* Schema.decodeUnknownEffect(
                          Schema.Struct({ sessionId: Schema.String }),
                        )(params).pipe(Effect.orDie);
                        resumedIds.push(sid);
                        return { ...sampleSession, sessionId: sid };
                      }
                      if (method === "session/prompt") {
                        if (currentOpen === 1) {
                          const err = SessionOperationError.make({
                            operation: "stream",
                            sessionId: Option.some(AgentSessionId.make("session-agy-1")),
                            message: "lost",
                            cause: ChildProcessLost.make({ exitCode: 137, stderrTail: "killed" }),
                          });
                          yield* Queue.fail(queue, err);
                          return yield* err;
                        }
                        yield* Queue.offer(queue, {
                          method: "session/update",
                          params: {
                            sessionId: "saved-conv-9",
                            update: {
                              sessionUpdate: "agent_message_chunk",
                              content: { type: "text", text: "Recovered answer" },
                            },
                          },
                        });
                        return { stopReason: "end_turn" };
                      }
                      return {};
                    }),
                };
              }),
          });
          const runtime = yield* antigravityRuntime.pipe(
            Effect.provide([fakeServer, noLoginLock, NodeServices.layer]),
          );
          const spec = makeSpec({ remote: true, credential: "api-key" });
          const policy = yield* continuationPolicy(spec, "Run task", RestartState.make({})).pipe(
            Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
          );
          const opened = yield* runtime.open(
            spec,
            StartResume.make({
              reference: HarnessSession.make({
                id: HarnessSessionId.make("saved-conv-9"),
                cwd: "/tmp/workspace",
              }),
            }),
            policy,
          );
          assert.deepStrictEqual(resumedIds, ["saved-conv-9"]);
          yield* opened.recover([]);
          const result = yield* opened.running.result;
          assert.strictEqual(result.message, "Recovered answer");
          assert.strictEqual(opens, 2);
          assert.deepStrictEqual(resumedIds, ["saved-conv-9", "saved-conv-9"]);
        }),
      ),
  );
});
