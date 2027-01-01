import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { ExecShell } from "@usine/agents/child-host";
import { CodexAppServer, codexRuntime } from "@usine/agents/codex";
import { catalog, HarnessCatalog } from "@usine/agents/harness";
import { Harnesses } from "@usine/agents/harness/registry";
import { WorkingDirectory } from "@usine/agents/runtime";
import { runSupervisorTurn, SupervisorSeat, SupervisorTurn } from "@usine/agents/supervisor";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { Tool } from "effect/ai";
import { HttpRouter } from "effect/http";
import { loadOperatorTools, PublishedApi } from "../../src/mcp/tools.ts";
import { operatorOpenApi } from "@usine/api/openapi";
import { gatedTools, memberOperatorToolkit } from "../../src/supervisor/toolkit.ts";
import { authFixture } from "../auth/fixture.ts";

const brain = BrainSpec.make({
  harness: Harness.make("codex"),
  model: ModelId.make("gpt-6-astra"),
  options: { effort: Effort.make("medium") },
});

const container = { runtime: "docker", name: "supervisor" };
const seat = SupervisorSeat.make({
  host: Object.assign(
    ExecShell.make({
      destination: "supervisor",
      container,
      transport: { run: () => Effect.die("The fake app server runs no command") },
    }),
    { container },
  ),
  worker: WorkerName.make("orchestrator"),
  cwd: WorkingDirectory.make("/conversation"),
  environment: { HOME: "/home/supervisor" },
  credential: "host-login",
  restored: false,
});

const ANSWER = "Nothing waits for you.";

const responses = new Map<string, Schema.Json>(
  Object.entries({
    initialize: {},
    "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
    "model/list": { data: [{ id: brain.model, model: brain.model }], nextCursor: null },
    "thread/start": { thread: { id: "thread-1" }, model: brain.model, modelProvider: "openai" },
    "turn/start": { turn: { id: "turn-1" } },
  }),
);

/** An app server that records each request and answers one turn with `ANSWER`. */
const appServer = (requests: Array<{ readonly method: string; readonly params: Schema.Json }>) =>
  Layer.succeed(CodexAppServer)({
    stop: () => Effect.void,
    open: () =>
      Effect.succeed({
        close: Effect.void,
        notify: () => Effect.void,
        request: (_operation, method, params) =>
          Effect.sync(() => {
            requests.push({ method, params });
            return responses.get(method) ?? {};
          }),
        notifications: Stream.make(
          {
            method: "item/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              item: { type: "agentMessage", id: "message-1", text: ANSWER },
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
      }),
  });

const ThreadStart = Schema.Struct({
  dynamicTools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Json })),
    }),
  ),
});

/**
 * The operator toolkit of a turn whose member is an administrator, as `turnToolkit` builds it:
 * the read tools that the member's credential lists, and every tool that needs more than `read`.
 */
const turnTools = Effect.gen(function* () {
  const services = yield* authFixture();
  const signIn = yield* services.authentication.link;
  const link = new URL(signIn);
  const session = yield* services.authentication.consumeLink(
    new URLSearchParams(link.hash.slice(1)).get("link") ?? "",
    Option.none(),
  );
  const routes = yield* Layer.build(HttpRouter.layer);
  const router = Context.get(routes, HttpRouter.HttpRouter);
  const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
  const tools = yield* loadOperatorTools(document);
  const toolkit = yield* memberOperatorToolkit(
    session.secret,
    tools,
    router,
    services.authentication,
    [],
    gatedTools(tools, Option.none()),
  );
  return { tools, toolkit };
});

describe("a supervisor turn on Codex", () => {
  it.effect("registers every operator tool of the turn's toolkit with Codex", () =>
    Effect.gen(function* () {
      const { tools, toolkit } = yield* turnTools;
      const requests: Array<{ readonly method: string; readonly params: Schema.Json }> = [];
      const runtime = yield* codexRuntime.pipe(Effect.provide(appServer(requests)));
      const harnesses = Harnesses.layerFrom(
        HarnessCatalog.make({
          descriptors: catalog.descriptors.filter(({ id }) => id === brain.harness),
        }),
        [runtime],
      );
      const reply = yield* runSupervisorTurn(
        SupervisorTurn.make({
          session: AgentSessionId.make("conversation-1"),
          brain,
          seat,
          saved: Option.none(),
          usage: Option.none(),
          message: "What needs me?",
        }),
        toolkit.toolkit,
      ).pipe(Effect.provide([harnesses, toolkit.handlers]));
      assert.strictEqual(reply.message, ANSWER);

      const started = requests.find(({ method }) => method === "thread/start");
      const { dynamicTools } = yield* Schema.decodeUnknownEffect(ThreadStart)(started?.params);
      const registered = dynamicTools.flatMap(({ tools: listed }) => listed);
      // Every operator tool that the instance publishes reaches the turn, as the toolkit's names.
      assert.sameMembers(
        registered.map(({ name }) => name),
        tools.map(({ name }) => name),
      );
      for (const { name, inputSchema } of registered) {
        const tool = toolkit.toolkit.tools[name];
        assert(tool !== undefined, `${name} is a toolkit tool`);
        assert.deepStrictEqual<unknown>(inputSchema, Tool.getJsonSchema(tool), name);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
