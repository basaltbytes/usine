// @module-tag timing
import type { ClaudeUserMessage } from "../../src/harness/claude/sdk.ts";
import { CONTINUATION_MESSAGE } from "../../src/harness/continuation.ts";
import { jsonKey } from "@usine/core/json-key";
// SDK streams and hooks require native Promises, including the test implementations.
// @effect-diagnostics newPromise:off
// SDK hooks, transactions, and async iterators require Promise callbacks.
// @effect-diagnostics asyncFunction:off
import { assert, describe, it } from "@effect/vitest";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { attachmentStarts, sendAttachments } from "../contract/attachments.ts";
import { claudeChild, claudeChildWith, loginLock, workerCommands } from "./claude/fixture.ts";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import {
  type AgentSessionEvent,
  AgentSessionId,
  BackgroundWork,
  ChildSession,
  HarnessSession,
  HarnessSessionId,
  PoolRateLimitsUpdated,
  RateLimitsSnapshot,
  TokenCount,
  UsdAmount,
  sessionPool,
} from "@usine/core/agent/session";
import { AgentName } from "@usine/core/agent";
import {
  Array as Arr,
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { createInterface } from "node:readline";
import { jsonLine, scriptedOwner, scriptedTarget } from "../child-host/scripted-owner.ts";
import { collectLogs } from "../logs.ts";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";
import {
  Interrupt,
  OperatorMessage,
  OperatorMessageId,
  Release,
  Steer,
} from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { type ChildHost, LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import { ChildProcessLost } from "../../src/child-host/process.ts";
import {
  AgentResultError,
  AgentCapacityError,
  ChildBackend,
  ChildRequest,
  ChildSessionJournal,
  ChildSessionLifecycle,
  HostLoginLock,
  type OnDelivery,
  SessionOperationError,
  UnknownModelError,
  WorkingDirectory,
} from "../../src/runtime.ts";
import {
  claudeRuntime,
  ClaudeSdk,
  type ClaudeQuery,
  type ClaudeQueryOptions,
} from "../../src/harness/claude/claude.ts";
import { BACKGROUND_TURN_GRACE } from "../../src/harness/conversation/background.ts";

// The fake SDK decodes each stdout line inside its async iterator.
// @effect-diagnostics-next-line schemaSync:off
const decodeStdoutLine = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** The event that shows Claude's first API request succeeded with a working login. */
const rateLimitEvent = { type: "rate_limit_event", rate_limit_info: { status: "allowed" } };

const noDelivery: OnDelivery = () => Effect.void;

const request = (
  model = "claude-sonnet-4-6",
  options?: { readonly harness?: Harness; readonly effort?: Effort },
  host: ChildHost = LocalProcess.make(),
) =>
  ChildRequest.make({
    worker: WorkerName.make("worker-1"),
    machine: Option.none(),
    environment: { HOME: "/home/worker", PATH: "/usr/bin:/bin" },
    host,
    session: ChildSession.make({
      id: AgentSessionId.make("parent:attempt-1:child:1"),
      parentId: AgentSessionId.make("parent:attempt-1"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness: Harness.make("claude"),
        model: ModelId.make(model),
        effort: "high",
        ...options,
      }),
    }),
    cwd: WorkingDirectory.make("/workspace/repo"),
    prompt: "Implement the focused task.",
  });

const scripted = (
  messages: ReadonlyArray<Schema.Json>,
  models: ReadonlyArray<{ readonly value: string; readonly resolvedModel?: string }> = [
    { value: "sonnet", resolvedModel: "claude-sonnet-4-6" },
  ],
  sessionId = "claude-session-1",
): ClaudeQuery => ({
  close: () => undefined,
  interrupt: () => Promise.resolve(),
  usesApiKey: () => Promise.resolve(false),
  supportedModels: () => Promise.resolve(models),
  async *[Symbol.asyncIterator]() {
    yield { type: "system", subtype: "init", session_id: sessionId };
    for (const message of messages) yield message;
  },
});

const LOGIN_ERROR =
  "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again";

/** Claude Code's output when another process has its login refresh lock: an error and a result, with no tokens used. */
const loginContended: ReadonlyArray<Schema.Json> = [
  {
    type: "assistant",
    error: "authentication_failed",
    message: {
      id: "login-error",
      usage: { input_tokens: 0, output_tokens: 0 },
      content: [{ type: "text", text: LOGIN_ERROR }],
    },
  },
  { type: "result", subtype: "success", is_error: true, result: LOGIN_ERROR, modelUsage: {} },
];

/**
 * Returns a fake Claude SDK whose first `contended` launches lose the login refresh lock and whose
 * later launches finish the task. A launch that lost the lock keeps its output open until it is
 * closed, as in Claude Code's streaming-input sessions.
 */
const loginRace = (contended: number) => {
  const launches: Array<{ closed: boolean; id: string | undefined; resume: string | undefined }> =
    [];
  const sdk = Layer.succeed(ClaudeSdk)({
    open: (_input, options) => {
      if (options.sessionId !== undefined && launches.some(({ id }) => id === options.sessionId))
        throw new Error(`Session ID ${options.sessionId} is already in use.`);
      const launch = { closed: false, id: options.sessionId, resume: options.resume };
      launches.push(launch);
      const lostLock = launches.length <= contended;
      let endOutput = () => {};
      const outputEnded = new Promise<void>((resolve) => {
        endOutput = resolve;
      });
      const query = scripted(
        lostLock
          ? loginContended
          : [
              {
                type: "assistant",
                message: { content: [{ type: "text", text: "Child completed the edit." }] },
              },
              { type: "result", subtype: "success", result: "Child completed the edit." },
            ],
        undefined,
        `claude-session-${launches.length}`,
      );
      return {
        ...query,
        close: () => {
          launch.closed = true;
          endOutput();
        },
        // An async generator, like the live SDK's, cannot return while it waits for a message.
        async *[Symbol.asyncIterator]() {
          yield* query;
          if (lostLock) await outputEnded;
        },
      };
    },
  });
  return { launches, sdk };
};

/** Returns a logger `layer` and the info lines logged where it is provided. */
/** Collects the messages logged at `levels`. */
const logLines = (levels: ReadonlyArray<string>) => {
  const lines: Array<string> = [];
  // The level of each entry in `lines`, at the same index.
  const lineLevels: Array<string> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (!levels.includes(logLevel)) return;
    lines.push(jsonKey(message));
    lineLevels.push(logLevel);
  });
  return { lines, lineLevels, layer: Logger.layer([logger]) };
};

const infoLines = () => logLines(["Info"]);

/**
 * A Claude SDK whose output stays open, after the login check, until the test offers more.
 * `query.closed` is whether the session closed the query.
 */
const openOutput = (messages: ReadonlyArray<Schema.Json>) =>
  Effect.gen(function* () {
    const output = yield* Queue.make<Schema.Json, Cause.Done>();
    yield* Queue.offerAll(output, [rateLimitEvent, ...messages]);
    const query = { closed: false };
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () => ({
        ...scripted([]),
        close: () => {
          query.closed = true;
          Queue.endUnsafe(output);
        },
        [Symbol.asyncIterator]: () =>
          Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
      }),
    });
    return { output, query, sdk };
  });

/** Advances the test clock in 5-second steps until `fiber` ends. */
const joinAdvancingClock = Effect.fn(function* <A, E>(fiber: Fiber.Fiber<A, E>) {
  while (fiber.pollUnsafe() === undefined) yield* TestClock.adjust("5 seconds");
  return yield* Fiber.join(fiber);
});

/** A remote host whose SSH client exits with `code` at once: `SSH_FAILURE` for a broken connection. */
const exitingHost = (code: number) =>
  RemoteShell.make({
    ssh: { command: process.execPath, args: ["-e", `process.exit(${code})`] },
    sshEnvironment: {},
    destination: "worker.exe.xyz",
  });

describe("Claude child backend", () => {
  it.effect("refuses a saved remote child with a changed checkout", () => {
    const original = request();
    const worker = workerCommands(0);
    let opened = false;
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () => {
        opened = true;
        return scripted([]);
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const error = yield* (yield* ChildBackend)
          .launch(
            ChildRequest.make({
              ...original,
              host: exitingHost(0),
              environment: original.environment,
              resume: Option.some(
                HarnessSession.make({
                  id: HarnessSessionId.make("saved-claude"),
                  cwd: "/workspace/old-checkout",
                  home: Option.none(),
                }),
              ),
            }),
          )
          .pipe(Effect.flip);
        assert(error._tag === "ContinuationMismatchError");
        assert.strictEqual(error.field, "cwd");
        assert.include(error.message, "saved /workspace/old-checkout");
        assert.deepStrictEqual(worker.commands, []);
        assert.isFalse(opened, "refusal cannot start another Claude process");
      }),
    ).pipe(Effect.provide(claudeChildWith(worker.layer).pipe(Layer.provide(sdk))));
  });

  it.effect("reports a failed native reopen as interrupted", () => {
    const saved = HarnessSession.make({
      id: HarnessSessionId.make("saved-claude"),
      cwd: request().cwd,
    });
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (_input, options) => {
        assert.strictEqual(options.resume, saved.id);
        assert.isUndefined(options.sessionId);
        return {
          ...scripted([]),
          supportedModels: async () => {
            throw new Error("Saved conversation unavailable");
          },
        };
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const error = yield* (yield* ChildBackend)
          .launch(ChildRequest.make({ ...request(), resume: Option.some(saved) }))
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "SessionInterruptedError");
      }),
    ).pipe(Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
  });

  it.effect("continues the saved conversation supplied by a restarted durable call", () => {
    const saved = HarnessSession.make({
      id: HarnessSessionId.make("saved-claude"),
      cwd: request().cwd,
      home: Option.some("/worker/attempt/claude"),
    });
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (_input, options) => {
        assert.strictEqual(options.resume, saved.id);
        assert.strictEqual(options.env?.CLAUDE_CONFIG_DIR, "/worker/attempt/claude");
        return scripted(
          [
            {
              type: "result",
              subtype: "success",
              result: "Continued.",
              modelUsage: {
                model: {
                  inputTokens: 400,
                  outputTokens: 100,
                  cacheCreationInputTokens: 0,
                  costUSD: 0.125,
                },
              },
            },
          ],
          undefined,
          saved.id,
        );
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...request(),
            resume: Option.some(saved),
            environment: {
              ...request().environment,
              ...Option.match(saved.home, {
                onNone: () => ({}),
                onSome: (home) => ({ CLAUDE_CONFIG_DIR: home }),
              }),
            },
            usage: Option.some({
              totalTokens: TokenCount.make(1000),
              costUsd: Option.some(UsdAmount.make(0.25)),
            }),
          }),
        );
        const events = yield* running.events.pipe(Stream.runCollect, Effect.forkChild);
        assert.strictEqual((yield* running.result).message, "Continued.");
        const transcript = yield* Fiber.join(events);
        const started = transcript.find((event) => event._tag === "SessionStarted");
        assert(started !== undefined);
        assert.deepStrictEqual(started.harnessSession, Option.some(saved));
        const usage = transcript.filter((event) => event._tag === "SessionTokensUpdated").at(-1);
        assert(usage !== undefined);
        assert.strictEqual(usage.totalTokens, 1500);
        assert.deepStrictEqual(usage.costUsd, Option.some(0.375));
      }),
    ).pipe(Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
  });

  for (const supervision of ["paused", "held-idle", "held-idle-steer"] as const) {
    it.effect(`restores a ${supervision} Claude child without starting a turn`, () =>
      Effect.gen(function* () {
        const output = yield* Queue.make<Schema.Json, Cause.Done>();
        const received = yield* Queue.make<ClaudeUserMessage["message"]["content"]>();
        const context = yield* Effect.context<never>();
        const saved = HarnessSession.make({
          id: HarnessSessionId.make("paused-claude"),
          cwd: request().cwd,
        });
        const sdk = Layer.succeed(ClaudeSdk)({
          open: (input) => {
            Effect.runForkWith(context)(
              Stream.fromAsyncIterable(input, (cause) =>
                SessionOperationError.make({
                  operation: "stream",
                  sessionId: Option.none(),
                  message: "Claude test input failed",
                  cause,
                }),
              ).pipe(
                Stream.runForEach((message) => Queue.offer(received, message.message.content)),
              ),
            );
            return {
              close: () => {
                Effect.runForkWith(context)(Queue.end(output));
              },
              interrupt: () => Promise.resolve(),
              usesApiKey: () => Promise.resolve(false),
              supportedModels: () => Promise.resolve([{ value: "claude-sonnet-4-6" }]),
              [Symbol.asyncIterator]: () =>
                Stream.toAsyncIterableWith(Stream.fromQueue(output), context)[
                  Symbol.asyncIterator
                ](),
            };
          },
        });
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({
              ...request(),
              resume: Option.some(saved),
              environment: {
                ...request().environment,
                ...Option.match(saved.home, {
                  onNone: () => ({}),
                  onSome: (home) => ({ CLAUDE_CONFIG_DIR: home }),
                }),
              },
              held: supervision !== "paused",
              paused: supervision === "paused",
              idle: supervision === "paused" ? Option.none() : Option.some("Saved final report."),
            }),
          );
          const seen: string[] = [];
          yield* running.events.pipe(
            Stream.take(2),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                seen.push(event._tag);
              }),
            ),
          );
          assert.deepStrictEqual(seen, ["SessionStarted", "SessionIdle"]);
          const beforeRelease = yield* Queue.clear(received);
          assert.deepStrictEqual(beforeRelease, []);
          if (supervision === "held-idle") {
            yield* running.intervene(Release.make(), noDelivery);
            assert.strictEqual((yield* running.result).message, "Saved final report.");
            const afterRelease = yield* Queue.clear(received);
            assert.deepStrictEqual(afterRelease, []);
            return;
          }
          if (supervision === "paused") {
            const state = yield* running.intervene(Release.make(), noDelivery);
            assert.isTrue(state.paused);
            const afterRelease = yield* Queue.clear(received);
            assert.deepStrictEqual(afterRelease, []);
          }
          yield* running.intervene(
            OperatorMessage.make({ message: "Continue with the correction." }),
            noDelivery,
          );
          const guidance = yield* Queue.take(received);
          assert.strictEqual(guidance, "Continue with the correction.");
          const additional = yield* Queue.clear(received);
          assert.deepStrictEqual(additional, []);
          yield* Queue.offer(output, { type: "system", subtype: "init", session_id: saved.id });
          yield* Queue.offer(output, { type: "result", subtype: "success", result: "Corrected." });
          yield* running.intervene(Release.make(), noDelivery);
          assert.strictEqual((yield* running.result).message, "Corrected.");
          const remaining = yield* running.events.pipe(Stream.runCollect);
          assert(!remaining.some((event) => event._tag === "SessionStarted"));
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      }).pipe(Effect.scoped),
    );
  }

  it.effect("reports Claude plan windows with a gateway subscription", () => {
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () =>
        scripted([
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed_warning",
              rateLimitType: "five_hour",
              utilization: 0.82,
              resetsAt: 1_793_836_800,
            },
          },
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              rateLimitType: "seven_day",
              utilization: 0.4,
              resetsAt: 1_794_355_200,
            },
          },
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              rateLimitType: "five_hour",
              utilization: 0,
            },
          },
          ...["seven_day_opus", "seven_day_sonnet", "seven_day_overage_included"].map(
            (rateLimitType) => ({
              type: "rate_limit_event",
              rate_limit_info: {
                status: "rejected",
                rateLimitType,
                utilization: 1.25,
                resetsAt: 1_794_355_200,
              },
            }),
          ),
          { type: "result", subtype: "success", result: "Done" },
        ]),
    });
    return Effect.gen(function* () {
      const original = request();
      const childRequest = ChildRequest.make({
        ...original,
        session: ChildSession.make({
          ...original.session,
          gatewayCredential: Option.some("subscription"),
        }),
      });
      const session = yield* (yield* ChildBackend).launch(childRequest);
      const [events, result] = yield* Effect.all([
        Stream.runCollect(session.events),
        session.result,
      ]);
      assert.strictEqual(result.message, "Done");
      const reports = events.filter(Schema.is(PoolRateLimitsUpdated));
      for (const report of reports) {
        assert.strictEqual(report.pool, "claudePlan");
        assert.deepStrictEqual(report.session, session.session);
        assert.deepStrictEqual(report.session.pool, Option.some("claudePlan"));
        assert.isTrue(Option.isNone(report.login));
      }
      const primary = {
        usedPercent: 82,
        windowDurationMinutes: 300,
        resetsAt: "2026-11-05T00:00:00.000Z",
      };
      const resetPrimary = { usedPercent: 0, windowDurationMinutes: 300, resetsAt: null };
      const secondary = {
        usedPercent: 40,
        windowDurationMinutes: 10_080,
        resetsAt: "2026-11-11T00:00:00.000Z",
      };
      const snapshots = yield* Effect.forEach(reports, ({ rateLimits }) =>
        Schema.encodeEffect(RateLimitsSnapshot)(rateLimits),
      );
      assert.deepStrictEqual(
        snapshots,
        [
          { primary, secondary: null },
          { primary: null, secondary },
          { primary: resetPrimary, secondary: null },
          ...Array.from({ length: 3 }, () => ({
            primary: null,
            secondary: { ...secondary, usedPercent: 125 },
          })),
        ].map((windows) => ({ limitId: null, limitName: null, ...windows })),
      );
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
  });

  it.effect("attributes local API-key usage to the API keys pool", () => {
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () => ({
        ...scripted([
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed_warning",
              rateLimitType: "five_hour",
              utilization: 0.9,
              resetsAt: 1_793_836_800,
            },
          },
          {
            type: "result",
            modelUsage: {
              "claude-sonnet-4-6": {
                inputTokens: 5,
                outputTokens: 10,
                cacheCreationInputTokens: 0,
                costUSD: 0.01,
              },
            },
            subtype: "success",
            result: "Done",
          },
        ]),
        usesApiKey: () => Promise.resolve(true),
      }),
    });
    return Effect.gen(function* () {
      const session = yield* (yield* ChildBackend).launch(request());
      const [events, result] = yield* Effect.all([
        Stream.runCollect(session.events),
        session.result,
      ]);
      assert.strictEqual(result.message, "Done");
      assert.deepStrictEqual(session.session.pool, Option.some("apiKeys"));
      assert(events.some((event) => event._tag === "SessionTokensUpdated"));
      for (const event of events) assert.strictEqual(sessionPool(event.session), "apiKeys");
      assert.lengthOf(events.filter(Schema.is(PoolRateLimitsUpdated)), 0);
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
  });

  it.effect(
    "persists its assigned session before input and acknowledges identical guidance by UUID",
    () =>
      Effect.gen(function* () {
        const inputs = yield* Queue.make<ClaudeUserMessage>();
        const output = yield* Queue.make<Schema.Json, Cause.Done>();
        const receipts = yield* Queue.make<string>();
        let saved = Option.none<HarnessSession>();
        const sdk = Layer.succeed(ClaudeSdk)({
          open: (input, options) => {
            assert(Option.isSome(saved), "the native reference is committed before SDK startup");
            assert.strictEqual(options.sessionId, saved.value.id);
            assert.match(options.sessionId ?? "", /^[0-9a-f-]{36}$/u);
            void (async () => {
              let first = true;
              for await (const message of input) {
                Queue.offerUnsafe(inputs, message);
                if (first) {
                  first = false;
                  Queue.offerUnsafe(output, rateLimitEvent);
                }
              }
            })();
            return {
              ...scripted([]),
              close: () => {
                Queue.endUnsafe(output);
              },
              [Symbol.asyncIterator]: () =>
                Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
            };
          },
        });
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(request());
          yield* Queue.take(inputs);
          const first = OperatorMessage.make({ message: "Review the diff" });
          const second = OperatorMessage.make({ message: "Review the diff" });
          assert.notStrictEqual(first.id, second.id);
          for (const action of [first, second]) {
            const state = yield* running.intervene(action, (delivery) =>
              Option.isSome(delivery)
                ? Queue.offer(receipts, action.id).pipe(Effect.asVoid)
                : Effect.void,
            );
            assert.isTrue(state.queued);
            const sent = yield* Queue.take(inputs);
            assert.strictEqual(sent.uuid, action.id);
          }
          yield* Queue.offer(output, { type: "assistant", user_message_uuids: [second.id] });
          const secondReceipt = yield* Queue.take(receipts);
          assert.strictEqual(
            secondReceipt,
            second.id,
            "receipt order follows IDs, not queue position",
          );
          yield* Queue.offer(output, {
            type: "assistant",
            user_message_uuids: [second.id, first.id],
          });
          const firstReceipt = yield* Queue.take(receipts);
          assert.strictEqual(firstReceipt, first.id);
          yield* Queue.offer(output, { type: "result", subtype: "success", result: "Done" });
          yield* running.intervene(Release.make(), noDelivery);
          assert.strictEqual((yield* running.result).message, "Done");
          const duplicate = yield* Queue.clear(receipts);
          assert.deepStrictEqual(duplicate, []);
        }).pipe(
          Effect.provideService(ChildSessionJournal, {
            started: (reference) =>
              Effect.sync(() => {
                saved = Option.some(reference);
              }),
            prompted: Effect.void,
            continued: () => Effect.void,
            received: () => Effect.void,
            delivered: () => Effect.void,
          }),
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("gives each new child its own conversation ID and saves it before the launch", () =>
    Effect.gen(function* () {
      const opened: Array<string | undefined> = [];
      const started: Array<HarnessSession> = [];
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (_input, options) => {
          opened.push(options.sessionId);
          return scripted([{ type: "result", subtype: "success", result: "Done" }]);
        },
      });
      const journal = Layer.succeed(ChildSessionJournal)({
        ...ChildSessionJournal.noop,
        started: (reference) =>
          Effect.sync(() => {
            started.push(reference);
          }),
      });
      const launch = Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(request());
        return (yield* running.result).message;
      });
      const messages = yield* Effect.all([launch, launch]).pipe(
        Effect.provide(
          claudeChildWith(workerCommands(0).layer, journal).pipe(Layer.provideMerge(sdk)),
        ),
        Effect.scoped,
      );
      assert.deepStrictEqual(messages, ["Done", "Done"]);
      assert.lengthOf(opened, 2);
      assert.notStrictEqual(opened[0], opened[1]);
      assert.deepStrictEqual(
        opened,
        started.map(({ id }) => id),
      );
    }),
  );

  it.live("checkpoints a message only after the session has handled it", () =>
    Effect.gen(function* () {
      const stdout = (messages: ReadonlyArray<Schema.Json>) =>
        Effect.forEach(messages, jsonLine).pipe(
          Effect.map((lines) => Buffer.concat(lines).toString("base64")),
        );
      const { spawner, saved, frame } = yield* scriptedOwner(
        [
          { offset: 10, ready: true, sequence: 0, retained: false },
          {
            offset: 20,
            stdout: yield* stdout([
              { type: "system", subtype: "init", session_id: "claude-session-1" },
              rateLimitEvent,
            ]),
          },
        ],
        () => Effect.void,
      );
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (_input, options) => {
          assert(options.spawnClaudeCodeProcess !== undefined);
          const child = options.spawnClaudeCodeProcess({
            command: "claude",
            args: [],
            env: {},
            signal: new AbortController().signal,
          });
          const lines = createInterface({ input: child.stdout });
          return {
            ...scripted([]),
            close: () => lines.close(),
            async *[Symbol.asyncIterator]() {
              for await (const line of lines) yield decodeStdoutLine(line);
            },
          };
        },
      });
      const stopping = yield* Ref.make(false);
      const scope = yield* Scope.make();
      const handling = yield* Deferred.make<void>();
      const guidance = OperatorMessage.make({ message: "Review the diff" });
      const worker = RemoteShell.make({
        ssh: { command: "ssh", args: [] },
        sshEnvironment: {},
        destination: "worker",
      });
      const running = yield* ChildBackend.pipe(
        Effect.flatMap((backend) => backend.launch(request(undefined, undefined, worker))),
        Effect.provide(
          claudeChildWith(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(spawner)).pipe(
            Layer.provideMerge(sdk),
          ),
        ),
        Effect.provideService(ChildSessionLifecycle, { isStopping: Ref.get(stopping) }),
        Scope.provide(scope),
      );
      // The session is still handling the receipt while the owner detaches.
      yield* running.intervene(guidance, (delivery) =>
        Option.isSome(delivery)
          ? Deferred.succeed(handling, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void,
      );
      yield* frame({
        offset: 30,
        stdout: yield* stdout([
          { type: "assistant", uuid: "receipt", user_message_uuids: [guidance.id] },
        ]),
      });
      yield* Deferred.await(handling);
      yield* Ref.set(stopping, true);
      yield* Scope.close(scope, Exit.void);
      const cursor = yield* Deferred.await(saved).pipe(Effect.timeout("5 seconds"));
      assert.deepStrictEqual(cursor, { offset: 20, skip: 0 }, "the receipt is replayed");
    }),
  );

  it.effect("acknowledges folded guidance on a typed turn while leaving pending sends queued", () =>
    Effect.gen(function* () {
      const inputs = yield* Queue.make<ClaudeUserMessage>();
      const output = yield* Queue.make<Schema.Json, Cause.Done>();
      const idle = yield* Deferred.make<void>();
      const receipts = yield* Queue.make<string>();
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (input) => {
          void (async () => {
            for await (const message of input) {
              Queue.offerUnsafe(inputs, message);
              Queue.offerUnsafe(output, rateLimitEvent);
            }
          })();
          return {
            ...scripted([]),
            close: () => Queue.endUnsafe(output),
            [Symbol.asyncIterator]: () =>
              Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
          };
        },
      });
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({ ...request(), held: true }),
        );
        yield* Effect.forkScoped(
          running.events.pipe(
            Stream.runForEach((event) =>
              event._tag === "SessionIdle" ? Deferred.succeed(idle, undefined) : Effect.void,
            ),
          ),
        );
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Waiting",
          queued_turn_count: 0,
        });
        yield* Deferred.await(idle);
        const first = OperatorMessage.make({ message: "Start the correction" });
        const folded = OperatorMessage.make({ message: "Review the diff" });
        const pending = OperatorMessage.make({ message: "Review the diff" });
        const send = (action: OperatorMessage) =>
          running.intervene(action, (delivery) =>
            Queue.offer(receipts, Option.isSome(delivery) ? action.id : "unread").pipe(
              Effect.asVoid,
            ),
          );
        yield* send(first);
        assert.strictEqual((yield* Queue.take(inputs)).uuid, first.id);
        yield* Queue.offer(output, { type: "assistant", user_message_uuids: [first.id] });
        const firstReceipt = yield* Queue.take(receipts);
        assert.strictEqual(firstReceipt, first.id);
        for (const action of [folded, pending]) {
          yield* send(action);
          assert.strictEqual((yield* Queue.take(inputs)).uuid, action.id);
        }
        // Typed-prompt turns do not stamp another assistant frame after folding guidance.
        yield* Queue.offer(output, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Corrected" }] },
        });
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Corrected",
          queued_turn_count: 1,
        });
        const foldedReceipt = yield* Queue.take(receipts);
        assert.strictEqual(foldedReceipt, folded.id);
        const extraReceipts = yield* Queue.clear(receipts);
        assert.deepStrictEqual(extraReceipts, []);
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Reviewed",
          queued_turn_count: 0,
        });
        const pendingReceipt = yield* Queue.take(receipts);
        assert.strictEqual(pendingReceipt, pending.id);
        yield* running.intervene(Release.make(), noDelivery);
        assert.strictEqual((yield* running.result).message, "Reviewed");
        const finalReceipts = yield* Queue.clear(receipts);
        assert.deepStrictEqual(finalReceipts, []);
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps guidance unread when the result's receipts leave it out", () =>
    Effect.gen(function* () {
      const inputs = yield* Queue.make<ClaudeUserMessage>();
      const output = yield* Queue.make<Schema.Json, Cause.Done>();
      const idle = yield* Queue.make<void>();
      const receipts = yield* Queue.make<string>();
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (input) => {
          void (async () => {
            for await (const message of input) {
              Queue.offerUnsafe(inputs, message);
              Queue.offerUnsafe(output, rateLimitEvent);
            }
          })();
          return {
            ...scripted([]),
            close: () => Queue.endUnsafe(output),
            [Symbol.asyncIterator]: () =>
              Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
          };
        },
      });
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({ ...request(), held: true }),
        );
        yield* Effect.forkScoped(
          running.events.pipe(
            Stream.runForEach((event) =>
              event._tag === "SessionIdle" ? Queue.offer(idle, undefined) : Effect.void,
            ),
          ),
        );
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Waiting",
          queued_turn_count: 0,
        });
        yield* Queue.take(idle);
        const read = OperatorMessage.make({ message: "Start the correction" });
        const inTransit = Steer.make({ message: "Also check the tests" });
        for (const action of [read, inTransit]) {
          yield* running.intervene(action, (delivery) =>
            Queue.offer(receipts, Option.isSome(delivery) ? action.id : "unread").pipe(
              Effect.asVoid,
            ),
          );
          const sent = yield* Queue.take(inputs);
          assert.strictEqual(sent.uuid, action.id);
        }
        // The steer reached Claude after it wrote this result, which names only the first message.
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Corrected",
          queued_turn_count: 0,
          user_message_uuids: [read.id],
        });
        const readReceipt = yield* Queue.take(receipts);
        assert.strictEqual(readReceipt, read.id);
        yield* Queue.take(idle);
        const early = yield* Queue.clear(receipts);
        assert.deepStrictEqual(early, []);
        yield* running.intervene(Release.make(), noDelivery);
        assert.strictEqual((yield* running.result).message, "Corrected");
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      const unread = yield* Queue.clear(receipts);
      assert.deepStrictEqual(unread, ["unread"]);
    }).pipe(Effect.scoped),
  );

  /** A Claude SDK whose output the test writes, and the user messages that the harness sent. */
  const typedTurnSdk = Effect.gen(function* () {
    const inputs = yield* Queue.make<ClaudeUserMessage>();
    const output = yield* Queue.make<Schema.Json, Cause.Done>();
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (input) => {
        void (async () => {
          for await (const message of input) {
            Queue.offerUnsafe(inputs, message);
            Queue.offerUnsafe(output, rateLimitEvent);
          }
        })();
        return {
          ...scripted([]),
          close: () => Queue.endUnsafe(output),
          [Symbol.asyncIterator]: () =>
            Stream.toAsyncIterable(Stream.fromQueue(output))[Symbol.asyncIterator](),
        };
      },
    });
    return { inputs, output, sdk };
  });

  it.effect(
    "sends images and PDFs as Claude blocks and other paths as text on open and resume",
    () =>
      Effect.gen(function* () {
        const child = request();
        for (const start of attachmentStarts(child, "claude-session-1")) {
          const { inputs, sdk } = yield* typedTurnSdk;
          yield* Effect.gen(function* () {
            yield* sendAttachments(yield* claudeRuntime, child, start);
            const input = yield* Queue.take(inputs);
            assert.deepStrictEqual(
              input.message.content,
              [
                { type: "text", text: "Compare these.\nAttached file log.txt: /work/3.txt" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "AP8=" },
                },
                {
                  type: "document",
                  source: { type: "base64", media_type: "application/pdf", data: "AQ==" },
                },
              ],
              start._tag,
            );
          }).pipe(
            Effect.scoped,
            Effect.provide([sdk, loginLock, NodeServices.layer, NodeCrypto.layer]),
          );
        }
      }),
  );

  // Claude folds a message queued during a typed turn in between tool rounds, and names it only on
  // the turn's result: in `user_message_uuids`, or through `queued_turn_count` on older versions.
  for (const { name, steps, answered, acknowledgements } of [
    {
      name: "counts a steer sent while the model generates a tool call, with no later tool",
      steps: ["steer", "use:bash-1", "result:bash-1"],
      answered: true,
      acknowledgements: ["user_message_uuids", "queued_turn_count"] as const,
    },
    {
      name: "counts a steer sent after an earlier tool round, folded in at the next one",
      steps: ["use:bash-1", "result:bash-1", "steer", "use:bash-2", "result:bash-2"],
      answered: true,
      acknowledgements: ["user_message_uuids"] as const,
    },
    {
      name: "doesn't count a steer folded in before a later tool call",
      steps: ["steer", "use:bash-1", "result:bash-1", "use:bash-2", "result:bash-2"],
      answered: false,
      acknowledgements: ["user_message_uuids"] as const,
    },
    {
      name: "reads several steers of one turn at the latest point that it folded one in",
      steps: ["steer", "use:bash-1", "result:bash-1", "steer", "use:bash-2", "result:bash-2"],
      answered: true,
      acknowledgements: ["user_message_uuids"] as const,
    },
  ])
    for (const acknowledgement of acknowledgements)
      it.effect(`${name}, acknowledged by ${acknowledgement}`, () =>
        Effect.gen(function* () {
          const { inputs, output, sdk } = yield* typedTurnSdk;
          const result = yield* Effect.gen(function* () {
            const running = yield* (yield* ChildBackend).launch(request());
            const events = yield* Queue.unbounded<string>();
            yield* Effect.forkScoped(
              running.events.pipe(Stream.runForEach((event) => Queue.offer(events, event._tag))),
            );
            const until = (tag: string): Effect.Effect<void> =>
              Queue.take(events).pipe(
                Effect.flatMap((taken) => (taken === tag ? Effect.void : until(tag))),
              );
            yield* Queue.take(inputs);
            const steers: Array<Steer> = [];
            for (const step of steps) {
              const [kind, id = ""] = step.split(":");
              if (kind === "steer") {
                const steer = Steer.make({ message: `Check step ${steers.length + 1}` });
                steers.push(steer);
                yield* running.intervene(steer, noDelivery);
                yield* Queue.take(inputs);
              } else if (kind === "use") {
                yield* Queue.offer(output, {
                  type: "assistant",
                  message: {
                    content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
                  },
                });
                yield* until("ToolStarted");
              } else {
                yield* Queue.offer(output, {
                  type: "user",
                  message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
                });
                yield* until("ToolFinished");
              }
            }
            const result = {
              type: "result",
              subtype: "success",
              result: "Done",
              queued_turn_count: 0,
            };
            yield* Queue.offer(
              output,
              acknowledgement === "user_message_uuids"
                ? { ...result, user_message_uuids: steers.map(({ id }) => id) }
                : result,
            );
            return yield* running.result;
          }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
          assert.strictEqual(result.message, "Done");
          assert.strictEqual(result.answeredOperator, answered);
        }).pipe(Effect.scoped),
      );

  // Claude runs a message that arrives after a turn's last tool round as a turn of its own. The
  // first result leaves it queued, and the next turn reads it before any of its tool calls.
  it.effect(
    "counts a steer run as its own turn when that turn calls no tool, acknowledged by queued_turn_count",
    () =>
      Effect.gen(function* () {
        const { inputs, output, sdk } = yield* typedTurnSdk;
        const result = yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(request());
          const events = yield* Queue.unbounded<string>();
          yield* Effect.forkScoped(
            running.events.pipe(Stream.runForEach((event) => Queue.offer(events, event._tag))),
          );
          const until = (tag: string): Effect.Effect<void> =>
            Queue.take(events).pipe(
              Effect.flatMap((taken) => (taken === tag ? Effect.void : until(tag))),
            );
          const toolRound = (id: string) =>
            Effect.gen(function* () {
              yield* Queue.offer(output, {
                type: "assistant",
                message: {
                  content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
                },
              });
              yield* until("ToolStarted");
              yield* Queue.offer(output, {
                type: "user",
                message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
              });
              yield* until("ToolFinished");
            });
          yield* Queue.take(inputs);
          yield* toolRound("bash-1");
          const steer = Steer.make({ message: "Check the logs" });
          yield* running.intervene(steer, noDelivery);
          yield* Queue.take(inputs);
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Started",
            queued_turn_count: 1,
          });
          yield* Queue.offer(output, {
            type: "assistant",
            message: { content: [{ type: "text", text: "Checking the logs" }] },
          });
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Done",
            queued_turn_count: 0,
          });
          return yield* running.result;
        }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
        assert.strictEqual(result.message, "Done");
        assert.isTrue(result.answeredOperator);
      }).pipe(Effect.scoped),
  );

  /** Records `running`'s event tags, and writes tool rounds to `output` once the harness handled them. */
  const turnDriver = (
    running: { readonly events: Stream.Stream<{ readonly _tag: string }, unknown> },
    output: () => Queue.Queue<Schema.Json, Cause.Done>,
  ) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<string>();
      // The tags of the events that `until` took, in order.
      const taken: Array<string> = [];
      yield* Effect.forkScoped(
        running.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event._tag)),
          Effect.ignore,
        ),
      );
      const until = (tag: string): Effect.Effect<void> =>
        Queue.take(events).pipe(
          Effect.tap((next) => Effect.sync(() => taken.push(next))),
          Effect.flatMap((next) => (next === tag ? Effect.void : until(tag))),
        );
      const toolRound = (id: string) =>
        Effect.gen(function* () {
          yield* Queue.offer(output(), {
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }],
            },
          });
          yield* until("ToolStarted");
          yield* Queue.offer(output(), {
            type: "user",
            message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
          });
          yield* until("ToolFinished");
        });
      return { until, toolRound, taken };
    });

  // Claude doesn't fold in a message sent while no turn runs: the message starts the next turn,
  // which reads it before any of its tool calls.
  for (const { tool, acknowledgement } of [
    { tool: true, acknowledgement: "user_message_uuids" },
    { tool: false, acknowledgement: "queued_turn_count" },
  ] as const)
    it.effect(
      `${tool ? "doesn't count" : "counts"} a Steer to an idle held child whose turn ${tool ? "calls a tool" : "calls no tool"}, acknowledged by ${acknowledgement}`,
      () =>
        Effect.gen(function* () {
          const { inputs, output, sdk } = yield* typedTurnSdk;
          const result = yield* Effect.gen(function* () {
            const running = yield* (yield* ChildBackend).launch(request());
            const { until, toolRound } = yield* turnDriver(running, () => output);
            const acknowledged = (ids: ReadonlyArray<string>) =>
              acknowledgement === "user_message_uuids" ? { user_message_uuids: ids } : {};
            yield* Queue.take(inputs);
            yield* toolRound("bash-1");
            const question = OperatorMessage.make({ message: "Why did the build fail?" });
            yield* running.intervene(question, noDelivery);
            yield* Queue.take(inputs);
            yield* Queue.offer(output, {
              type: "result",
              subtype: "success",
              result: "The cache is stale.",
              queued_turn_count: 0,
              ...acknowledged([question.id]),
            });
            yield* until("SessionIdle");
            const next = Steer.make({ message: "Clear the cache" });
            yield* running.intervene(next, noDelivery);
            yield* Queue.take(inputs);
            yield* Queue.offer(output, {
              type: "assistant",
              message: { content: [{ type: "text", text: "Clearing the cache" }] },
              ...acknowledged([next.id]),
            });
            if (tool) yield* toolRound("bash-2");
            yield* Queue.offer(output, {
              type: "result",
              subtype: "success",
              result: "Done",
              queued_turn_count: 0,
              ...acknowledged([next.id]),
            });
            yield* until("SessionIdle");
            yield* running.intervene(Release.make(), noDelivery);
            return yield* running.result;
          }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
          assert.strictEqual(result.message, "Done");
          assert.strictEqual(result.answeredOperator, !tool);
        }).pipe(Effect.scoped),
    );

  it.effect("doesn't count a message to a child restored idle when its turn calls a tool", () =>
    Effect.gen(function* () {
      const { inputs, output, sdk } = yield* typedTurnSdk;
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...request(),
            held: true,
            idle: Option.some("The tests need a database."),
            idleAnsweredOperator: false,
          }),
        );
        const { until, toolRound } = yield* turnDriver(running, () => output);
        const question = OperatorMessage.make({ message: "Start one" });
        const acknowledged = { user_message_uuids: [question.id] };
        yield* running.intervene(question, noDelivery);
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Starting a database" }] },
          ...acknowledged,
        });
        yield* toolRound("bash-1");
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
          ...acknowledged,
        });
        yield* until("SessionIdle");
        yield* running.intervene(Release.make(), noDelivery);
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "Done");
      assert.isFalse(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  // Once the turn that a message to an idle child started is running, Claude folds a later steer
  // into it at its next tool result.
  it.effect("counts a steer folded into the turn that a message to an idle child started", () =>
    Effect.gen(function* () {
      const { inputs, output, sdk } = yield* typedTurnSdk;
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({ ...request(), held: true }),
        );
        const { until, toolRound } = yield* turnDriver(running, () => output);
        const acknowledged = (ids: ReadonlyArray<string>) => ({ user_message_uuids: ids });
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Waiting",
          queued_turn_count: 0,
        });
        yield* until("SessionIdle");
        const question = OperatorMessage.make({ message: "Check the build" });
        yield* running.intervene(question, noDelivery);
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Checking the build" }] },
          ...acknowledged([question.id]),
        });
        yield* until("TextOutput");
        // The model is generating its tool call, so Claude reads the steer at its result.
        const steer = Steer.make({ message: "Use the cached build" });
        yield* running.intervene(steer, noDelivery);
        yield* Queue.take(inputs);
        yield* toolRound("bash-1");
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
          ...acknowledged([question.id, steer.id]),
        });
        yield* until("SessionIdle");
        yield* running.intervene(Release.make(), noDelivery);
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "Done");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  // Two messages to an idle child can start one turn whose opening frame names only the first.
  // Claude folds the second in at the turn's next tool result, after the tool call that it opened.
  it.effect("counts a message that the opening frame of its turn leaves to be folded in", () =>
    Effect.gen(function* () {
      const { inputs, output, sdk } = yield* typedTurnSdk;
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({ ...request(), held: true }),
        );
        const { until } = yield* turnDriver(running, () => output);
        yield* Queue.take(inputs);
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Waiting",
          queued_turn_count: 0,
        });
        yield* until("SessionIdle");
        const first = OperatorMessage.make({ message: "Check the build" });
        const second = OperatorMessage.make({ message: "Then check the tests" });
        for (const message of [first, second]) {
          yield* running.intervene(message, noDelivery);
          yield* Queue.take(inputs);
        }
        yield* Queue.offer(output, {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "ls" } }],
          },
          user_message_uuids: [first.id],
        });
        yield* until("ToolStarted");
        yield* Queue.offer(output, {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "ok" }] },
        });
        yield* until("ToolFinished");
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
          user_message_uuids: [first.id, second.id],
        });
        yield* until("SessionIdle");
        yield* running.intervene(Release.make(), noDelivery);
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "Done");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  // A steer sent after a result that left an earlier steer queued joins that steer's turn.
  it.effect(
    "counts a steer sent after a result queued a turn, when that turn calls no tool, acknowledged by queued_turn_count",
    () =>
      Effect.gen(function* () {
        const { inputs, output, sdk } = yield* typedTurnSdk;
        const logs = infoLines();
        const result = yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(request());
          const { toolRound } = yield* turnDriver(running, () => output);
          yield* Queue.take(inputs);
          yield* toolRound("bash-1");
          const first = Steer.make({ message: "Check the logs" });
          yield* running.intervene(first, noDelivery);
          yield* Queue.take(inputs);
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Started",
            queued_turn_count: 1,
          });
          while (!logs.lines.some((line) => line.includes("Claude child has queued user turns")))
            yield* Effect.yieldNow;
          const second = Steer.make({ message: "And the metrics" });
          yield* running.intervene(second, noDelivery);
          yield* Queue.take(inputs);
          yield* Queue.offer(output, {
            type: "assistant",
            message: { content: [{ type: "text", text: "Checking both" }] },
          });
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Done",
            queued_turn_count: 0,
          });
          return yield* running.result;
        }).pipe(
          Effect.scoped,
          Effect.provide(claudeChild.pipe(Layer.provide(sdk), Layer.provideMerge(logs.layer))),
        );
        assert.strictEqual(result.message, "Done");
        assert.isTrue(result.answeredOperator);
      }).pipe(Effect.scoped),
  );

  for (const resumed of [false, true])
    it.effect(
      resumed
        ? "sends the continuation again to a resumed remote Claude child that lost its new process"
        : "sends the task again to a remote Claude child that lost its process before the task",
      () =>
        Effect.gen(function* () {
          const inputs = yield* Queue.make<ClaudeUserMessage>();
          const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
          const launches: Array<ClaudeQueryOptions> = [];
          const lost = { type: "test_process_lost" };
          const context = yield* Effect.context<never>();
          // The process owner of this SDK never acknowledges an input line.
          const sdk = Layer.succeed(ClaudeSdk)({
            open: (input, options) => {
              launches.push(options);
              const output = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
              outputs.push(output);
              void (async () => {
                for await (const message of input) {
                  Queue.offerUnsafe(inputs, message);
                  Queue.offerUnsafe(output, rateLimitEvent);
                }
              })();
              return {
                ...scripted([]),
                close: () => Queue.endUnsafe(output),
                async *[Symbol.asyncIterator]() {
                  for (;;) {
                    const next = await Queue.take(output).pipe(
                      Effect.option,
                      Effect.runPromiseWith(context),
                    );
                    if (Option.isNone(next)) return;
                    if (next.value === lost)
                      throw ChildProcessLost.make({ exitCode: 255, stderrTail: "" });
                    yield next.value;
                  }
                },
              };
            },
          });
          // A resumed child's saved conversation holds its task, so it gets the continuation.
          const first = resumed ? CONTINUATION_MESSAGE : request().prompt;
          yield* Effect.gen(function* () {
            yield* (yield* ChildBackend).launch(
              ChildRequest.make({
                ...request(undefined, undefined, exitingHost(0)),
                resume: resumed
                  ? Option.some(
                      HarnessSession.make({
                        id: HarnessSessionId.make("saved-claude"),
                        cwd: request().cwd,
                      }),
                    )
                  : Option.none(),
              }),
            );
            assert.strictEqual((yield* Queue.take(inputs)).message.content, first);
            yield* Queue.offer(outputs[0]!, lost);
            const resent = yield* Queue.take(inputs);
            assert.lengthOf(outputs, 2);
            assert.strictEqual(launches[1]?.resume, resumed ? launches[0]?.resume : undefined);
            assert.strictEqual(
              launches[1]?.sessionId,
              resumed ? undefined : launches[0]?.sessionId,
            );
            assert.strictEqual(resent.message.content, first);
          }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
        }).pipe(Effect.scoped),
    );

  it.effect(
    "sends no operator input during or after a resume that fails a remote Claude child",
    () =>
      Effect.gen(function* () {
        const contents: Array<unknown> = [];
        const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
        const lost = { type: "test_process_lost" };
        const context = yield* Effect.context<never>();
        const resuming = yield* Deferred.make<void>();
        const refused = yield* Deferred.make<void>();
        const holding = yield* Ref.make(false);
        const failing = yield* Deferred.make<void>();
        const failed = yield* Deferred.make<void>();
        // The resumed launch fails its model discovery once the test lets it.
        const sdk = Layer.succeed(ClaudeSdk)({
          open: (input) => {
            const output = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
            const resumed = outputs.push(output) > 1;
            void (async () => {
              for await (const message of input) {
                contents.push(message.message.content);
                Queue.offerUnsafe(output, rateLimitEvent);
              }
            })();
            const query = scripted([]);
            return {
              ...query,
              supportedModels: resumed
                ? async () => {
                    await Effect.runPromiseWith(context)(
                      Deferred.succeed(resuming, undefined).pipe(
                        Effect.andThen(Deferred.await(refused)),
                        Effect.andThen(Ref.set(holding, true)),
                      ),
                    );
                    throw new Error("Claude could not resume the session");
                  }
                : query.supportedModels,
              close: () => Queue.endUnsafe(output),
              async *[Symbol.asyncIterator]() {
                for (;;) {
                  const next = await Queue.take(output).pipe(
                    Effect.option,
                    Effect.runPromiseWith(context),
                  );
                  if (Option.isNone(next)) return;
                  if (next.value === lost)
                    throw ChildProcessLost.make({ exitCode: 255, stderrTail: "" });
                  yield next.value;
                }
              },
            };
          },
        });
        // Claude's `fail` reads whether the attempt stops before it ends the session, so the first
        // read after the failed resume holds `fail` open.
        const isStopping = Ref.getAndSet(holding, false).pipe(
          Effect.flatMap((hold) =>
            hold
              ? Deferred.succeed(failing, undefined).pipe(Effect.andThen(Deferred.await(failed)))
              : Effect.void,
          ),
          Effect.as(false),
        );
        const reported: Array<{ readonly id: OperatorMessageId; readonly read: boolean }> = [];
        const onDelivery =
          (id: OperatorMessageId): OnDelivery =>
          (delivered) =>
            Effect.sync(() => {
              reported.push({ id, read: Option.isSome(delivered) });
            });
        const first = OperatorMessage.make({ message: "Wait for my review." });
        const second = OperatorMessage.make({ message: "Then merge." });
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            request(undefined, undefined, exitingHost(0)),
          );
          while (contents.length === 0) yield* Effect.yieldNow;
          yield* Queue.offer(outputs[0]!, lost);
          yield* Deferred.await(resuming);
          assert.isTrue((yield* running.intervene(first, onDelivery(first.id))).queued);
          yield* Deferred.succeed(refused, undefined);
          yield* Deferred.await(failing);
          assert.isTrue((yield* running.intervene(second, onDelivery(second.id))).queued);
          yield* Deferred.succeed(failed, undefined);
          const error = yield* Effect.flip(running.result);
          assert.strictEqual(error._tag, "SessionInterruptedError");
          assert.lengthOf(outputs, 2);
        }).pipe(
          Effect.provideService(ChildSessionLifecycle, { isStopping }),
          Effect.scoped,
          Effect.provide(claudeChild.pipe(Layer.provide(sdk))),
        );
        assert.deepStrictEqual(contents, [request().prompt]);
        assert.deepStrictEqual(reported, [
          { id: first.id, read: false },
          { id: second.id, read: false },
        ]);
      }),
  );

  // After a lost remote process, recovery resends the unread steer after its first input, and the
  // resumed process runs them as a new turn that reads the steer before its tool calls.

  it.effect("counts a steer resent after a resume when the resumed turn calls no tool", () =>
    Effect.gen(function* () {
      const inputs = yield* Queue.make<ClaudeUserMessage>();
      const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
      const resumes: Array<string | undefined> = [];
      const lost = { type: "test_process_lost" };
      const context = yield* Effect.context<never>();
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (input, options) => {
          const output = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
          outputs.push(output);
          resumes.push(options.resume);
          void (async () => {
            for await (const message of input) {
              Queue.offerUnsafe(inputs, message);
              Queue.offerUnsafe(output, rateLimitEvent);
            }
          })();
          return {
            ...scripted([]),
            close: () => Queue.endUnsafe(output),
            async *[Symbol.asyncIterator]() {
              for (;;) {
                const next = await Queue.take(output).pipe(
                  Effect.option,
                  Effect.runPromiseWith(context),
                );
                if (Option.isNone(next)) return;
                if (next.value === lost)
                  throw ChildProcessLost.make({ exitCode: 255, stderrTail: "" });
                yield next.value;
              }
            },
          };
        },
      });
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...request(undefined, undefined, exitingHost(0)),
            resume: Option.some(
              HarnessSession.make({
                id: HarnessSessionId.make("saved-claude"),
                cwd: request().cwd,
              }),
            ),
          }),
        );
        const output = () => outputs.at(-1)!;
        const { toolRound, until, taken } = yield* turnDriver(running, output);
        yield* Queue.take(inputs);
        yield* toolRound("bash-1");
        const steer = Steer.make({ message: "Check the logs" });
        yield* running.intervene(steer, noDelivery);
        yield* Queue.take(inputs);
        yield* Queue.offer(output(), {
          type: "result",
          subtype: "success",
          result: "Started",
          queued_turn_count: 1,
        });
        // The queued turn starts, and the process stops before its result names the steer.
        yield* Queue.offer(output(), {
          type: "assistant",
          message: { content: [{ type: "text", text: "Checking the logs" }] },
        });
        yield* Queue.offer(output(), lost);
        yield* Queue.take(inputs);
        const resent = yield* Queue.take(inputs);
        assert.strictEqual(resent.uuid, steer.id);
        assert.lengthOf(outputs, 2);
        assert.isDefined(resumes[1]);
        yield* Queue.offer(output(), {
          type: "assistant",
          message: { content: [{ type: "text", text: "Checking the logs again" }] },
        });
        yield* Queue.offer(output(), {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
        });
        yield* until("SessionFinished");
        assert.lengthOf(
          taken.filter((tag) => tag === "ProviderAnswered"),
          2,
          "each Claude process reports its provider's first answer",
        );
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "Done");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves a steer unread when it reaches Claude after the result that names the task",
    () =>
      Effect.gen(function* () {
        const { inputs, output, sdk } = yield* typedTurnSdk;
        const receipts = yield* Queue.unbounded<string>();
        const result = yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(request());
          const { toolRound } = yield* turnDriver(running, () => output);
          const task = (yield* Queue.take(inputs)).uuid;
          assert(Schema.is(OperatorMessageId)(task), "the task carries a client UUID");
          yield* toolRound("bash-1");
          // Claude has produced the result when the steer arrives, so it queues no turn for it.
          const steer = Steer.make({ message: "Check the logs" });
          yield* running.intervene(steer, (delivery) =>
            Queue.offer(receipts, Option.isSome(delivery) ? "read" : "unread").pipe(Effect.asVoid),
          );
          yield* Queue.take(inputs);
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Done",
            queued_turn_count: 0,
            user_message_uuids: [task],
          });
          return yield* running.result;
        }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
        assert.strictEqual(result.message, "Done");
        assert.isFalse(result.answeredOperator);
        const delivered = yield* Queue.clear(receipts);
        assert.deepStrictEqual(delivered, ["unread"]);
      }).pipe(Effect.scoped),
  );

  // The first frame of a turn names the messages that the turn started with. A message that it
  // leaves out reached Claude after the turn started, so Claude folds it in at a tool result.
  it.effect(
    "doesn't count a steer that a turn's first frame leaves out when a tool call follows its fold",
    () =>
      Effect.gen(function* () {
        const { inputs, output, sdk } = yield* typedTurnSdk;
        const result = yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...request(), held: true }),
          );
          const { until, toolRound } = yield* turnDriver(running, () => output);
          yield* Queue.take(inputs);
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Waiting",
            queued_turn_count: 0,
          });
          yield* until("SessionIdle");
          const question = OperatorMessage.make({ message: "Check the build" });
          const steer = Steer.make({ message: "Use the cached build" });
          // Both reach the harness before the first frame of the turn that the question starts.
          for (const action of [question, steer]) {
            yield* running.intervene(action, noDelivery);
            yield* Queue.take(inputs);
          }
          yield* Queue.offer(output, {
            type: "assistant",
            message: { content: [{ type: "text", text: "Checking the build" }] },
            user_message_uuids: [question.id],
          });
          yield* toolRound("bash-1");
          yield* toolRound("bash-2");
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Done",
            queued_turn_count: 0,
            user_message_uuids: [question.id, steer.id],
          });
          yield* until("SessionIdle");
          yield* running.intervene(Release.make(), noDelivery);
          return yield* running.result;
        }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
        assert.strictEqual(result.message, "Done");
        assert.isFalse(result.answeredOperator);
      }).pipe(Effect.scoped),
  );

  // A resumed saved session runs no turn until recovery sends one, so Claude reads a resent steer
  // when the turn that it starts with the continuation begins.
  it.effect("counts a steer resent to a resumed saved session when the turn calls no tool", () =>
    Effect.gen(function* () {
      const { inputs, output, sdk } = yield* typedTurnSdk;
      const steer = Steer.make({ message: "Check the logs" });
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...request(),
            resume: Option.some(
              HarnessSession.make({
                id: HarnessSessionId.make("saved-claude"),
                cwd: request().cwd,
              }),
            ),
            unread: [{ id: steer.id, message: steer.message }],
          }),
        );
        yield* turnDriver(running, () => output);
        const continuation = yield* Queue.take(inputs);
        assert.isTrue(Schema.is(OperatorMessageId)(continuation.uuid));
        assert.notStrictEqual(continuation.uuid, steer.id);
        assert.strictEqual((yield* Queue.take(inputs)).uuid, steer.id);
        yield* Queue.offer(output, {
          type: "assistant",
          message: { content: [{ type: "text", text: "Checking the logs" }] },
        });
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
        });
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "Done");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  /**
   * A Claude SDK whose remote process owner reports a retained process, with output that the test
   * writes, and the user messages that the harness sent.
   */
  const retainedSdk = Effect.gen(function* () {
    const inputs = yield* Queue.make<ClaudeUserMessage>();
    const output = yield* Queue.make<Schema.Json, Cause.Done>();
    const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
    const launches: Array<ClaudeQueryOptions> = [];
    const lost = { type: "test_process_lost" };
    const context = yield* Effect.context<never>();
    const init = yield* jsonLine({ type: "system", subtype: "init", session_id: "saved-claude" });
    const { spawner } = yield* scriptedOwner(
      [
        { offset: 10, ready: true, sequence: 0, retained: true },
        { offset: 20, stdout: init.toString("base64") },
      ],
      () => Effect.void,
    );
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (input, options) => {
        launches.push(options);
        const current =
          outputs.length === 0
            ? output
            : Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
        outputs.push(current);
        assert(options.spawnClaudeCodeProcess !== undefined);
        const child = options.spawnClaudeCodeProcess({
          command: "claude",
          args: [],
          env: {},
          signal: new AbortController().signal,
        });
        const lines = createInterface({ input: child.stdout });
        // The owner reports whether it retained the process before it relays any output.
        const reattached = new Promise<void>((resolve) => lines.once("line", () => resolve()));
        void (async () => {
          for await (const message of input) Queue.offerUnsafe(inputs, message);
        })();
        return {
          ...scripted([]),
          supportedModels: async () => {
            await reattached;
            return [{ value: "sonnet", resolvedModel: "claude-sonnet-4-6" }];
          },
          close: () => {
            lines.close();
            Queue.endUnsafe(current);
          },
          async *[Symbol.asyncIterator]() {
            for await (const message of Stream.toAsyncIterable(Stream.fromQueue(current))) {
              if (message === lost) throw ChildProcessLost.make({ exitCode: 255, stderrTail: "" });
              yield message;
            }
          },
        };
      },
    });
    // Other commands on the Worker, such as the owner's stop, succeed.
    const commands = workerCommands(0).layer;
    const owner = ChildProcessSpawner.make((command) =>
      command._tag === "StandardCommand" && Predicate.hasProperty(command.options.stdin, "stream")
        ? spawner.spawn(command)
        : ChildProcessSpawner.ChildProcessSpawner.pipe(
            Effect.flatMap((other) => other.spawn(command)),
            Effect.provide(commands),
          ),
    );
    const layer = claudeChildWith(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(owner),
    ).pipe(Layer.provideMerge(sdk));
    return { inputs, output, outputs, launches, lost, layer };
  });

  /** A request that reattaches the retained process of the saved session `saved-claude`. */
  const reattach = (fields: Partial<Parameters<typeof ChildRequest.make>[0]> = {}) => {
    const original = request(undefined, undefined, scriptedTarget.host);
    return ChildRequest.make({
      ...original,
      resume: Option.some(
        HarnessSession.make({ id: HarnessSessionId.make("saved-claude"), cwd: original.cwd }),
      ),
      ...fields,
    });
  };

  // A reattached process that runs its task is inside a turn, so Claude folds a steer in at the
  // next tool result.
  it.live("counts a steer folded into the turn of a reattached running process", () =>
    Effect.gen(function* () {
      const { inputs, output, layer } = yield* retainedSdk;
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(reattach());
        const { toolRound } = yield* turnDriver(running, () => output);
        const steer = Steer.make({ message: "Check the logs" });
        yield* running.intervene(steer, noDelivery);
        assert.strictEqual((yield* Queue.take(inputs)).uuid, steer.id);
        yield* toolRound("bash-1");
        yield* Queue.offer(output, {
          type: "result",
          subtype: "success",
          result: "Done",
          queued_turn_count: 0,
        });
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(layer));
      assert.strictEqual(result.message, "Done");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  it.live("sends its task to a paused reattached process that never got it", () =>
    Effect.gen(function* () {
      const { inputs, layer } = yield* retainedSdk;
      yield* Effect.gen(function* () {
        yield* (yield* ChildBackend).launch(reattach({ prompted: false, paused: true }));
        assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live(
    "replaces an idle report with the task when the retained Claude process has no prompt receipt",
    () =>
      Effect.gen(function* () {
        const { inputs, output, layer } = yield* retainedSdk;
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            reattach({
              prompted: false,
              held: true,
              idle: Option.some("Saved answer"),
            }),
          );
          assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
          const lifecycle = yield* running.events.pipe(
            Stream.filter((event) => ["SessionIdle", "SessionResumed"].includes(event._tag)),
            Stream.take(2),
            Stream.runCollect,
          );
          assert.deepStrictEqual(
            lifecycle.map((event) => event._tag),
            ["SessionIdle", "SessionResumed"],
          );
          yield* running.intervene(Release.make(), noDelivery);
          yield* Queue.offer(output, {
            type: "result",
            subtype: "success",
            result: "Task finished again",
          });
          assert.strictEqual((yield* running.result).message, "Task finished again");
        }).pipe(Effect.scoped, Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("sends the task again when an unprompted reattached Claude process is lost", () =>
    Effect.gen(function* () {
      const { inputs, output, outputs, launches, lost, layer } = yield* retainedSdk;
      yield* Effect.gen(function* () {
        yield* (yield* ChildBackend).launch(reattach({ prompted: false }));
        assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
        yield* Queue.offer(output, lost);
        assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
        assert.lengthOf(outputs, 2);
        assert.strictEqual(launches[1]?.sessionId, "saved-claude");
        assert.isUndefined(launches[1]?.resume);
      }).pipe(Effect.scoped, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  // A reattached process that never got its task, or that waits idle under a Hold, runs no turn, so
  // the next message starts one and Claude reads it before the turn's tool calls.
  for (const { restored, tool } of [
    { restored: "unprompted", tool: true },
    { restored: "idle", tool: false },
  ] as const)
    it.live(
      `${tool ? "doesn't count" : "counts"} a message that starts the turn of a reattached ${restored} process when the turn ${tool ? "calls a tool" : "calls no tool"}`,
      () =>
        Effect.gen(function* () {
          const { inputs, output, layer } = yield* retainedSdk;
          const message = OperatorMessage.make({ message: "Check the logs" });
          const result = yield* Effect.gen(function* () {
            const running = yield* (yield* ChildBackend).launch(
              restored === "unprompted"
                ? reattach({
                    prompted: false,
                    unread: [{ id: message.id, message: message.message }],
                  })
                : reattach({ held: true, idle: Option.some("Waiting for the logs.") }),
            );
            const { until, toolRound } = yield* turnDriver(running, () => output);
            if (restored === "unprompted") {
              assert.strictEqual(
                (yield* Queue.take(inputs)).message.content,
                request().prompt,
                "recovery sends the task first",
              );
            } else {
              yield* until("SessionIdle");
              yield* running.intervene(message, noDelivery);
            }
            assert.strictEqual((yield* Queue.take(inputs)).uuid, message.id);
            yield* Queue.offer(output, {
              type: "assistant",
              message: { content: [{ type: "text", text: "Checking the logs" }] },
            });
            if (tool) yield* toolRound("bash-1");
            yield* Queue.offer(output, {
              type: "result",
              subtype: "success",
              result: "Done",
              queued_turn_count: 0,
            });
            if (restored === "idle") {
              yield* until("SessionIdle");
              yield* running.intervene(Release.make(), noDelivery);
            }
            return yield* running.result;
          }).pipe(Effect.scoped, Effect.provide(layer));
          assert.strictEqual(result.message, "Done");
          assert.strictEqual(result.answeredOperator, !tool);
        }).pipe(Effect.scoped),
    );

  it.effect("restores whether a held idle report answers the operator", () =>
    Effect.gen(function* () {
      const { sdk } = yield* typedTurnSdk;
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...request(),
            held: true,
            idle: Option.some("The tests need a database."),
            idleAnsweredOperator: true,
          }),
        );
        yield* running.intervene(Release.make(), noDelivery);
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
      assert.strictEqual(result.message, "The tests need a database.");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  it.effect("launches again after Claude loses its login refresh lock and keeps that session", () =>
    Effect.gen(function* () {
      const { launches, sdk } = loginRace(1);
      const logs = infoLines();
      yield* Effect.gen(function* () {
        const launching = yield* Effect.forkChild(
          Effect.gen(function* () {
            return yield* (yield* ChildBackend).launch(request());
          }),
        );
        const session = yield* joinAdvancingClock(launching);
        const [events, result] = yield* Effect.all([
          Stream.runCollect(session.events),
          session.result,
        ]);
        assert.strictEqual(result.message, "Child completed the edit.");
        assert.deepStrictEqual(
          events.map((event) => event._tag),
          ["SessionStarted", "ProviderAnswered", "TextOutput", "SessionFinished"],
          "the failed launch leaves nothing in the transcript",
        );
        const started = events[0];
        assert(started?._tag === "SessionStarted" && Option.isSome(started.harnessSession));
        assert.match(started.harnessSession.value.id, /^[0-9a-f-]{36}$/u);
        const assignedId = started.harnessSession.value.id;
        assert.deepStrictEqual(
          launches.map(({ id, resume }) => ({ id, resume })),
          [
            { id: assignedId, resume: undefined },
            { id: undefined, resume: assignedId },
          ],
        );
        assert.deepStrictEqual(
          launches.map(({ closed }) => closed),
          [true, false],
        );
        const retries = logs.lines.filter((line) => line.includes("launching it again"));
        assert.lengthOf(retries, 1);
        assert.include(retries[0], '"delay":"15s"');
      }).pipe(
        Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
        Effect.scoped,
      );
    }),
  );

  it.effect("returns Claude's login error to the parent once every launch lost the lock", () =>
    Effect.gen(function* () {
      const { launches, sdk } = loginRace(Number.POSITIVE_INFINITY);
      const logs = infoLines();
      yield* Effect.gen(function* () {
        const launching = yield* Effect.forkChild(
          Effect.gen(function* () {
            return yield* (yield* ChildBackend).launch(request());
          }),
        );
        const session = yield* joinAdvancingClock(launching);

        assert.strictEqual((yield* session.result).message, LOGIN_ERROR);
        assert.lengthOf(launches, 4, "one launch and three retries");
        assert.deepStrictEqual(
          logs.lines
            .filter((line) => line.includes("launching it again"))
            .map((line) => /"delay":"([^"]+)"/u.exec(line)?.[1]),
          ["15s", "30s", "1m"],
        );
      }).pipe(
        Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
        Effect.scoped,
      );
    }),
  );

  it.effect("opens no other Claude process once a launch waiting to retry is interrupted", () =>
    Effect.gen(function* () {
      const { launches, sdk } = loginRace(Number.POSITIVE_INFINITY);
      yield* Effect.gen(function* () {
        const launching = yield* Effect.forkChild(
          Effect.gen(function* () {
            return yield* (yield* ChildBackend).launch(request());
          }),
        );
        while (launches[0]?.closed !== true) yield* Effect.yieldNow;
        yield* Fiber.interrupt(launching);
        yield* TestClock.adjust("2 minutes");
        assert.lengthOf(launches, 1, "the canceled child starts no retry");
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
    }),
  );

  it.effect(
    "holds the Worker's Claude login lock until Claude shows its login worked, for a minute at most",
    () =>
      Effect.gen(function* () {
        const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
        const context = yield* Effect.context<never>();
        const sdk = Layer.succeed(ClaudeSdk)({
          open: () => {
            const messages = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
            outputs.push(messages);
            const output = Stream.toAsyncIterableWith(Stream.fromQueue(messages), context);
            return {
              close: () => {
                Effect.runForkWith(context)(Queue.end(messages));
              },
              interrupt: () => Promise.resolve(),
              usesApiKey: () => Promise.resolve(false),
              supportedModels: () => Promise.resolve([{ value: "claude-sonnet-4-6" }]),
              [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
            };
          },
        });
        yield* Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const logins = yield* HostLoginLock;
          const worker = request().worker;
          const preflight = () =>
            logins.withLock(Harness.make("claude"), worker, Option.none())(Effect.void);

          const answering = yield* Effect.forkChild(backend.launch(request()));
          while (outputs.length < 1) yield* Effect.yieldNow;
          const waitingForAnswer = yield* Effect.forkChild(preflight());
          yield* Effect.yieldNow;
          assert.isUndefined(
            waitingForAnswer.pollUnsafe(),
            "a preflight waits while the child has shown nothing",
          );
          yield* Queue.offer(outputs[0]!, rateLimitEvent);
          yield* Fiber.join(waitingForAnswer);
          yield* Fiber.join(answering);

          const silent = yield* Effect.forkChild(backend.launch(request()));
          while (outputs.length < 2) yield* Effect.yieldNow;
          const waitingForSilence = yield* Effect.forkChild(preflight());
          yield* Effect.yieldNow;
          assert.isUndefined(waitingForSilence.pollUnsafe());
          yield* TestClock.adjust("1 minute");
          yield* Fiber.join(waitingForSilence);
          yield* Fiber.join(silent);
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
      }),
  );

  it.effect(
    "rejects malformed background snapshots instead of treating them as no pending work",
    () => {
      const sdk = Layer.succeed(ClaudeSdk)({
        open: () =>
          scripted([
            { type: "system", subtype: "background_tasks_changed", tasks: "invalid" },
            { type: "result", subtype: "success", result: "Waiting for gate" },
          ]),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(request());
          const error = yield* Effect.flip(session.result);
          const matchesError = Schema.is(SessionOperationError)(error);
          assert(matchesError);
          assert.strictEqual(error.operation, "stream");
          assert.match(error.message, /invalid completion update/u);
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
      );
    },
  );

  it.effect("waits for queued user turns while ambient watchers do not prevent completion", () => {
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () =>
        scripted([
          { type: "system", subtype: "session_state_changed", state: "running" },
          {
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [{ task_id: "watcher", ambient: true }],
          },
          { type: "result", subtype: "success", result: "First answer", queued_turn_count: 1 },
          { type: "system", subtype: "session_state_changed", state: "idle" },
          { type: "system", subtype: "session_state_changed", state: "running" },
          { type: "result", subtype: "success", result: "Updated answer", queued_turn_count: 0 },
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ]),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* ChildBackend).launch(request());

        assert.strictEqual((yield* session.result).message, "Updated answer");
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  it.effect(
    "waits through background work and its notification turn without an operator Hold",
    () => {
      const sdk = Layer.succeed(ClaudeSdk)({
        open: () =>
          scripted([
            { type: "system", subtype: "session_state_changed", state: "running" },
            {
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                { task_id: "gate", task_type: "local_bash", description: "Run gate" },
                { task_id: "review", task_type: "local_agent", description: "Review the diff" },
                { task_id: "spec", task_type: "local_workflow" },
              ],
            },
            {
              type: "result",
              subtype: "success",
              result: "Waiting for gate",
              queued_turn_count: 0,
            },
            { type: "system", subtype: "session_state_changed", state: "idle" },
            // A watcher that starts leaves the background work unchanged, so no event is emitted.
            {
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [
                { task_id: "gate", task_type: "local_bash", description: "Run gate" },
                { task_id: "review", task_type: "local_agent", description: "Review the diff" },
                { task_id: "spec", task_type: "local_workflow" },
                { task_id: "watcher", ambient: true },
              ],
            },
            // An empty task snapshot is not a final answer; the notification still needs a turn.
            { type: "system", subtype: "background_tasks_changed", tasks: [] },
            { type: "system", subtype: "task_notification", task_id: "gate", status: "completed" },
            { type: "system", subtype: "session_state_changed", state: "running" },
            { type: "system", subtype: "init", session_id: "claude-session-1" },
            {
              type: "assistant",
              message: { content: [{ type: "text", text: "Gate passed; PR published" }] },
            },
            {
              type: "result",
              subtype: "success",
              result: "Gate passed; PR published",
              queued_turn_count: 0,
            },
            { type: "system", subtype: "session_state_changed", state: "idle" },
          ]),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(request());
          const [events, result] = yield* Effect.all([
            Stream.runCollect(session.events),
            session.result,
          ]);
          assert.strictEqual(result.message, "Gate passed; PR published");
          assert.deepStrictEqual(
            events.flatMap(({ _tag }) =>
              _tag === "AnswerWaiting" || _tag === "AnswerWaitEnded" ? [_tag] : [],
            ),
            ["AnswerWaiting", "AnswerWaitEnded"],
          );
          assert.deepStrictEqual(
            events.flatMap((event) =>
              event._tag === "BackgroundWorkUpdated"
                ? [Option.map(event.work, Arr.fromIterable)]
                : [],
            ),
            [
              Option.some([
                BackgroundWork.make({ id: "gate", kind: "command", description: "Run gate" }),
                BackgroundWork.make({
                  id: "review",
                  kind: "agent",
                  description: "Review the diff",
                }),
                BackgroundWork.make({ id: "spec", kind: "other", description: "" }),
              ]),
              Option.some([]),
            ],
            "the child reports each change to its background work once",
          );
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
      );
    },
  );

  describe("after an answer while background work runs", () => {
    const gate = {
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [{ task_id: "ci-watch", task_type: "local_bash", description: "Watch CI" }],
    };
    const answered = (result: string) => ({
      type: "result",
      subtype: "success",
      result,
      queued_turn_count: 0,
    });
    const waiting = (lines: ReadonlyArray<string>) =>
      lines.some((line) => line.includes("Session is waiting for its background work"));
    /** A request whose child waits at most two minutes for background work after an answer. */
    const limited = (host?: ChildHost) =>
      ChildRequest.make({
        ...request(undefined, undefined, host),
        maxBackgroundWaitMinutes: Option.some(2),
      });

    /** The number of background task snapshots that the child logged. */
    const snapshots = (lines: ReadonlyArray<string>) =>
      lines.filter((line) => line.includes("Session reported its background work")).length;
    /**
     * Frames that Claude Code sends while the child waits, none of which starts a turn or ends the
     * background work: a snapshot with another task, a rate-limit event, and, with session state,
     * another `idle` report. The last snapshot shows that the child read every frame.
     */
    const quietFrames = (sessionState: boolean): ReadonlyArray<Schema.Json> => [
      {
        ...gate,
        tasks: [...gate.tasks, { task_id: "lint", task_type: "local_bash", description: "Lint" }],
      },
      rateLimitEvent,
      ...(sessionState
        ? [{ type: "system", subtype: "session_state_changed", state: "idle" }]
        : []),
      gate,
    ];

    const isTaskSnapshot = (frame: Schema.Json) =>
      Predicate.hasProperty(frame, "subtype") && frame.subtype === "background_tasks_changed";

    const cancelled = (lines: ReadonlyArray<string>, reason: string) =>
      lines.some(
        (line) =>
          line.includes("Session cancelled the wait limit for its background work") &&
          line.includes(`"reason":"${reason}"`),
      );
    /** Whether a turn that started dropped the answer that the session kept for a Release. */
    const dropped = (lines: ReadonlyArray<string>) =>
      lines.some((line) => line.includes("The session started a turn; dropping"));

    it.effect.each([
      {
        protocol: "session-state",
        messages: [
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for the test suite"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
        notification: [
          { type: "system", subtype: "background_tasks_changed", tasks: [] },
          { type: "system", subtype: "session_state_changed", state: "running" },
          answered("Fixed the failing test"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
      },
    ])(
      "waits past two minutes for the follow-up turn without a configured limit ($protocol)",
      ({ messages, notification }) =>
        Effect.gen(function* () {
          const { query, output, sdk } = yield* openOutput(messages);
          const logs = logLines(["Info", "Warn"]);
          yield* Effect.gen(function* () {
            const session = yield* (yield* ChildBackend).launch(request());
            const result = yield* Effect.forkChild(session.result);
            const events = yield* session.events.pipe(Stream.runCollect, Effect.forkChild);
            while (!waiting(logs.lines)) yield* Effect.yieldNow;
            assert.isTrue(
              logs.lines.some((line) => waiting([line]) && line.includes('"limit":"none"')),
              "the waiting log says that the wait has no limit",
            );
            yield* TestClock.adjust("30 minutes");
            assert.isUndefined(result.pollUnsafe(), "the child waits for its background work");
            assert.isFalse(query.closed, "the Claude process keeps running");
            assert.isFalse(logs.lines.some((line) => line.includes("outlasted the wait limit")));
            yield* Queue.offerAll(output, notification);
            assert.strictEqual((yield* Fiber.join(result)).message, "Fixed the failing test");
            assert.isFalse(
              logs.lines.some((line) =>
                line.includes("Session cancelled the wait limit for its background work"),
              ),
              "no limit ran, so none is cancelled",
            );
            assert.deepStrictEqual(
              [...(yield* Fiber.join(events))].flatMap((event) =>
                event._tag === "SessionFinished" ? [event.backgroundWaitLimitPassed] : [],
              ),
              [false],
              "the follow-up turn's answer did not return at a limit",
            );
          }).pipe(
            Effect.provide(
              claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
            ),
            Effect.scoped,
          );
        }),
    );

    it.effect.each([
      {
        protocol: "session-state",
        messages: [
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Review posted"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
        quiet: [],
      },
      {
        protocol: "legacy, with frames that start no turn",
        messages: [gate, answered("Review posted")],
        quiet: quietFrames(false),
      },
    ])("returns the answer once the wait limit passes ($protocol)", ({ messages, quiet }) =>
      Effect.gen(function* () {
        const { output, query, sdk } = yield* openOutput(messages);
        const logs = logLines(["Info", "Warn"]);
        yield* Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(limited());
          const result = yield* Effect.forkChild(session.result);
          const events = yield* session.events.pipe(Stream.runCollect, Effect.forkChild);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          assert.isTrue(
            logs.lines.some((line) => waiting([line]) && line.includes('"limit":"2m"')),
            "the waiting log names the limit",
          );
          yield* TestClock.adjust("1 minute");
          const read = snapshots(logs.lines) + quiet.filter(isTaskSnapshot).length;
          yield* Queue.offerAll(output, quiet);
          while (snapshots(logs.lines) < read) yield* Effect.yieldNow;
          yield* TestClock.adjust("59 seconds");
          assert.isUndefined(result.pollUnsafe(), "the child waits until the limit");
          yield* TestClock.adjust("1 second");
          assert.strictEqual((yield* Fiber.join(result)).message, "Review posted");
          const outlasted = logs.lines.findIndex((line) =>
            line.includes("outlasted the wait limit"),
          );
          assert.strictEqual(logs.lineLevels[outlasted], "Warn", "the limit logs a warning");
          assert.include(logs.lines[outlasted], '"backgroundWorkIds":["ci-watch"]');
          assert.include(logs.lines[outlasted], '"limit":"2m"');
          assert.isFalse(
            cancelled(logs.lines, "turn started"),
            "frames that start no turn leave the limit running",
          );
          const finished = [...(yield* Fiber.join(events))].filter(
            (event) => event._tag === "SessionFinished",
          );
          assert.deepStrictEqual(
            finished.map((event) => event.backgroundWaitLimitPassed),
            [true],
            "the finish reports that the limit returned the answer",
          );
          assert.isFalse(query.closed, "the answer alone does not close the Claude process");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
        assert.isTrue(query.closed, "closing the child closes the Claude process");
      }),
    );

    it.effect.each([
      {
        protocol: "session-state",
        messages: [
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
        notification: [
          { type: "system", subtype: "background_tasks_changed", tasks: [] },
          { type: "system", subtype: "session_state_changed", state: "running" },
        ],
        rest: [
          answered("CI passed"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
        answer: "CI passed",
      },
      {
        protocol: "legacy, result only",
        messages: [gate, answered("Waiting for CI")],
        notification: [
          { type: "system", subtype: "background_tasks_changed", tasks: [] },
          { type: "result", subtype: "success", result: "Folded", queued_turn_count: 1 },
        ],
        rest: [answered("Queued turn done")],
        answer: "Queued turn done",
      },
    ])(
      "does not end a notification turn that starts within the limit ($protocol)",
      ({ messages, notification, rest, answer }) =>
        Effect.gen(function* () {
          const { output, sdk } = yield* openOutput(messages);
          const logs = infoLines();
          yield* Effect.gen(function* () {
            const session = yield* (yield* ChildBackend).launch(limited());
            const result = yield* Effect.forkChild(session.result);
            while (!waiting(logs.lines)) yield* Effect.yieldNow;
            yield* TestClock.adjust("1 minute");
            yield* Queue.offerAll(output, notification);
            while (!cancelled(logs.lines, "turn started")) yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            assert.isUndefined(result.pollUnsafe(), "the running turn keeps the child open");
            yield* Queue.offerAll(output, rest);
            assert.strictEqual((yield* Fiber.join(result)).message, answer);
          }).pipe(
            Effect.provide(
              claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
            ),
            Effect.scoped,
          );
        }),
    );

    const workEnded = (lines: ReadonlyArray<string>) =>
      lines.some((line) =>
        line.includes(
          "Session's background work ended; it returns its answer unless a turn starts",
        ),
      );
    const answeredWithWork = [
      { type: "system", subtype: "session_state_changed", state: "running" },
      gate,
      answered("Waiting for CI"),
      { type: "system", subtype: "session_state_changed", state: "idle" },
    ];

    it.effect("returns the answer when its background work ends and no turn starts in time", () =>
      Effect.gen(function* () {
        const { output, sdk } = yield* openOutput(answeredWithWork);
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(request());
          const result = yield* Effect.forkChild(session.result);
          const events = yield* session.events.pipe(Stream.runCollect, Effect.forkChild);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          // The task ends without a notification turn, and the next idle report has no answer.
          yield* Queue.offerAll(output, [
            { type: "system", subtype: "background_tasks_changed", tasks: [] },
            { type: "system", subtype: "session_state_changed", state: "idle" },
            rateLimitEvent,
          ]);
          while (!workEnded(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.subtract(BACKGROUND_TURN_GRACE, Duration.seconds(1)));
          assert.isUndefined(result.pollUnsafe(), "the child waits through the grace period");
          yield* TestClock.adjust("1 second");
          assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
          assert.deepStrictEqual(
            [...(yield* Fiber.join(events))].flatMap((event) =>
              event._tag === "SessionFinished" ? [event.backgroundWaitLimitPassed] : [],
            ),
            [false],
            "the work ended, so no limit passed",
          );
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    it.effect("waits for a notification turn that starts within the grace period", () =>
      Effect.gen(function* () {
        const { output, sdk } = yield* openOutput(answeredWithWork);
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(request());
          const result = yield* Effect.forkChild(session.result);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* Queue.offer(output, {
            type: "system",
            subtype: "background_tasks_changed",
            tasks: [],
          });
          while (!workEnded(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.subtract(BACKGROUND_TURN_GRACE, Duration.seconds(1)));
          yield* Queue.offerAll(output, [
            { type: "system", subtype: "session_state_changed", state: "running" },
            { type: "assistant", message: { content: [{ type: "text", text: "CI passed" }] } },
          ]);
          while (
            !logs.lines.some((line) =>
              line.includes(
                "Session cancelled the return of its answer after its background work ended",
              ),
            )
          )
            yield* Effect.yieldNow;
          yield* TestClock.adjust("10 hours");
          assert.isUndefined(result.pollUnsafe(), "the notification turn keeps the child open");
          yield* Queue.offerAll(output, [
            answered("CI passed"),
            { type: "system", subtype: "session_state_changed", state: "idle" },
          ]);
          assert.strictEqual((yield* Fiber.join(result)).message, "CI passed");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    it.effect("keeps a held child open past the limit until its notification turn answers", () =>
      Effect.gen(function* () {
        const { output, sdk } = yield* openOutput([
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ]);
        const logs = logLines(["Info", "Warn"]);
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...limited(), held: true }),
          );
          const events: Array<string> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event._tag))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("2 minutes");
          while (!logs.lines.some((line) => line.includes("outlasted the wait limit")))
            yield* Effect.yieldNow;
          const outlasted = logs.lines.findIndex((line) =>
            line.includes("outlasted the wait limit"),
          );
          assert.include(
            logs.lines[outlasted],
            "the operator's Hold or pause keeps its answer until a Release",
          );
          assert.strictEqual(logs.lineLevels[outlasted], "Info");
          assert.notInclude(events, "SessionIdle", "the limit does not report a held child idle");
          yield* Queue.offerAll(output, [
            { type: "system", subtype: "background_tasks_changed", tasks: [] },
            { type: "system", subtype: "session_state_changed", state: "running" },
            { type: "assistant", message: { content: [{ type: "text", text: "CI finished" }] } },
          ]);
          while (!dropped(logs.lines)) yield* Effect.yieldNow;
          yield* running.intervene(Release.make(), noDelivery);
          yield* TestClock.adjust("5 minutes");
          assert.isUndefined(result.pollUnsafe(), "a Release does not end the running turn");
          yield* Queue.offerAll(output, [
            answered("CI passed"),
            { type: "system", subtype: "session_state_changed", state: "idle" },
          ]);
          assert.strictEqual((yield* Fiber.join(result)).message, "CI passed");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    const supervisedLimit = (lines: ReadonlyArray<string>) =>
      lines.some((line) =>
        line.includes("outlasted the wait limit; the operator's Hold or pause keeps its answer"),
      );

    it.effect.each([
      {
        protocol: "session-state",
        messages: [
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ],
        quiet: quietFrames(true),
      },
    ])(
      "returns the answer on a Release after the limit passes ($protocol)",
      ({ messages, quiet }) =>
        Effect.gen(function* () {
          const { output, sdk } = yield* openOutput(messages);
          const logs = infoLines();
          yield* Effect.gen(function* () {
            const running = yield* (yield* ChildBackend).launch(
              ChildRequest.make({ ...limited(), held: true }),
            );
            const result = yield* Effect.forkChild(running.result);
            const events = yield* running.events.pipe(Stream.runCollect, Effect.forkChild);
            while (!waiting(logs.lines)) yield* Effect.yieldNow;
            yield* TestClock.adjust("2 minutes");
            while (!supervisedLimit(logs.lines)) yield* Effect.yieldNow;
            // Frames that start no turn keep the answer for the Release.
            const read = snapshots(logs.lines) + quiet.filter(isTaskSnapshot).length;
            yield* Queue.offerAll(output, quiet);
            while (snapshots(logs.lines) < read) yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            assert.isUndefined(result.pollUnsafe(), "the Hold keeps the child open");
            yield* running.intervene(Release.make(), noDelivery);
            assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
            assert.isTrue(
              logs.lines.some((line) =>
                line.includes(
                  "The operator released the session; returning the answer whose wait limit passed",
                ),
              ),
            );
            assert.isFalse(dropped(logs.lines), "no turn started");
            const finished = [...(yield* Fiber.join(events))].filter(
              (event) => event._tag === "SessionFinished",
            );
            assert.deepStrictEqual(
              finished.map((event) => event.backgroundWaitLimitPassed),
              [true],
              "the finish reports that the limit returned the answer",
            );
          }).pipe(
            Effect.provide(
              claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
            ),
            Effect.scoped,
          );
        }),
    );

    it.effect("keeps a child interrupted during the wait open past the limit", () =>
      Effect.gen(function* () {
        const { sdk } = yield* openOutput([
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ]);
        const logs = logLines(["Info", "Warn"]);
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(limited());
          const events: Array<string> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event._tag))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("1 minute");
          yield* running.intervene(Interrupt.make(), noDelivery);
          yield* TestClock.adjust("1 minute");
          while (!supervisedLimit(logs.lines)) yield* Effect.yieldNow;
          assert.isFalse(
            logs.lines.some((line) => line.includes("returning its answer")),
            "the pause keeps the answer",
          );
          assert.notInclude(events, "SessionIdle", "the limit does not report a paused child idle");
          yield* running.intervene(Release.make(), noDelivery);
          yield* TestClock.adjust("5 minutes");
          assert.isUndefined(result.pollUnsafe(), "a Release does not end a paused child");
          assert.notInclude(events, "SessionIdle", "a Release does not report a paused child idle");
          assert.isFalse(
            logs.lines.some((line) => line.includes("returning its answer")),
            "a Release keeps a paused child's answer",
          );
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    it.effect("drops the kept answer when an operator message starts a turn", () =>
      Effect.gen(function* () {
        const { output, sdk } = yield* openOutput([
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ]);
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...limited(), held: true }),
          );
          const events: Array<string> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event._tag))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("2 minutes");
          while (!supervisedLimit(logs.lines)) yield* Effect.yieldNow;
          yield* running.intervene(OperatorMessage.make({ message: "Is CI done?" }), noDelivery);
          assert.isTrue(
            logs.lines.some((line) =>
              line.includes(
                "The operator's input starts a turn; dropping the answer whose wait limit passed",
              ),
            ),
          );
          // The Release lands before Claude's first frame of the message's turn.
          yield* running.intervene(Release.make(), noDelivery);
          yield* TestClock.adjust("5 minutes");
          assert.isUndefined(result.pollUnsafe(), "a Release does not return the dropped answer");
          assert.notInclude(events, "SessionFinished");
          yield* Queue.offerAll(output, [
            { type: "system", subtype: "background_tasks_changed", tasks: [] },
            { type: "system", subtype: "session_state_changed", state: "running" },
            answered("CI is still running"),
            { type: "system", subtype: "session_state_changed", state: "idle" },
          ]);
          assert.strictEqual((yield* Fiber.join(result)).message, "CI is still running");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    it.effect("keeps a child held by an operator message during its turn until a Release", () =>
      Effect.gen(function* () {
        const { output, sdk } = yield* openOutput([
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
        ]);
        const logs = logLines(["Info", "Warn"]);
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(limited());
          const events: Array<string> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event._tag))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          const state = yield* running.intervene(
            OperatorMessage.make({ message: "Wait for CI" }),
            noDelivery,
          );
          assert.isTrue(state.held, "the operator message places a Hold");
          yield* Queue.offerAll(output, [
            answered("Waiting for CI"),
            { type: "system", subtype: "session_state_changed", state: "idle" },
          ]);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("2 minutes");
          while (!supervisedLimit(logs.lines)) yield* Effect.yieldNow;
          assert.notInclude(events, "SessionIdle", "the limit does not report a held child idle");
          assert.isUndefined(result.pollUnsafe(), "the Hold keeps the child open");
          yield* running.intervene(Release.make(), noDelivery);
          assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    it.effect("returns the answer at the limit after a Release within it", () =>
      Effect.gen(function* () {
        const { sdk } = yield* openOutput([
          { type: "system", subtype: "session_state_changed", state: "running" },
          gate,
          answered("Waiting for CI"),
          { type: "system", subtype: "session_state_changed", state: "idle" },
        ]);
        const logs = logLines(["Info", "Warn"]);
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...limited(), held: true }),
          );
          const result = yield* Effect.forkChild(running.result);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("1 minute");
          yield* running.intervene(Release.make(), noDelivery);
          assert.isUndefined(result.pollUnsafe(), "the Release waits for the limit");
          yield* TestClock.adjust("1 minute");
          assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
          const outlasted = logs.lines.findIndex((line) =>
            line.includes("outlasted the wait limit"),
          );
          assert.include(logs.lines[outlasted], "returning its answer");
          assert.strictEqual(logs.lineLevels[outlasted], "Warn");
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
          Effect.scoped,
        );
      }),
    );

    const lost = { type: "test_process_lost" };
    /** A Claude SDK whose launches each read a new queue, and throw `ChildProcessLost` on `lost`. */
    const resumableSdk = (commit: Effect.Effect<void, SessionOperationError> = Effect.void) =>
      Effect.gen(function* () {
        const inputs = yield* Queue.make<ClaudeUserMessage>();
        const launches: Array<ClaudeQueryOptions> = [];
        const outputs: Array<Queue.Queue<Schema.Json, Cause.Done>> = [];
        /** The indexes in `outputs` of the launches whose query closed, in order. */
        const closed: Array<number> = [];
        const context = yield* Effect.context<never>();
        const prompted = yield* Deferred.make<void>();
        const commands = workerCommands(0).layer;
        const owner = ChildProcessSpawner.make((command) =>
          command._tag === "StandardCommand" &&
          Predicate.hasProperty(command.options.stdin, "stream")
            ? Effect.gen(function* () {
                const { spawner } = yield* scriptedOwner(
                  [{ offset: 10, ready: true, sequence: 0, retained: false }],
                  (sequence, frame) => frame({ offset: 10 + sequence, ack: sequence }),
                );
                return yield* spawner.spawn(command);
              })
            : ChildProcessSpawner.ChildProcessSpawner.pipe(
                Effect.flatMap((other) => other.spawn(command)),
                Effect.provide(commands),
              ),
        );
        const sdk = Layer.succeed(ClaudeSdk)({
          open: (input, options) => {
            launches.push(options);
            assert(options.spawnClaudeCodeProcess !== undefined);
            const child = options.spawnClaudeCodeProcess({
              command: "claude",
              args: [],
              env: {},
              signal: new AbortController().signal,
            });
            const lines = createInterface({ input: child.stdout });
            const output = Effect.runSyncWith(context)(Queue.make<Schema.Json, Cause.Done>());
            const index = outputs.push(output) - 1;
            void (async () => {
              for await (const message of input) {
                Queue.offerUnsafe(inputs, message);
                child.stdin.write(await Effect.runPromiseWith(context)(jsonLine({ ...message })));
                Queue.offerUnsafe(output, rateLimitEvent);
              }
            })();
            return {
              ...scripted([]),
              close: () => {
                closed.push(index);
                lines.close();
                Queue.endUnsafe(output);
              },
              async *[Symbol.asyncIterator]() {
                for (;;) {
                  const next = await Queue.take(output).pipe(
                    Effect.option,
                    Effect.runPromiseWith(context),
                  );
                  if (Option.isNone(next)) return;
                  if (next.value === lost)
                    throw ChildProcessLost.make({ exitCode: 255, stderrTail: "" });
                  yield next.value;
                }
              },
            };
          },
        });
        const layer = claudeChildWith(
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(owner),
          Layer.succeed(ChildSessionJournal)({
            started: () => Effect.void,
            prompted: Deferred.succeed(prompted, undefined).pipe(Effect.andThen(commit)),
            continued: () => Effect.void,
            received: () => Effect.void,
            delivered: () => Effect.void,
          }),
        ).pipe(Layer.provideMerge(sdk));
        return { outputs, closed, layer, prompted, inputs, launches };
      });

    it.effect("resumes an acknowledged Claude task after its receipt commit fails", () =>
      Effect.gen(function* () {
        const { outputs, layer, prompted, inputs, launches } = yield* SessionOperationError.make({
          operation: "stream",
          sessionId: Option.some(request().session.id),
          message: "Receipt commit failed",
          cause: new Error("Receipt commit failed"),
        }).pipe(Effect.fail, resumableSdk);
        yield* Effect.gen(function* () {
          yield* (yield* ChildBackend).launch(request(undefined, undefined, exitingHost(0)));
          assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
          yield* Deferred.await(prompted);
          yield* Queue.offer(outputs[0]!, lost);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, CONTINUATION_MESSAGE);
          assert.lengthOf(launches, 2);
          assert.strictEqual(launches[1]?.resume, launches[0]?.sessionId);
          assert.isUndefined(launches[1]?.sessionId);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    );

    it.effect("returns the continuation's answer after a process resume within the limit", () =>
      Effect.gen(function* () {
        const { outputs, layer, prompted } = yield* resumableSdk();
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(limited(exitingHost(0)));
          const result = yield* Effect.forkChild(session.result);
          yield* Deferred.await(prompted);
          yield* Queue.offerAll(outputs[0]!, [gate, answered("Waiting for CI")]);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* Queue.offer(outputs[0]!, lost);
          while (!logs.lines.some((line) => line.includes("Resumed the Claude child's session")))
            yield* Effect.yieldNow;
          assert.isTrue(cancelled(logs.lines, "process restarted"));
          yield* TestClock.adjust("5 minutes");
          assert.isUndefined(result.pollUnsafe(), "the continuation turn keeps the child open");
          yield* Queue.offer(outputs.at(-1)!, answered("Continued"));
          assert.strictEqual((yield* Fiber.join(result)).message, "Continued");
        }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))), Effect.scoped);
      }),
    );

    it.effect("ends the call in flight as interrupted when a remote process is lost", () =>
      Effect.gen(function* () {
        const { outputs, layer, prompted, inputs } = yield* resumableSdk();
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            request(undefined, undefined, exitingHost(0)),
          );
          const events: Array<AgentSessionEvent> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          yield* Deferred.await(prompted);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
          yield* Queue.offer(outputs[0]!, {
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "ls" } }],
            },
          });
          while (!events.some((event) => event._tag === "ToolStarted")) yield* Effect.yieldNow;
          yield* Queue.offer(outputs[0]!, lost);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, CONTINUATION_MESSAGE);
          yield* Queue.offer(outputs.at(-1)!, answered("Continued"));
          assert.strictEqual((yield* Fiber.join(result)).message, "Continued");
          assert.deepStrictEqual(
            events.flatMap((event) =>
              event._tag === "ToolFinished"
                ? [{ callId: event.callId, tool: event.tool, isError: event.isError }]
                : [],
            ),
            [{ callId: "bash-1", tool: "Bash", isError: true }],
          );
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    );

    it.effect("closes the lost launch before it resumes the session", () =>
      Effect.gen(function* () {
        const { outputs, closed, layer, prompted, inputs, launches } = yield* resumableSdk();
        yield* Effect.gen(function* () {
          yield* (yield* ChildBackend).launch(request(undefined, undefined, exitingHost(0)));
          assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
          yield* Deferred.await(prompted);
          yield* Queue.offer(outputs[0]!, lost);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, CONTINUATION_MESSAGE);
          assert.lengthOf(launches, 2);
          assert.deepStrictEqual(closed, [0]);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
    );

    it.effect("resumes a session lost during a turn between turns", () =>
      Effect.gen(function* () {
        const { outputs, layer, prompted, inputs } = yield* resumableSdk();
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            request(undefined, undefined, exitingHost(0)),
          );
          yield* Deferred.await(prompted);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, request().prompt);
          yield* Queue.offer(outputs[0]!, {
            type: "assistant",
            message: {
              content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "ls" } }],
            },
          });
          const guidance = Steer.make({ message: "Also check the tests" });
          yield* running.intervene(guidance, noDelivery);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, guidance.message);
          const nextTurn = (lines: ReadonlyArray<string>) =>
            lines.filter((line) =>
              line.includes("The session reads the operator message when its next turn starts"),
            ).length;
          assert.strictEqual(nextTurn(logs.lines), 0, "Claude queues the steer in the turn");
          yield* Queue.offer(outputs[0]!, lost);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, CONTINUATION_MESSAGE);
          assert.strictEqual((yield* Queue.take(inputs)).message.content, guidance.message);
          assert.strictEqual(nextTurn(logs.lines), 1, "the new process takes the resent steer");
        }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))), Effect.scoped);
      }),
    );

    it.effect("returns the kept answer on a Release after a process resume", () =>
      Effect.gen(function* () {
        const { outputs, layer, prompted } = yield* resumableSdk();
        const logs = infoLines();
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...limited(exitingHost(0)), held: true }),
          );
          const events: Array<AgentSessionEvent> = [];
          yield* Effect.forkScoped(
            running.events.pipe(
              Stream.runForEach((event) => Effect.sync(() => events.push(event))),
            ),
          );
          const result = yield* Effect.forkChild(running.result);
          yield* Deferred.await(prompted);
          yield* Queue.offerAll(outputs[0]!, [gate, answered("Waiting for CI")]);
          while (!waiting(logs.lines)) yield* Effect.yieldNow;
          yield* TestClock.adjust("2 minutes");
          while (!supervisedLimit(logs.lines)) yield* Effect.yieldNow;
          yield* Queue.offer(outputs[0]!, lost);
          while (!logs.lines.some((line) => line.includes("Resumed the Claude child's session")))
            yield* Effect.yieldNow;
          assert.isTrue(
            logs.lines.some((line) =>
              line.includes("The recovered session reports the answer whose wait limit passed"),
            ),
          );
          // The recovery reports the kept answer.
          while (!events.some((event) => event._tag === "SessionIdle")) yield* Effect.yieldNow;
          yield* TestClock.adjust("5 minutes");
          assert.isUndefined(result.pollUnsafe(), "the Hold keeps the child open");
          yield* running.intervene(Release.make(), noDelivery);
          assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
          while (!events.some((event) => event._tag === "SessionFinished")) yield* Effect.yieldNow;
          assert.deepStrictEqual(
            events.flatMap((event) =>
              event._tag === "SessionFinished" ? [event.backgroundWaitLimitPassed] : [],
            ),
            [true],
            "the finish of the kept answer reports that the limit returned it",
          );
          assert.deepStrictEqual(
            events.flatMap((event) =>
              event._tag === "BackgroundWorkUpdated"
                ? [Option.map(event.work, (work) => work.map(({ id }) => id))]
                : [],
            ),
            [Option.some(["ci-watch"]), Option.none()],
            "the new process hasn't reported the background work of the lost one",
          );
        }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))), Effect.scoped);
      }),
    );
  });

  it.effect("closes a paused tool hook with its child scope even without a vendor abort", () =>
    Effect.gen(function* () {
      const messages = yield* Queue.make<Schema.Json, Cause.Done>();
      // A launch returns after the first rate-limit event confirms the login.
      yield* Queue.offer(messages, rateLimitEvent);
      const context = yield* Effect.context<never>();
      const output = Stream.toAsyncIterableWith(Stream.fromQueue(messages), context);
      let options: ClaudeQueryOptions | undefined;
      const sdk = Layer.succeed(ClaudeSdk)({
        open: (_input, supplied) => {
          options = supplied;
          return {
            close: () => {
              Effect.runForkWith(context)(Queue.end(messages));
            },
            interrupt: () => Promise.resolve(),
            usesApiKey: () => Promise.resolve(false),
            supportedModels: () => Promise.resolve([{ value: "claude-sonnet-4-6" }]),
            [Symbol.asyncIterator]: () => output[Symbol.asyncIterator](),
          };
        },
      });
      const owner = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(owner, Exit.void));
      const running = yield* Effect.gen(function* () {
        return yield* (yield* ChildBackend).launch(request());
      }).pipe(Scope.provide(owner), Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))));
      yield* running.intervene(Interrupt.make(), noDelivery);
      const hook = options?.hooks?.PreToolUse?.[0]?.hooks[0];
      assert(hook !== undefined);

      const settled = hook(
        {
          hook_event_name: "PreToolUse",
          session_id: "child-1",
          transcript_path: "/tmp/claude-transcript",
          cwd: "/workspace/repo",
          tool_name: "Read",
          tool_input: { file_path: "README.md" },
          tool_use_id: "read-1",
        },
        "read-1",
        { signal: yield* Effect.abortSignal },
      ).then(
        () => "resumed",
        () => "interrupted",
      );
      yield* Effect.yieldNow;
      yield* Scope.close(owner, Exit.void);
      const responseBody = yield* Effect.promise(() => settled);
      assert.strictEqual(responseBody, "interrupted");
    }).pipe(Effect.scoped),
  );

  it.effect("reports each API retry, the recovery, and the model's first answer once", () => {
    const retry = (attempt: number, status: number | null, error: string) => ({
      type: "system",
      subtype: "api_retry",
      attempt,
      max_retries: 10,
      retry_delay_ms: 4_000,
      error_status: status,
      error,
      uuid: `retry-${attempt}`,
      session_id: "claude-session-1",
    });
    const answer = (text: string) => ({
      type: "assistant",
      message: { model: "claude-sonnet-4-6", content: [{ type: "text", text }] },
    });
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () =>
        scripted([
          retry(1, null, "unknown"),
          retry(2, 529, "overloaded"),
          // Claude Code writes these messages itself; neither is an answer from the model.
          {
            type: "assistant",
            message: {
              model: "<synthetic>",
              content: [{ type: "text", text: "No response requested." }],
            },
          },
          {
            type: "assistant",
            error: "server_error",
            message: { content: [{ type: "text", text: "API Error: 500" }] },
          },
          answer("Editing the file."),
          answer("Child completed the edit."),
          { type: "result", subtype: "success", result: "Child completed the edit." },
        ]),
    });
    const warnings: Array<string> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(jsonKey(message));
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* ChildBackend).launch(request());
        const [events] = yield* Effect.all([Stream.runCollect(session.events), session.result]);
        assert.deepStrictEqual(
          events.map((event) =>
            event._tag === "TextOutput" ? `TextOutput: ${event.text}` : event._tag,
          ),
          [
            "SessionStarted",
            "ProviderRetrying",
            "ProviderRetrying",
            "TextOutput: No response requested.",
            "TextOutput: API Error: 500",
            "ProviderRecovered",
            "ProviderAnswered",
            "TextOutput: Editing the file.",
            "TextOutput: Child completed the edit.",
            "SessionFinished",
          ],
        );
        assert.deepStrictEqual(
          events.flatMap((event) =>
            event._tag === "ProviderRetrying" ? [[event.message, event.retries]] : [],
          ),
          [
            ["API request failed without a response (unknown); retry 1 of 10 in 4s", 1],
            ["API request failed with HTTP 529 (overloaded); retry 2 of 10 in 4s", 2],
          ],
        );
        const recovered = events.find((event) => event._tag === "ProviderRecovered");
        assert(recovered?._tag === "ProviderRecovered");
        assert.strictEqual(recovered.retries, 2);
        const retries = warnings.filter((line) => line.includes("cannot reach its provider"));
        assert.lengthOf(retries, 2, "one warning per API retry");
      }).pipe(
        Effect.provide(
          claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(Logger.layer([logger]))),
        ),
      ),
    );
  });

  it.effect("streams only visible assistant thinking before the answer in block order", () => {
    const logs = collectLogs(["Info"]);
    const thinking = "Check the lane.\nThen the task.\n";
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () =>
        scripted([
          { type: "user", message: { content: [{ type: "thinking", thinking: "User input" }] } },
          {
            type: "assistant",
            message: {
              model: "claude-sonnet-4-6",
              content: [
                { type: "thinking", thinking, signature: "signature" },
                { type: "redacted_thinking", data: "opaque" },
                { type: "thinking", thinking: " \n  " },
                { type: "text", text: "Done." },
              ],
            },
          },
          { type: "result", subtype: "success", result: "Done." },
        ]),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const childRequest = request();
        const session = yield* (yield* ChildBackend).launch(childRequest);
        const [events, result] = yield* Effect.all([
          Stream.runCollect(session.events),
          session.result,
        ]);
        assert.deepStrictEqual(
          events.flatMap((event) =>
            event._tag === "ReasoningOutput" || event._tag === "TextOutput"
              ? [[event._tag, event.text]]
              : [],
          ),
          [
            ["ReasoningOutput", thinking],
            ["TextOutput", "Done."],
          ],
        );
        assert.strictEqual(result.message, "Done.");
        assert.deepStrictEqual(
          logs.records.flatMap(({ message }) =>
            Array.isArray(message) && message[0] === "Skipping a Claude thinking block"
              ? [message[1]]
              : [],
          ),
          [
            { sessionId: childRequest.session.id, reason: "redacted" },
            { sessionId: childRequest.session.id, reason: "no text" },
          ],
        );
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provide(sdk), Layer.provideMerge(logs.layer)))),
    );
  });

  it.effect("rejects an unknown model through the typed channel before sending the prompt", () => {
    let closed = false;
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () => ({
        ...scripted([], [{ value: "haiku", resolvedModel: "claude-haiku-4-5" }]),
        close: () => {
          closed = true;
        },
      }),
    });

    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const error = yield* Effect.flip(backend.launch(request("claude-never-existed")));
          const matchesError = Schema.is(UnknownModelError)(error);
          assert(matchesError);
          assert.strictEqual(error.model, "claude-never-existed");
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
      );
      assert.strictEqual(closed, true);
    });
  });

  it.effect.each([
    {
      messages: [
        {
          type: "assistant",
          error: "overloaded",
          message: { content: [{ type: "text", text: "Busy provider" }] },
        },
      ],
      detail: "API failed",
      capacity: true,
    },
    {
      messages: [
        {
          type: "system",
          subtype: "api_retry",
          attempt: 3,
          max_retries: 3,
          retry_delay_ms: 1000,
          error_status: 529,
          error: "server_error",
        },
      ],
      detail: "API failed",
      capacity: true,
    },
    {
      messages: [
        {
          type: "assistant",
          error: "authentication_failed",
          message: { content: [{ type: "text", text: "Selected model is at capacity" }] },
        },
      ],
      detail: "Selected model is at capacity",
      capacity: false,
    },
    {
      messages: [
        {
          type: "system",
          subtype: "api_retry",
          attempt: 3,
          max_retries: 3,
          retry_delay_ms: 1000,
          error_status: 529,
          error: "server_error",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "Recovered" }] } },
      ],
      detail: "ran out of turns",
      capacity: false,
    },
  ])(
    "classifies Claude's terminal refusal: $detail / capacity=$capacity",
    ({ messages, detail, capacity }) => {
      const sdk = Layer.succeed(ClaudeSdk)({
        open: () =>
          scripted([
            { type: "system", subtype: "session_state_changed", state: "running" },
            {
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [{ task_id: "gate", task_type: "local_bash", description: "Run gate" }],
            },
            ...messages,
            { type: "result", subtype: "error_during_execution", errors: [detail] },
          ]),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const session = yield* backend.launch(request());
          const error = yield* Effect.flip(session.result);
          assert.strictEqual(Schema.is(AgentCapacityError)(error), capacity);
          const matchesError = Schema.is(AgentResultError)(error);
          if (!capacity) assert(matchesError);
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
      );
    },
  );

  // Claude Code ends a turn on an API error with a `success` result that has `is_error` (#1147).
  const LIMIT_TEXT = "You've hit your limit · resets 5am (UTC)";
  const rejected = {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: 1,
      resetsAt: 1_794_373_200,
    },
  };
  const limitError = {
    type: "assistant",
    error: "rate_limit",
    message: { content: [{ type: "text", text: LIMIT_TEXT }] },
  };
  const overloadError = {
    type: "assistant",
    error: "overloaded",
    message: { content: [{ type: "text", text: LIMIT_TEXT }] },
  };
  const rateLimitRetry = {
    type: "system",
    subtype: "api_retry",
    attempt: 1,
    max_retries: 10,
    retry_delay_ms: 5_000,
    error_status: 429,
    error: "rate_limit",
  };
  const OVERLOAD_TEXT = "Repeated server overload; giving up";
  const UNAVAILABLE_TEXT = "API Error: 503 Service Unavailable. Please try again later.";
  const limitResult = {
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 429,
    result: LIMIT_TEXT,
  };
  /** A rate-limit report that allows requests, at `utilization` of the allowance. */
  const allowance = (rateLimitType: string, utilization: number, resetsAt: number) => ({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed_warning", rateLimitType, utilization, resetsAt },
  });
  it.effect.each([
    {
      name: "a rejected usage limit",
      messages: [rejected, limitError, limitResult],
      resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
    },
    {
      name: "a rejected usage limit while another window used up resets later",
      messages: [allowance("seven_day_opus", 1, 1_794_416_400), rejected, limitError, limitResult],
      resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
    },
    {
      name: "a rate limit without a reported reset time",
      messages: [limitError, limitResult],
      resetsAt: Option.none(),
    },
    {
      name: "a rate-limited API retry without a response that ends the turn",
      messages: [
        rejected,
        { ...rateLimitRetry, error_status: null },
        { type: "result", subtype: "error_during_execution", errors: ["API failed"] },
      ],
      resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
      message: "API request failed without a response (rate_limit); retry 1 of 10 in 5s",
    },
    {
      name: "a rate limit while the session's reports show a window used up",
      messages: [
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "seven_day",
            utilization: 1,
            resetsAt: 1_794_373_200,
          },
        },
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "five_hour",
            utilization: 0.4,
            resetsAt: 1_794_300_000,
          },
        },
        limitError,
        limitResult,
      ],
      resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
    },
    {
      name: "a rate limit while the session's reports show several windows used up",
      messages: [
        allowance("five_hour", 1, 1_794_344_400),
        allowance("seven_day", 1, 1_794_416_400),
        allowance("seven_day_opus", 1, 1_794_373_200),
        limitError,
        limitResult,
      ],
      resetsAt: Option.some("2026-11-11T17:00:00.000Z"),
    },
    {
      name: "a rate limit after the latest used-up window was reported below its allowance again",
      messages: [
        allowance("five_hour", 1, 1_794_344_400),
        allowance("seven_day", 1, 1_794_416_400),
        allowance("seven_day", 0.5, 1_794_416_400),
        limitError,
        limitResult,
      ],
      resetsAt: Option.some("2026-11-10T21:00:00.000Z"),
    },
    {
      name: "a rate limit while a used-up window has no reset time",
      messages: [
        allowance("seven_day", 1, 1_794_416_400),
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "five_hour",
            utilization: 1,
          },
        },
        limitError,
        limitResult,
      ],
      resetsAt: Option.none(),
    },
    {
      name: "a rate limit after a used-up window was reported below its allowance again",
      messages: [
        { ...rejected, rate_limit_info: { ...rejected.rate_limit_info, status: "allowed" } },
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.1,
            resetsAt: 1_794_390_000,
          },
        },
        limitError,
        limitResult,
      ],
      resetsAt: Option.none(),
    },
    {
      name: "an overload during a usage-limit warning",
      messages: [
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed_warning",
            rateLimitType: "five_hour",
            utilization: 0.9,
            resetsAt: 1_794_373_200,
          },
        },
        overloadError,
        { ...limitResult, api_error_status: 529 },
      ],
      resetsAt: Option.none(),
    },
    {
      name: "an HTTP 529 result without an overload error",
      messages: [{ ...limitResult, api_error_status: 529, result: OVERLOAD_TEXT }],
      resetsAt: Option.none(),
      message: OVERLOAD_TEXT,
    },
    {
      name: "an HTTP 503 result that asks to retry",
      messages: [{ ...limitResult, api_error_status: 503, result: UNAVAILABLE_TEXT }],
      resetsAt: Option.none(),
      message: UNAVAILABLE_TEXT,
    },
  ])("fails the session with a capacity refusal after $name", (testCase) => {
    const { messages, resetsAt } = testCase;
    const sdk = Layer.succeed(ClaudeSdk)({ open: () => scripted(messages) });
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* ChildBackend).launch(request());
        const error = yield* Effect.flip(session.result);
        const matchesError = Schema.is(AgentCapacityError)(error);
        assert(matchesError);
        assert.strictEqual(error.message, "message" in testCase ? testCase.message : LIMIT_TEXT);
        assert.deepStrictEqual(error.resetsAt.pipe(Option.map(DateTime.formatIso)), resetsAt);
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  describe("on usage credits", () => {
    /** A rate-limit report from Claude Code that `info` completes. */
    const report = (info: Record<string, Schema.Json>) => ({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed", ...info },
    });
    /** The report of a request that the rejected five-hour window moved to usage credits. */
    const onCredits = report({
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: 1,
      resetsAt: 1_794_373_200,
      isUsingOverage: true,
      overageStatus: "allowed",
    });
    const working = {
      type: "assistant",
      message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "Editing." }] },
    };
    const answered = [
      {
        type: "assistant",
        message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "Edited." }] },
      },
      { type: "result", subtype: "success", result: "Edited." },
    ];

    it.effect.each([
      {
        name: "isUsingOverage",
        messages: [onCredits, onCredits],
        resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
      },
      {
        name: "overageInUse",
        messages: [
          report({
            status: "allowed_warning",
            rateLimitType: "seven_day",
            utilization: 0.95,
            resetsAt: 1_794_416_400,
            overageInUse: true,
          }),
        ],
        resetsAt: Option.some("2026-11-11T17:00:00.000Z"),
      },
      {
        name: "overageInUse on the overage limit, after a used-up plan window",
        messages: [
          report({
            status: "allowed_warning",
            rateLimitType: "five_hour",
            utilization: 1,
            resetsAt: 1_794_373_200,
          }),
          report({ rateLimitType: "overage", resetsAt: 1_796_083_200, overageInUse: true }),
        ],
        resetsAt: Option.some("2026-11-11T05:00:00.000Z"),
      },
      {
        name: "overageInUse on the overage limit, without a used-up plan window",
        messages: [
          report({ rateLimitType: "overage", resetsAt: 1_796_083_200, overageInUse: true }),
        ],
        resetsAt: Option.none(),
      },
    ])("stops the child mid-turn at a report of $name", ({ messages, resetsAt }) =>
      Effect.gen(function* () {
        const { query, sdk } = yield* openOutput([working, ...messages]);
        const logs = logLines(["Warn"]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* (yield* ChildBackend).launch(request());
            const events = yield* session.events.pipe(
              Stream.runCollect,
              Effect.flip,
              Effect.forkChild,
            );
            const error = yield* Effect.flip(session.result);
            const capacity = Schema.is(AgentCapacityError)(error);
            assert(capacity);
            assert.include(error.message, "settings.allow_usage_credits is off");
            assert.deepStrictEqual(error.resetsAt.pipe(Option.map(DateTime.formatIso)), resetsAt);
            const ended = yield* Fiber.join(events);
            assert.strictEqual(ended, error, "the events end with the error");
          }),
        ).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
        );
        assert.isTrue(query.closed, "closing the stopped child closes Claude Code");
        assert.lengthOf(
          logs.lines.filter((line) => line.includes("ran a request on usage credits")),
          1,
          "the stop is logged once",
        );
        assert.isFalse(
          logs.lines.some((line) => line.includes("usage limit rejects requests")),
          "a request on usage credits is no rejected request",
        );
      }),
    );

    it.effect("keeps a child working on usage credits when its request allows them", () => {
      const sdk = Layer.succeed(ClaudeSdk)({
        open: () => scripted([working, onCredits, onCredits, ...answered]),
      });
      const logs = logLines(["Info", "Warn"]);
      return Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(
            ChildRequest.make({ ...request(), allowUsageCredits: true }),
          );
          const [events, result] = yield* Effect.all([
            Stream.runCollect(session.events),
            session.result,
          ]);
          assert.strictEqual(result.message, "Edited.");
          assert.lengthOf(
            [...events].filter((event) => event._tag === "PoolRateLimitsUpdated"),
            2,
            "each report still updates the plan window",
          );
          assert.lengthOf(
            logs.lines.filter((line) => line.includes("runs on usage credits")),
            1,
            "the first request on usage credits is logged once",
          );
          assert.isFalse(
            logs.lines.some((line) => line.includes("usage limit rejects requests")),
            "a request on usage credits is no rejected request",
          );
        }).pipe(
          Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
        ),
      );
    });

    it.effect.each([
      {
        name: "has usage credits turned on",
        message: report({
          status: "allowed_warning",
          rateLimitType: "five_hour",
          utilization: 0.9,
          resetsAt: 1_794_373_200,
          isUsingOverage: false,
          overageStatus: "allowed",
          overageEnabled: true,
        }),
      },
      {
        // Claude Code names the first window past a warning threshold, the credits' own when no
        // plan window has passed one, for a request that the plan served.
        name: "warns on the overage limit for a request that the plan served",
        message: report({
          status: "allowed_warning",
          rateLimitType: "overage",
          utilization: 0.8,
          resetsAt: 1_796_083_200,
          overageStatus: "allowed",
          isUsingOverage: false,
          surpassedThreshold: 0.75,
        }),
      },
      {
        name: "rejects requests on the overage limit because the credits are spent",
        message: report({
          status: "rejected",
          rateLimitType: "overage",
          utilization: 1,
          resetsAt: 1_796_083_200,
          overageStatus: "rejected",
          overageDisabledReason: "out_of_credits",
        }),
      },
    ])("keeps a child working when a report $name", ({ message }) => {
      const sdk = Layer.succeed(ClaudeSdk)({
        open: () => scripted([working, message, ...answered]),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const session = yield* (yield* ChildBackend).launch(request());
          assert.strictEqual((yield* session.result).message, "Edited.");
        }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
      );
    });
  });

  it.effect("returns the text of an API error that is not a provider refusal", () => {
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () =>
        scripted([
          {
            type: "rate_limit_event",
            rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.2 },
          },
          {
            type: "assistant",
            error: "invalid_request",
            message: { content: [{ type: "text", text: "Prompt is too long" }] },
          },
          { ...limitResult, api_error_status: 400, result: "Prompt is too long" },
        ]),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* ChildBackend).launch(request());
        assert.strictEqual((yield* session.result).message, "Prompt is too long");
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  it.effect("returns an answer that describes a provider error without is_error", () => {
    const answer = "The run failed with HTTP 529 overloaded_error; I posted the review";
    const sdk = Layer.succeed(ClaudeSdk)({
      open: () => scripted([{ type: "result", subtype: "success", result: answer }]),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const session = yield* (yield* ChildBackend).launch(request());
        assert.strictEqual((yield* session.result).message, answer);
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
  });
});
