// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels, type HarnessReadiness } from "@usine/core/agent/capability";
import { anthropic, openai } from "@usine/core/agent/provider";
import { jsonKey } from "@usine/core/json-key";
import { WorkerName } from "@usine/core/worker";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Sink,
  Stream,
  Tracer,
} from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
// The echo test searches whole log records and span exits, with the causes of their errors.
import { inspect } from "node:util";
import { RemoteShell } from "../src/child-host/child-host.ts";
import type { CredentialRoute } from "../src/harness/capability.ts";
import { type ClaudeModelInfo, ClaudeSdk, claudeSdkLive } from "../src/harness/claude/sdk.ts";
import {
  CodexAppServer,
  codexAppServerLive,
  type CodexConnection,
} from "../src/harness/codex/app-server.ts";
import { Harnesses, harnessesLayer, ProbeTarget } from "../src/harness/node.ts";
import { AntigravityAcpServer } from "../src/harness/antigravity/antigravity.ts";
import { OpenCodeServer } from "../src/harness/opencode/server.ts";
import { PiSdk } from "../src/harness/pi/sdk.ts";
import { CODEX_CLI_VERSION } from "../src/preflight/preflight.ts";
import { HostLoginLock, SessionOperationError } from "../src/runtime.ts";
import { collectLogs, type LogRecord } from "./logs.ts";

const claude = Harness.make("claude");
const codex = Harness.make("codex");
const encoder = new TextEncoder();

const host = RemoteShell.make({
  ssh: { command: "ssh", args: [] },
  sshEnvironment: {},
  destination: "worker.test",
});
/** The worker's shell with the credential of an attempt's sessions. */
const credentialed = RemoteShell.make({
  ...host,
  stdinEnvironment: { ATTEMPT_CREDENTIAL: Redacted.make("attempt-token") },
});

const Request = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optionalKey(Schema.Int),
    method: Schema.String,
  }),
);
type Request = typeof Request.Type;

/** What a scripted harness prints for a request, and its stderr if it then exits. */
interface ServerAnswer {
  readonly lines: ReadonlyArray<string>;
  readonly stderr?: string;
}

/** The handle of a harness whose output `answer` scripts for each input line, until stdin closes. */
const scriptedHandle = Effect.fn("FakeHarness.scripted")(function* (
  stdin: ChildProcess.CommandOptions["stdin"],
  answer: (line: string) => Effect.Effect<ServerAnswer, Schema.SchemaError>,
) {
  const input = Predicate.hasProperty(stdin, "stream") ? stdin.stream : stdin;
  if (!Stream.isStream(input)) return yield* Effect.die("the harness has no input stream");
  const exited = yield* Deferred.make<{ readonly code: number; readonly stderr: string }>();
  const exit = (code: number, stderr = "") => Deferred.succeed(exited, { code, stderr });
  const stdout = input.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    // The first line has the host's environment.
    Stream.drop(1),
    Stream.mapEffect(answer),
    Stream.mapEffect(({ lines, stderr }) => {
      const printed = lines.map((line) => `${line}\n`).join("");
      return stderr === undefined
        ? Effect.succeed(printed)
        : exit(1, stderr).pipe(Effect.as(printed));
    }),
    Stream.map((text) => encoder.encode(text)),
    Stream.ensuring(exit(0)),
    Stream.interruptWhen(Deferred.await(exited)),
    Stream.orDie,
  );
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(2),
    exitCode: exited.pipe(
      Deferred.await,
      Effect.map(({ code }) => ChildProcessSpawner.ExitCode(code)),
    ),
    isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
    kill: () => Effect.asVoid(exit(143)),
    stdin: Sink.drain,
    stdout,
    stderr: exited.pipe(
      Deferred.await,
      Stream.fromEffect,
      Stream.map(({ stderr }) => encoder.encode(stderr)),
    ),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});

/** The handle of an app server that `answer` scripts, until its stdin closes. */
const appServerHandle = (
  stdin: ChildProcess.CommandOptions["stdin"],
  answer: (request: Request) => ServerAnswer,
) =>
  scriptedHandle(stdin, (line) =>
    Schema.decodeEffect(Request)(line).pipe(
      Effect.map((request) => (request.id === undefined ? { lines: [] } : answer(request))),
    ),
  );

/** A worker with every harness installed, whose Claude Code has a login. */
const installed = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(
  ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      assert(command._tag === "StandardCommand");
      const line = String(command.args.at(-1));
      const stdout = line.includes("'auth'")
        ? '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
        : line.includes("'claude'")
          ? "2.1.354 (Claude Code)"
          : line.includes("'codex'")
            ? `codex-cli ${CODEX_CLI_VERSION}`
            : "v24.11.0";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(encoder.encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  ),
);

const ListParams = Schema.Struct({ cursor: Schema.OptionFromNullOr(Schema.String) });

const unusedPi = Layer.succeed(PiSdk)({
  start: () => Promise.reject(new Error("unexpected Pi session")),
  complete: () => Promise.reject(new Error("unexpected Pi completion")),
});

interface Answers {
  readonly claude?: () => Promise<ReadonlyArray<ClaudeModelInfo>>;
  readonly codex?: (
    cursor: Option.Option<string>,
  ) => Effect.Effect<Schema.Json, SessionOperationError>;
}

const brainOf = (harness: Harness) =>
  BrainSpec.make({
    harness,
    model: ModelId.make("gpt-unlisted"),
    options: { effort: Effort.make("low") },
  });

const targetOf = (credential: CredentialRoute) =>
  ProbeTarget.make({
    host,
    environment: {},
    placement: "ssh",
    credential,
    worker: WorkerName.make("list-worker"),
    machine: Option.none(),
    modelHost: Effect.succeedSome(credentialed),
    modelPolicy: "report",
  });

/** Returns why the preflights that logged `records` read no list. */
const unreadReasons = (records: ReadonlyArray<LogRecord>) =>
  records.flatMap(({ message }) =>
    Array.isArray(message) && message[0] === "Preflight read no model list from the harness"
      ? [message[1].reason]
      : [],
  );

/** Runs the preflight of `harness`, whose model list answers as `answers`. */
const preflight = (harness: Harness, answers: Answers, credential: CredentialRoute = "api-key") => {
  const opened: Array<unknown> = [];
  let closed = 0;
  const logs = collectLogs(["Info"]);
  const services = Layer.mergeAll(
    installed,
    Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect }),
    Layer.mock(AntigravityAcpServer)({}),
    Layer.mock(OpenCodeServer)({}),
    unusedPi,
    Layer.succeed(ClaudeSdk)({
      open: (_input, options) => {
        opened.push(options.tools);
        return {
          close: () => {
            closed += 1;
          },
          interrupt: () => Promise.resolve(),
          usesApiKey: () => Promise.resolve(true),
          supportedModels: answers.claude ?? (() => Promise.reject(new Error("unexpected list"))),
          [Symbol.asyncIterator]: () =>
            Stream.toAsyncIterable(Stream.empty)[Symbol.asyncIterator](),
        };
      },
    }),
    Layer.succeed(CodexAppServer)({
      stop: () => Effect.void,
      open: ({ host: target }) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(target);
            return {
              close: Effect.void,
              notifications: Stream.empty,
              notify: () => Effect.void,
              request: (_operation, method, params) =>
                method === "initialize"
                  ? Effect.succeed({})
                  : method === "model/list" && answers.codex !== undefined
                    ? Schema.decodeUnknownEffect(ListParams)(params).pipe(
                        Effect.orDie,
                        Effect.flatMap(
                          ({ cursor }) => answers.codex?.(cursor) ?? Effect.die(params),
                        ),
                      )
                    : Effect.die(new Error(`unexpected request ${method}`)),
            } satisfies CodexConnection;
          }),
          () =>
            Effect.sync(() => {
              closed += 1;
            }),
        ),
    }),
  );
  const run = Effect.gen(function* () {
    const harnesses = yield* Harnesses;
    const runtime = yield* harnesses.runtime(harness);
    return yield* runtime.preflight(brainOf(harness), targetOf(credential));
  }).pipe(Effect.provide(Layer.merge(harnessesLayer.pipe(Layer.provide(services)), logs.layer)));
  return { run, opened, closed: () => closed, reasons: () => unreadReasons(logs.records) };
};

/** Runs the preflight of Codex over an app-server process that `answer` scripts. */
const scriptedCodex = (answer: (request: Request) => ServerAnswer) => {
  const spans: Array<Tracer.Span> = [];
  const logs = collectLogs(["Trace", "Debug", "Info", "Warn", "Error", "Fatal"]);
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (worker) =>
      ChildProcessSpawner.make((command) =>
        command._tag === "StandardCommand" && String(command.args.at(-1)).includes("'app-server'")
          ? appServerHandle(command.options.stdin, answer)
          : worker.spawn(command),
      ),
    ),
  ).pipe(Layer.provide(installed));
  const run = Effect.gen(function* () {
    const native = yield* Effect.tracer;
    const recording = Tracer.make({
      span: (options) => {
        const span = native.span(options);
        spans.push(span);
        return span;
      },
    });
    return yield* Effect.gen(function* () {
      const harnesses = yield* Harnesses;
      const runtime = yield* harnesses.runtime(codex);
      return yield* runtime.preflight(brainOf(codex), targetOf("api-key"));
    }).pipe(
      Effect.provide(
        harnessesLayer.pipe(
          Layer.provide(codexAppServerLive),
          Layer.provide(
            Layer.mergeAll(
              spawner,
              Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect }),
              Layer.mock(AntigravityAcpServer)({}),
              Layer.mock(OpenCodeServer)({}),
              unusedPi,
              Layer.succeed(ClaudeSdk)({ open: () => assert.fail("unexpected Claude session") }),
            ),
          ),
          Layer.merge(logs.layer),
        ),
      ),
      Effect.withTracer(recording),
    );
  });
  return {
    run,
    reasons: () => unreadReasons(logs.records),
    /** Everything that the preflight logged and every span with its exit. */
    observed: () =>
      inspect(
        [
          logs.records,
          spans.map(({ name, status, attributes, ...span }) => ({
            name,
            status,
            attributes,
            events: "events" in span ? span.events : [],
          })),
        ],
        { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity },
      ),
    spans,
  };
};

/** Runs the preflight of Claude Code through the real SDK, which gets the process `started`. */
const claudeProcess = (
  started: (
    command: ChildProcess.StandardCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle>,
) => {
  const logs = collectLogs(["Info"]);
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (worker) =>
      ChildProcessSpawner.make((command) =>
        command._tag === "StandardCommand" && String(command.args.at(-1)).includes("'stream-json'")
          ? started(command)
          : worker.spawn(command),
      ),
    ),
  ).pipe(Layer.provide(installed));
  const run = Effect.gen(function* () {
    const harnesses = yield* Harnesses;
    const runtime = yield* harnesses.runtime(claude);
    return yield* runtime.preflight(brainOf(claude), targetOf("api-key"));
  }).pipe(
    Effect.provide(
      harnessesLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            spawner,
            claudeSdkLive,
            Layer.succeed(HostLoginLock)({ withLock: () => (effect) => effect }),
            Layer.mock(AntigravityAcpServer)({}),
            Layer.mock(OpenCodeServer)({}),
            Layer.mock(CodexAppServer)({}),
            unusedPi,
          ),
        ),
        Layer.merge(logs.layer),
      ),
    ),
  );
  return { run, reasons: () => unreadReasons(logs.records) };
};

const ControlRequest = Schema.fromJsonString(Schema.Struct({ request_id: Schema.String }));

const listed = (readiness: HarnessReadiness) => {
  assert(readiness._tag === "HarnessReady", "the preflight passes");
  return readiness.models;
};

const modelNames = (names: ReadonlyArray<string>) => names.map((name) => ModelId.make(name));

const codexModel = (id: string, hidden = false) => ({
  id,
  model: id,
  hidden,
  displayName: id,
  description: id,
  isDefault: false,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [],
});

const lost = SessionOperationError.make({
  operation: "launch",
  sessionId: Option.none(),
  message: "The app server is gone",
  cause: undefined,
});

describe("the models that a preflight reads", () => {
  for (const credential of ["host-login", "api-key", "gateway-subscription"] as const)
    it.effect(
      `has Claude Code's aliases and what they resolve to, on the ${credential} route`,
      () =>
        Effect.gen(function* () {
          const probe = preflight(
            claude,
            {
              claude: () =>
                Promise.resolve([
                  { value: "opus", resolvedModel: "claude-opus-5-6" },
                  { value: " " },
                  { value: "sonnet" },
                ]),
            },
            credential,
          );
          const readiness = yield* probe.run;
          assert.deepStrictEqual(
            listed(readiness),
            Option.some(
              HarnessModels.make({
                harness: claude,
                provider: anthropic.id,
                models: modelNames(["opus", "claude-opus-5-6", "sonnet"]),
              }),
            ),
          );
          assert.deepStrictEqual(probe.opened, [[]], "the session has no tools");
          assert.strictEqual(probe.closed(), 1);
        }),
    );

  it.effect("has every page of Codex's catalog, read with the attempts' credential", () =>
    Effect.gen(function* () {
      const probe = preflight(codex, {
        codex: (cursor) =>
          Effect.succeed(
            Option.isNone(cursor)
              ? { data: [{ ...codexModel("gpt-5.6-sol"), model: "gpt-5.6" }], nextCursor: "2" }
              : { data: [codexModel("gpt-hidden", true)], nextCursor: null },
          ),
      });
      const readiness = yield* probe.run;
      assert.deepStrictEqual(
        listed(readiness),
        Option.some(
          HarnessModels.make({
            harness: codex,
            provider: openai.id,
            models: modelNames(["gpt-5.6-sol", "gpt-5.6", "gpt-hidden"]),
          }),
        ),
      );
      assert.deepStrictEqual(probe.opened, [credentialed]);
      assert.strictEqual(probe.closed(), 1);
    }),
  );

  it.effect("are none, with the reason logged, when the harness lists none or fails", () =>
    Effect.gen(function* () {
      const failing: ReadonlyArray<readonly [Harness, Answers, string]> = [
        [claude, { claude: () => Promise.resolve([]) }, "claude listed no models"],
        [
          claude,
          { claude: () => Promise.reject(new Error("exited")) },
          "Claude model discovery failed",
        ],
        [codex, { codex: () => Effect.fail(lost) }, lost.message],
      ];
      for (const [harness, answers, reason] of failing) {
        const probe = preflight(harness, answers);
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none());
        assert.deepStrictEqual(probe.reasons(), [reason]);
      }
    }),
  );

  it.effect("wait for a slow Claude Code until the deadline", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<ReadonlyArray<ClaudeModelInfo>>();
      const context = yield* Effect.context<never>();
      const probe = preflight(claude, {
        claude: () => answer.pipe(Deferred.await, Effect.runPromiseWith(context)),
      });
      const running = yield* Effect.forkChild(probe.run);
      yield* TestClock.adjust("29 seconds");
      assert.strictEqual(probe.closed(), 0, "the read is still open");
      yield* Deferred.succeed(answer, [{ value: "opus" }]);
      const readiness = yield* Fiber.join(running);
      assert.deepStrictEqual(
        listed(readiness),
        Option.some(
          HarnessModels.make({
            harness: claude,
            provider: anthropic.id,
            models: modelNames(["opus"]),
          }),
        ),
      );
    }),
  );

  it.live("are none when Claude Code prints more than the limit, which stops it", () =>
    Effect.gen(function* () {
      const chunk = new Uint8Array(64 * 1024).fill(120);
      let printed = 0;
      let kills = 0;
      const probe = claudeProcess(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(3),
            exitCode: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () =>
              Effect.sync(() => {
                kills += 1;
              }),
            stdin: Sink.drain,
            // One line that never ends.
            stdout: Stream.fromEffectRepeat(
              Effect.sync(() => {
                printed += chunk.length;
                return chunk;
              }).pipe(Effect.tap(() => Effect.yieldNow)),
            ),
            stderr: Stream.never,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );
      const readiness = yield* probe.run;
      assert.deepStrictEqual(listed(readiness), Option.none());
      assert.deepStrictEqual(probe.reasons(), [
        `Child process printed more than ${4 * 1024 ** 2} bytes`,
      ]);
      assert.isAtMost(printed, 5 * 1024 ** 2, "nothing reads the rest");
      assert.isAbove(kills, 0);
    }),
  );

  it.live("are none when Claude Code answers with something other than a model list", () =>
    Effect.gen(function* () {
      const answers: ReadonlyArray<Schema.Json> = [
        [null],
        {},
        [{ value: "opus" }, { value: 5 }],
        [{ value: "opus", resolvedModel: 5 }],
      ];
      for (const models of answers) {
        const probe = claudeProcess(({ options }) =>
          scriptedHandle(options.stdin, (line) =>
            Schema.decodeEffect(ControlRequest)(line).pipe(
              Effect.map(({ request_id }) => ({
                lines: [
                  jsonKey({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id,
                      response: { commands: [], models, account: {} },
                    },
                  }),
                ],
              })),
            ),
          ),
        );
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none());
        assert.deepStrictEqual(probe.reasons(), ["Claude returned an invalid model list"]);
      }
    }),
  );

  it.effect("are none when Claude Code doesn't answer in time", () =>
    Effect.gen(function* () {
      const probe = preflight(claude, { claude: () => Promise.race([]) });
      const running = yield* Effect.forkChild(probe.run);
      yield* TestClock.adjust("30 seconds");
      const readiness = yield* Fiber.join(running);
      assert.deepStrictEqual(listed(readiness), Option.none());
      assert.deepStrictEqual(probe.reasons(), ["no answer within 30 seconds"]);
      assert.strictEqual(probe.closed(), 1);
    }),
  );

  const KEY = "sk-test-key";
  const json = jsonKey;
  const initialized = ({ id }: Request) => json({ id: id ?? 0, result: {} });
  const refusing =
    (message: string, code = -32000, data?: Schema.Json) =>
    (request: Request): ServerAnswer => ({
      lines: [
        request.method === "initialize"
          ? initialized(request)
          : json({
              id: request.id ?? 0,
              error: { code, message, ...(data !== undefined && { data }) },
            }),
      ],
    });
  /** Answers `model/list` with the lines of `list`, and every other request with success. */
  const listing =
    (list: (request: Request) => ServerAnswer) =>
    (request: Request): ServerAnswer =>
      request.method === "model/list" ? list(request) : { lines: [initialized(request)] };

  it.live("never repeat a credential that the app server echoes in a log or a span", () =>
    Effect.gen(function* () {
      const echoes: ReadonlyArray<readonly [(request: Request) => ServerAnswer, string]> = [
        [
          refusing(`No catalog for ${KEY}`),
          "Codex app-server refused the request with error -32000",
        ],
        [
          ({ id }) => ({
            lines: [json({ id: id ?? 0, error: { code: -32001, message: `Bad key ${KEY}` } })],
          }),
          "Codex app-server refused the request with error -32001",
        ],
        [
          listing(({ id }) => ({
            lines: [
              `panic: ${KEY}`,
              json({ [KEY]: KEY }),
              json({ id: KEY, result: {} }),
              json({ id: 7, method: KEY }),
              json({ id: id ?? 0, result: { data: KEY } }),
            ],
          })),
          "Codex returned an invalid model list",
        ],
        [
          listing(() => ({ lines: [], stderr: `fatal: ${KEY}` })),
          "Child process exited with code 1",
        ],
      ];
      for (const [answer, reason] of echoes) {
        const probe = scriptedCodex(answer);
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none());
        assert.deepStrictEqual(probe.reasons(), [reason]);
        assert(
          probe.spans.some(
            ({ name, status }) =>
              name === "CodexRuntime.readModels" &&
              status._tag === "Ended" &&
              status.exit._tag === "Failure",
          ),
          "the span of the read has its error",
        );
        assert.notInclude(probe.observed(), KEY);
      }
    }),
  );

  it.live("fail the login check when the app server reports a refused credential", () =>
    Effect.gen(function* () {
      for (const answer of [
        refusing(`unexpected status 401 Unauthorized: Incorrect API key provided: ${KEY}`),
        refusing(`Refused ${KEY}`, 401),
        refusing(`HTTP 401: ${KEY}`),
        refusing("HTTP error 401: invalid credentials"),
        refusing(`HTTP status client error (401 Unauthorized) for ${KEY}`),
        refusing(`401 unauthorized: ${KEY}`),
        refusing(`HTTP 401: ${KEY}`, -32000, { codexErrorInfo: {} }),
        refusing(`HTTP 401: ${KEY}`, -32000, {
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } },
        }),
        refusing(`Unauthorized API key ${KEY}`),
        refusing(`${KEY} failed with invalid_api_key`),
        refusing(KEY, -32000, { codexErrorInfo: "unauthorized" }),
        refusing(KEY, -32000, {
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
        }),
        refusing(KEY, -32000, {
          codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } },
        }),
        refusing(KEY, -32000, {
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } },
        }),
      ]) {
        const probe = scriptedCodex(answer);
        const readiness = yield* probe.run;
        assert(readiness._tag === "HarnessUnavailableError");
        assert.strictEqual(readiness.capability, "login");
        assert.notInclude(readiness.message, KEY);
        assert.notInclude(probe.observed(), KEY);
      }
    }),
  );

  it.live("are none when the app server reports another failure, even with a 401 in its text", () =>
    Effect.gen(function* () {
      for (const [message, data] of [
        ["HTTP 503 after 401 ms"],
        ["The request timed out after 401 ms"],
        ["line 401 Column 3: invalid data"],
        ["unexpected status 500 Internal Server Error: request 401"],
        ["500 Internal Server Error: the proxy got 401 Unauthorized"],
        ["HTTP 503 Service Unavailable: proxy unavailable (previous error: invalid_api_key)"],
        [
          "HTTP 503 Service Unavailable: proxy unavailable (previous error: invalid_api_key)",
          { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } },
        ],
        [
          "exceeded retry limit, last status: 401 Unauthorized",
          { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } },
        ],
      ] satisfies ReadonlyArray<readonly [string, Schema.Json?]>) {
        const probe = scriptedCodex(refusing(message, -32000, data));
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none(), message);
        assert.deepStrictEqual(probe.reasons(), [
          "Codex app-server refused the request with error -32000",
        ]);
      }
    }),
  );

  it.live("are none for a catalog without an end or beyond the size limits", () =>
    Effect.gen(function* () {
      const page = (nextCursor: string, size = 0) =>
        listing(({ id }) => ({
          lines: [
            json({
              id: id ?? 0,
              result: {
                data: [{ ...codexModel("gpt-5.6-sol"), description: "x".repeat(size) }],
                nextCursor,
              },
            }),
          ],
        }));
      let pages = 0;
      const catalogs: ReadonlyArray<readonly [(request: Request) => ServerAnswer, string]> = [
        [page("same"), "Codex's model catalog repeats a page, so its end is unknown"],
        [page("next", 5 * 1024 ** 2), "Codex app-server frame exceeds 4 MiB"],
        [
          (request) => page(String((pages += 1)), 3 * 1024 ** 2)(request),
          "Codex's model catalog exceeds 8 MiB",
        ],
      ];
      for (const [answer, reason] of catalogs) {
        const probe = scriptedCodex(answer);
        const readiness = yield* probe.run;
        assert.deepStrictEqual(listed(readiness), Option.none());
        assert.deepStrictEqual(probe.reasons(), [reason]);
      }
    }),
  );
});
