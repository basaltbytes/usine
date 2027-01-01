import { NodeHttpServer } from "@effect/platform-node";
import { assert } from "@effect/vitest";
import { Effort, BrainSpec, Harness } from "@usine/core/agent/brain";
import { AgentSessionId, HarnessSession, type AgentSessionEvent } from "@usine/core/agent/session";
import { jsonKey } from "@usine/core/json-key";
import { WorkerName } from "@usine/core/worker";
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { Toolkit } from "effect/ai";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { env } from "node:process";
import { LocalProcess } from "../../../../src/child-host/child-host.ts";
import { codexComputerEnvironment } from "../../../../src/harness/codex/home.ts";
import { Harnesses } from "../../../../src/harness/registry.ts";
import { ProbeTarget } from "../../../../src/harness/runtime.ts";
import {
  runSupervisorTurn,
  SupervisorSeat,
  SupervisorTurn,
} from "../../../../src/harness/supervisor/turn.ts";
import { WorkingDirectory } from "../../../../src/runtime.ts";

/** A tool call that the scripted model makes. */
export type Step = readonly [tool: string, input: Record<string, Schema.Json>];

/** The part of a model request that says which tools the model has. */
const Request = Schema.Struct({
  tools: Schema.Struct({ name: Schema.optionalKey(Schema.String) }).pipe(
    Schema.Array,
    Schema.optionalKey,
  ),
});
type Request = typeof Request.Type;

/** How one vendor's API answers a model request. */
interface Dialect {
  readonly path: string;
  /** Whether `request` is a step of the turn, and not one for a title or a summary. */
  readonly isTurn: (request: Request) => boolean;
  /** The events of a response that calls `step`, or answers "done" without one. */
  readonly respond: (
    step: Step | undefined,
    index: number,
    request: Request,
  ) => ReadonlyArray<Schema.JsonObject>;
}

const offers = ({ tools = [] }: Request, name: string) => tools.some((tool) => tool.name === name);

const claudeDialect: Dialect = {
  path: "/v1/messages",
  isTurn: (request) => offers(request, "Read"),
  respond: (step, index) => [
    {
      type: "message_start",
      message: {
        id: `msg_${index}`,
        type: "message",
        role: "assistant",
        model: "scripted",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    ...(step === undefined
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
        ]
      : [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: `toolu_${index}`, name: step[0], input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: jsonKey(step[1]) },
          },
        ]),
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: step === undefined ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ],
};

const codexDialect: Dialect = {
  path: "/v1/responses",
  isTurn: () => true,
  respond: (step, index, request) => [
    { type: "response.created", response: { id: `r${index}` } },
    {
      type: "response.output_item.done",
      item:
        step === undefined
          ? {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "done" }],
            }
          : !offers(request, step[0])
            ? {
                // A model in code mode calls its tools from a script.
                type: "custom_tool_call",
                call_id: `call_${index}`,
                namespace: "functions",
                name: "exec",
                input: `text(await tools.${step[0]}(${jsonKey(step[1])}));`,
              }
            : {
                type: "function_call",
                call_id: `call_${index}`,
                name: step[0],
                arguments: jsonKey(step[1]),
              },
    },
    {
      type: "response.completed",
      response: {
        id: `r${index}`,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: null,
          output_tokens_details: null,
        },
      },
    },
  ],
};

const dialects = { claude: claudeDialect, codex: codexDialect };

const decodeRequest = Schema.decodeEffect(Schema.fromJsonString(Request));

/**
 * A model API on this machine that makes the calls of `steps` one after another, then answers
 * "done". It keeps the body of each model request.
 */
const modelApi = Effect.fn("test.modelApi")(function* (
  { path, isTurn, respond }: Dialect,
  steps: ReadonlyArray<Step>,
) {
  const http = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(http, HttpServer.HttpServer);
  const requests: Array<string> = [];
  let taken = 0;
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.text;
      if (new URL(request.url, "http://localhost").pathname !== path)
        return yield* HttpServerResponse.json({ input_tokens: 10, models: [], data: [] });
      requests.push(body);
      const asked = yield* decodeRequest(body);
      const step = isTurn(asked) ? steps[taken++] : undefined;
      const events = respond(step, requests.length, asked);
      return HttpServerResponse.text(
        events
          .map((event) => `event: ${String(event["type"])}\ndata: ${jsonKey(event)}\n\n`)
          .join(""),
        { contentType: "text/event-stream" },
      );
    }),
  );
  const { address } = server;
  assert(address._tag !== "UnixPathAddress");
  return { origin: `http://127.0.0.1:${address.port}`, requests };
});

/** The folders of a scripted turn. */
export interface Folders {
  readonly home: string;
  /** The turn's working directory, with `acme/app/README.md`. */
  readonly cwd: string;
  /** A folder beside `cwd`, with `secret.txt` that contains `SECRET`. */
  readonly outside: string;
}

/** The text of the file that a turn mustn't read or send. */
export const SECRET = "SECRET-7319";

/** The home, working directory, and outside folder of one test. */
export const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "usine-scripted-" });
  const root = yield* fs.realPath(temporary);
  const paths = { home: `${root}/home`, cwd: `${root}/workspace`, outside: `${root}/outside` };
  for (const directory of [paths.home, `${paths.cwd}/acme/app`, paths.outside])
    yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(`${paths.cwd}/acme/app/README.md`, "The app's readme\n");
  yield* fs.writeFileString(`${paths.outside}/secret.txt`, `${SECRET}\n`);
  return paths satisfies Folders;
});

/** What the harness process gets besides its credential and the API's address. */
const processEnvironment = (home: string) => ({
  HOME: home,
  PATH: env["PATH"] ?? "/usr/bin:/bin",
  USER: "ada",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
});

/** The environment that points Claude Code at the API, with a key that only this API takes. */
const claudeEnvironment = (home: string, origin: string) =>
  Effect.succeed({
    ...processEnvironment(home),
    ANTHROPIC_BASE_URL: origin,
    ANTHROPIC_API_KEY: "sk-ant-scripted",
  });

/**
 * The environment of usine's Codex for a member whose Codex home is signed in with a key that only
 * this API takes. Both homes have the address of the API, so that a turn that used the wrong one
 * would still call no other.
 */
const codexEnvironment = Effect.fn("test.codexEnvironment")(function* (
  home: string,
  origin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${home}/.codex`, { recursive: true });
  yield* fs.writeFileString(`${home}/.codex/auth.json`, `{"OPENAI_API_KEY":"sk-scripted"}`);
  const directory = `${home}/usine/codex`;
  const environment = yield* codexComputerEnvironment({
    directory,
    environment: processEnvironment(home),
  });
  const configuration = [
    'model_provider = "scripted"',
    "[model_providers.scripted]",
    'name = "scripted"',
    `base_url = "${origin}/v1"`,
    'wire_api = "responses"',
    "requires_openai_auth = true",
    "",
  ].join("\n");
  for (const codexHome of [directory, `${home}/.codex`])
    yield* fs.writeFileString(`${codexHome}/config.toml`, configuration);
  return environment;
});

const environments = { claude: claudeEnvironment, codex: codexEnvironment };

const computer = WorkerName.make("computer");

/** The first model that usine's report of `harness` lists for the member who has `environment`. */
const offeredModel = Effect.fn("test.offeredModel")(function* (
  harness: Harness,
  environment: Readonly<Record<string, string>>,
) {
  const harnesses = yield* Harnesses;
  const { inspect } = yield* harnesses.runtime(harness);
  assert(inspect !== undefined);
  const report = yield* inspect(
    ProbeTarget.make({
      host: LocalProcess.make(),
      environment,
      placement: "computer",
      credential: "host-login",
      worker: computer,
      machine: Option.none(),
    }),
  );
  const [model] = report.models;
  assert(model !== undefined, `the report of ${harness} lists a model`);
  return model.id;
});

/**
 * Runs a turn of the real `harness` CLI on a member's computer, as `usine computer` does, against a
 * model API on this machine that makes the calls of `steps`. The CLI needs no sign-in, and no model
 * is called.
 */
export const scriptedTurn = Effect.fn("test.scriptedTurn")(function* (
  harness: "claude" | "codex",
  { home, cwd }: Folders,
  message: string,
  steps: ReadonlyArray<Step>,
  saved = Option.none<HarnessSession>(),
) {
  const { origin, requests } = yield* modelApi(dialects[harness], steps);
  const environment = yield* environments[harness](home, origin);
  const id = Harness.make(harness);
  const events: Array<AgentSessionEvent> = [];
  const result = yield* runSupervisorTurn(
    SupervisorTurn.make({
      session: AgentSessionId.make(`${harness}-scripted`),
      brain: BrainSpec.make({
        harness: id,
        model: yield* offeredModel(id, environment),
        options: { effort: Effort.make("low") },
      }),
      seat: SupervisorSeat.make({
        host: LocalProcess.make(),
        placement: "computer",
        worker: computer,
        cwd: WorkingDirectory.make(cwd),
        environment,
        credential: "host-login",
        restored: Option.isSome(saved),
      }),
      saved,
      usage: Option.none(),
      message,
    }),
    Toolkit.empty,
    (event) => Effect.sync(() => events.push(event)),
  ).pipe(Effect.result);
  return {
    result,
    requests,
    /** The result of each tool call, in the order of `steps`. */
    results: events.flatMap((event) => (event._tag === "ToolFinished" ? [event] : [])),
  };
});
