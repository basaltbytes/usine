// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effort } from "@usine/core/agent/brain";
import { AgentFailure } from "@usine/core/attempt/failure";
import { jsonKey } from "@usine/core/json-key";
import { Deferred, Effect, Layer, Option, Queue, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { CodexAppServer, codexAppServerLive } from "../../../src/harness/codex/app-server.ts";
import { codexChildLayer, codexRuntime } from "../../../src/harness/codex/codex.ts";
import { codexCompletion } from "../../../src/harness/codex/completion.ts";
import { taskTurn } from "../../../src/harness/user-turn.ts";
import { ChildBackend, ChildSessionJournal, toAttemptFailure } from "../../../src/runtime.ts";
import { observeWarnings } from "../../logs.ts";
import { isJsonObject } from "../../replay/transcript.ts";
import {
  completionSpec,
  connectionLayer,
  finishedTurn,
  request,
  successfulResponses,
} from "./fixture.ts";
import { fakeProcess, spawnerFor } from "./transport-fixture.ts";

/** The Codex backend, whose children save nothing. */
const codexChild = codexChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop));

const decodeRpcRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.optionalKey(Schema.Int), method: Schema.String }),
  ),
);

// Catches an unset effort that Codex gets as an empty text or as an effort that nobody chose.
it.effect.each(["persistent", "off", null])(
  "sends the effort %s as it is for a session and a completion",
  (effort) => {
    const calls: Array<{ readonly method: string; readonly params: Schema.Json }> = [];
    const model = "gpt-5.6-terra";
    const server = connectionLayer(
      successfulResponses([{ id: model, model }]),
      finishedTurn,
      calls,
    );
    return Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        request(model, effort === null ? null : Effort.make(effort)),
      );
      yield* running.result;
      const appServer = yield* CodexAppServer;
      yield* codexCompletion(appServer)({
        spec: completionSpec(model, effort),
        prompt: taskTurn("Approve?"),
        schema: { type: "object" },
        spent: () => Effect.void,
      });
      const turns = calls.filter(({ method }) => method === "turn/start");
      assert.deepStrictEqual(
        turns.map(({ params }) =>
          isJsonObject(params) && Object.hasOwn(params, "effort") ? params.effort : null,
        ),
        [effort, effort],
      );
    }).pipe(Effect.scoped, Effect.provide(codexChild.pipe(Layer.provideMerge(server))));
  },
);

it.effect("launches a model by its catalog ID or its model name, and no other name", () => {
  const calls: Array<{ readonly method: string; readonly params: Schema.Json }> = [];
  const server = connectionLayer(
    successfulResponses([{ id: "terra-preset", model: "gpt-5.6-terra" }]),
    finishedTurn,
    calls,
  );
  return Effect.gen(function* () {
    const backend = yield* ChildBackend;
    for (const model of ["terra-preset", "gpt-5.6-terra"])
      yield* Effect.scoped(
        Effect.flatMap(backend.launch(request(model)), (running) => running.result),
      );
    const error = yield* backend.launch(request("terra")).pipe(Effect.scoped, Effect.flip);
    assert.strictEqual(error._tag, "UnknownModelError");
    const threads = calls.filter(({ method }) => method === "thread/start");
    assert.deepStrictEqual(
      threads.map(({ params }) => (isJsonObject(params) ? params.model : undefined)),
      ["terra-preset", "gpt-5.6-terra"],
    );
  }).pipe(Effect.provide(codexChild.pipe(Layer.provideMerge(server))));
});

/**
 * An app-server process that answers each request but `turn/start`, which it answers with the
 * JSON-RPC error `turnError`, or by exiting without one.
 */
const refusingAppServer = (turnError: Option.Option<Schema.Json>) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const process = yield* fakeProcess;
      const encoder = new TextEncoder();
      const responses: Readonly<Record<string, Schema.Json>> = successfulResponses([
        { id: "gpt-5.6-terra", model: "gpt-5.6-terra" },
      ]);
      const answer = Effect.fnUntraced(function* (line: string) {
        const { id, method } = yield* decodeRpcRequest(line);
        if (id === undefined) return;
        if (method === "turn/start" && Option.isNone(turnError))
          return yield* Deferred.succeed(process.exit, ChildProcessSpawner.ExitCode(1));
        const reply =
          method === "turn/start" && Option.isSome(turnError)
            ? { id, error: turnError.value }
            : { id, result: responses[method] ?? {} };
        yield* Queue.offer(process.stdout, encoder.encode(`${jsonKey(reply)}\n`));
      });
      yield* Effect.gen(function* () {
        for (let next = 0; ; next++) {
          while (process.stdinLines.length <= next) yield* Effect.yieldNow;
          yield* answer(process.stdinLines[next] ?? "");
        }
      }).pipe(Effect.forkScoped);
      return codexAppServerLive.pipe(Layer.provide(spawnerFor(process)));
    }),
  );

/** Returns how a session and a completion fail when Codex answers `turn/start` with `turnError`. */
const refusedTurns = (turnError: Option.Option<Schema.Json>) =>
  Effect.gen(function* () {
    const session = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(request()),
    ).pipe(
      Effect.flip,
      Effect.scoped,
      Effect.provide(codexChild.pipe(Layer.provide(refusingAppServer(turnError)))),
    );
    const completion = yield* codexRuntime.pipe(
      Effect.flatMap(({ complete }) =>
        complete(
          completionSpec("gpt-5.6-terra"),
          "Approve?",
          Schema.Struct({ ok: Schema.Boolean }),
        ),
      ),
      Effect.flip,
      Effect.scoped,
      Effect.provide(Layer.merge(refusingAppServer(turnError), NodeServices.layer)),
    );
    return { session, completion };
  });

const badRequest = "unexpected status 400 Bad Request: Unsupported effort persistent";

it.effect.each<{ readonly code: number; readonly message: string; readonly data?: Schema.Json }>([
  { code: -32602, message: "Unsupported effort persistent" },
  { code: -32600, message: "Unsupported effort persistent" },
  { code: -32602, message: badRequest },
  { code: -32602, message: "HTTP 422: Unsupported effort persistent" },
  { code: -32602, message: "Unsupported effort persistent", data: { codexErrorInfo: null } },
  { code: -32602, message: badRequest, data: { codexErrorInfo: "badRequest" } },
  { code: -32602, message: "Unsupported effort persistent", data: { codexErrorInfo: "other" } },
  {
    code: -32602,
    message: "Unsupported effort persistent",
    data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } } },
  },
])(
  "fails with Codex's own message when it refuses a turn with $code, $message, and $data",
  (refusal) =>
    Effect.gen(function* () {
      const { message } = refusal;
      const { session, completion } = yield* refusedTurns(Option.some({ ...refusal }));
      assert(session._tag === "HarnessRefusedError");
      assert.deepStrictEqual(toAttemptFailure(session), AgentFailure.make({ message }));
      assert.strictEqual(
        session.cause.message,
        `Codex app-server returned an error: ${message}`,
        "the cause keeps the transport context",
      );
      assert.deepStrictEqual(
        [completion.reason._tag, completion.message],
        ["CompletionRefused", message],
      );
    }),
);

it.effect.each<[string, Option.Option<Schema.Json>]>([
  ["an internal error", Option.some({ code: -32603, message: "Internal error" })],
  [
    "a refused credential",
    Option.some({ code: -32600, message: "unexpected status 401 Unauthorized" }),
  ],
  ["a credential refused without a status", Option.some({ code: -32602, message: "Unauthorized" })],
  [
    "an invalid API key without a status",
    Option.some({ code: -32602, message: "Incorrect API key provided: invalid_api_key" }),
  ],
  [
    "an invalid API key with status 400",
    Option.some({ code: -32602, message: "HTTP 400 Bad Request: invalid_api_key" }),
  ],
  ...["rateLimitExceeded", "usageLimitExceeded", "serverOverloaded"].map(
    (codexErrorInfo): [string, Option.Option<Schema.Json>] => [
      `the error code ${codexErrorInfo}`,
      Option.some({ code: -32602, message: "Please try later", data: { codexErrorInfo } }),
    ],
  ),
  [
    "a lost provider connection",
    Option.some({
      code: -32602,
      message: "Connection failed",
      data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } },
    }),
  ],
  ["a blank message", Option.some({ code: -32602, message: "  \n" })],
  [
    "an unavailable provider",
    Option.some({ code: -32602, message: "unexpected status 503 Service Unavailable" }),
  ],
  [
    "a model at capacity",
    Option.some({
      code: -32600,
      message: "Selected model is at capacity. Try a different model.",
    }),
  ],
  ["an exit", Option.none()],
])("keeps a turn that fails on %s retryable", ([, turnError]) =>
  Effect.gen(function* () {
    const { session, completion } = yield* refusedTurns(turnError);
    assert.strictEqual(toAttemptFailure(session)._tag, "InfraFailure");
    assert.strictEqual(completion.reason._tag, "SessionOperationError");
  }),
);

it.effect("warns about a refused turn without the other data of Codex's error", () => {
  const observed = observeWarnings();
  return Effect.gen(function* () {
    const message = "Unsupported effort persistent";
    yield* refusedTurns(
      Option.some({ code: -32602, message, data: { details: "unrelated-payload" } }),
    ).pipe(observed.record);
    // The completion then logs its own failure.
    assert.deepStrictEqual(
      observed.messages().slice(0, 2),
      ["codex-child-1", "codex-completion-1"].map((sessionId) => [
        "The harness refused the session's request; a retry can't change it",
        { sessionId, operation: "stream", code: -32602, message },
      ]),
    );
    const events = observed.spanEvents();
    assert.include(events, message);
    assert.notInclude(events, "unrelated-payload");
  });
});
