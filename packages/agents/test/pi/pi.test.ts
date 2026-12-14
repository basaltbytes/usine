// @module-tag timing
import { apiKeys } from "../../src/harness/pool.ts";
import { chatgptPlan } from "../../src/harness/codex/descriptor.ts";
import { jsonKey } from "@usine/core/json-key";
// SDK streams and hooks require native Promises, including the test implementations.
// @effect-diagnostics newPromise:off
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  type CreateAgentSessionOptions,
  type ExtensionToolContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AgentName } from "@usine/core/agent";
import { Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  ContextUsage,
  HarnessSession,
  HarnessSessionId,
  sessionPool,
} from "@usine/core/agent/session";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { Effect, Fiber, Layer, Logger, Option, Queue, Stream, Schema } from "effect";
import {
  AgentResultError,
  AgentCapacityError,
  ChildRequest,
  ChildBackend,
  ChildSessionJournal,
  ChildSessionLifecycle,
  PoolUnavailableError,
  toAttemptFailure,
  UnknownModelError,
  WorkingDirectory,
  type OnDelivery,
} from "../../src/runtime.ts";
import { LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import { NodeServices } from "@effect/platform-node";
import { attachmentStarts, sendAttachments } from "../contract/attachments.ts";
import { piChildLayer, piRuntime } from "../../src/harness/pi/pi.ts";
import {
  environmentBashTool,
  piSessionTools,
  type PiMessage,
  PiSdk,
  type PiSession,
  type PiSessionEvent,
  type PiStartOptions,
  type PiStartResult,
} from "../../src/harness/pi/sdk.ts";
import { resolvePiPool } from "../../src/harness/pi/authentication.ts";
import { operatorTurn, taskTurn } from "../../src/harness/user-turn.ts";

/** The Pi backend, whose children save nothing. */
const piChild = piChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop));

/** Fails a Pi completion that the test doesn't expect. */
const noCompletion = () => Promise.reject(new Error("The test runs no completion"));

const noDelivery: OnDelivery = () => Effect.void;
const childTools = ["read", "bash", "edit", "write"];

/** Runs `env` with `bash` and returns the names of the variables it prints. */
const environmentNames = (bash: ToolDefinition) =>
  Effect.promise(() =>
    bash.execute(
      "call-1",
      { command: "env" },
      undefined,
      undefined,
      // SAFETY: without session variables the bash tool reads only the optional `cwd` of its context.
      {} as ExtensionToolContext,
    ),
  ).pipe(
    Effect.map((result) =>
      result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
        .split("\n")
        .flatMap((line) => (line.includes("=") ? [line.slice(0, line.indexOf("="))] : [])),
    ),
  );

/** Keeps the names that are neither in `expected` nor set by the shell for every command. */
const notShellSet = (expected: ReadonlyArray<string>) => (name: string) =>
  ![...expected, "PWD", "OLDPWD", "SHLVL", "_"].includes(name);

describe("Pi pool resolution", () => {
  it("maps supported authentication to its pool and rejects the rest instead of inventing an API key", () => {
    assert.strictEqual(
      resolvePiPool("openai-codex", { _tag: "OAuth", subscription: true }),
      chatgptPlan.id,
    );
    assert.strictEqual(resolvePiPool("openai", { _tag: "ApiKey" }), "apiKeys");
    assert.strictEqual(resolvePiPool("openai-codex", undefined), undefined);
    assert.strictEqual(
      resolvePiPool("github-copilot", { _tag: "OAuth", subscription: true }),
      undefined,
    );
    assert.strictEqual(
      resolvePiPool("openai-codex", { _tag: "OAuth", subscription: false }),
      undefined,
    );
  });
});

const delayedPiStart = () => {
  let resolveStart: ((result: PiStartResult) => void) | undefined;
  let announceStart: (() => void) | undefined;
  let announceDispose: (() => void) | undefined;
  let disposeCount = 0;
  const startCalled = new Promise<void>((resolve) => {
    announceStart = resolve;
  });
  const disposed = new Promise<void>((resolve) => {
    announceDispose = resolve;
  });
  const session: PiSession = {
    abort: () => Promise.resolve(),
    dispose: () => {
      disposeCount += 1;
      announceDispose?.();
    },
    messages: [],
    prompt: () => Promise.resolve(),
    steer: () => Promise.resolve(),
    subscribe: () => () => undefined,
  };
  return {
    disposeCount: () => disposeCount,
    disposed,
    resolve: (
      result: Omit<
        Extract<PiStartResult, { readonly _tag: "Started" }>,
        "session" | "tools" | "harnessSession"
      >,
    ) => {
      assert(resolveStart !== undefined);
      resolveStart({ ...result, harnessSession: Option.none(), session, tools: childTools });
    },
    start: () => {
      announceStart?.();
      return new Promise<PiStartResult>((resolve) => {
        resolveStart = resolve;
      });
    },
    startCalled,
  };
};

describe("Pi child backend", () => {
  const childRequest = ChildRequest.make({
    worker: WorkerName.make("worker-1"),
    machine: Option.none(),
    environment: { HOME: "/home/worker", PATH: "/usr/bin:/bin" },
    host: LocalProcess.make(),
    session: ChildSession.make({
      id: AgentSessionId.make("pi-child-1"),
      parentId: AgentSessionId.make("parent-1"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness: Harness.make("pi"),
        model: ModelId.make("openai/gpt-5.6-terra"),
        effort: "medium",
      }),
    }),
    cwd: WorkingDirectory.make("/workspace/usine"),
    prompt: "Implement the focused task.",
  });

  it.effect("sends images and file paths to Pi on open and resume", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.make<Parameters<PiSession["prompt"]>>();
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              abort: () => Promise.resolve(),
              dispose: () => {},
              messages: [],
              subscribe: () => () => {},
              steer: () => Promise.resolve(),
              prompt: (...args) => {
                Queue.offerUnsafe(prompts, args);
                return Promise.resolve();
              },
            },
          }),
      });
      for (const start of attachmentStarts(childRequest, "pi-session-1")) {
        yield* Effect.gen(function* () {
          yield* sendAttachments(yield* piRuntime, childRequest, start);
          const prompt = yield* Queue.take(prompts);
          assert.deepStrictEqual(
            prompt,
            [
              taskTurn(
                "Compare these.\nAttached file spec.pdf: /work/2.pdf\nAttached file log.txt: /work/3.txt",
              ),
              { images: [{ type: "image", mimeType: "image/png", data: "AP8=" }] },
            ],
            start._tag,
          );
        }).pipe(Effect.scoped, Effect.provide([sdk, NodeServices.layer]));
      }
    }),
  );

  it.live("suppresses a Pi prompt failure when its attempt is stopping", () => {
    let stopping = false;
    let rejectPrompt: ((cause: unknown) => void) | undefined;
    const logs: Array<{ level: string; message: string }> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      logs.push({ level: logLevel.toUpperCase(), message: jsonKey(message) });
    });
    const session: PiSession = {
      abort: () => Promise.resolve(),
      dispose: () => {},
      messages: [],
      prompt: () =>
        new Promise<void>((_resolve, reject) => {
          rejectPrompt = reject;
        }),
      steer: () => Promise.resolve(),
      subscribe: () => () => {},
    };
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: () =>
        Promise.resolve({
          _tag: "Started",
          harnessSession: Option.none(),
          model: childRequest.session.brain.model,
          pool: apiKeys.id,
          session,
          tools: childTools,
        }),
    });
    return Effect.gen(function* () {
      yield* (yield* ChildBackend).launch(childRequest);
      while (rejectPrompt === undefined) yield* Effect.sleep("10 millis");
      stopping = true;
      rejectPrompt(new Error("Session disposed during shutdown"));
      while (!logs.some(({ message }) => message.includes("stopped with its attempt")))
        yield* Effect.sleep("10 millis");
      assert.deepStrictEqual(
        logs.filter(({ level }) => level === "WARN" || level === "ERROR"),
        [],
      );
    }).pipe(
      Effect.provide(piChild.pipe(Layer.provide(sdk))),
      Effect.provideService(ChildSessionLifecycle, { isStopping: Effect.sync(() => stopping) }),
      Effect.provide(Logger.layer([logger])),
      Effect.timeout("5 seconds"),
      Effect.scoped,
    );
  });

  it.effect("keeps a held Pi child open across idle turns and returns only after release", () =>
    Effect.gen(function* () {
      const turns = yield* Queue.make<{ readonly text: string; readonly complete: () => void }>();
      const idle = yield* Queue.make<void>();
      const context = yield* Effect.context<never>();
      const fork = Effect.runForkWith(context);
      let opens = 0;
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () => {
          opens += 1;
          return Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: () => () => {},
              steer: () => Promise.resolve("handled" as const),
              prompt: (text) =>
                new Promise<void>((complete) => {
                  fork(Queue.offer(turns, { text, complete }));
                }),
            },
          });
        },
      });
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        const result = yield* Effect.forkScoped(running.result);
        yield* Effect.forkScoped(
          running.events.pipe(
            Stream.runForEach((event) =>
              event._tag === "SessionIdle" ? Queue.offer(idle, undefined) : Effect.void,
            ),
          ),
        );
        const first = yield* Queue.take(turns);
        const state = yield* running.intervene(
          AttemptChannel.OperatorMessage.make({ message: "Wait for my review" }),
          noDelivery,
        );
        assert.strictEqual(state.held, true);
        first.complete();
        yield* Queue.take(idle);
        assert.strictEqual(result.pollUnsafe(), undefined);
        yield* running.intervene(
          AttemptChannel.OperatorMessage.make({ message: "Now fix the edge case" }),
          noDelivery,
        );
        const second = yield* Queue.take(turns);
        assert.strictEqual(second.text, "Now fix the edge case");
        second.complete();
        yield* Queue.take(idle);
        assert.strictEqual(result.pollUnsafe(), undefined);
        yield* running.intervene(AttemptChannel.Release.make(), noDelivery);
        assert.strictEqual((yield* Fiber.join(result)).message, "Pi session completed");
        assert.strictEqual(opens, 1);
      }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
    }).pipe(Effect.scoped),
  );

  it.effect("doesn't count a steer that Pi reads before a tool call that starts at once", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const emit = (event: PiSessionEvent) => {
        for (const listener of listeners) listener(event);
      };
      let endTurn: (() => void) | undefined;
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              // Pi starts the steer's message and then a tool call before `steer` returns, so the
              // forked read waits for the intervention to finish and runs after the tool started.
              steer: (text) => {
                emit({
                  type: "message_start",
                  message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
                });
                emit({
                  type: "tool_execution_start",
                  toolCallId: "call-1",
                  toolName: "bash",
                  args: { command: "pnpm test" },
                });
                return Promise.resolve("queued" as const);
              },
              prompt: () =>
                new Promise<void>((resolve) => {
                  endTurn = resolve;
                }),
            },
          }),
      });
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        const reads: Array<Option.Option<AttemptChannel.InterventionState>> = [];
        yield* running.intervene(
          AttemptChannel.Steer.make({ message: "Run the tests too." }),
          (delivered) =>
            Effect.sync(() => {
              reads.push(delivered);
            }),
        );
        for (let spin = 0; reads.length === 0 || endTurn === undefined; spin += 1) {
          if (spin > 1_000) return assert.fail("the read was never reported");
          yield* Effect.yieldNow;
        }
        endTurn?.();
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.isFalse(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  it.effect("restores whether a held idle Pi report answers the operator", () =>
    Effect.gen(function* () {
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: () => () => {},
              steer: () => Promise.resolve("handled" as const),
              prompt: () => new Promise<void>(() => {}),
            },
          }),
      });
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({
            ...childRequest,
            held: true,
            idle: Option.some("The tests need a database."),
            idleAnsweredOperator: true,
          }),
        );
        yield* running.intervene(AttemptChannel.Release.make(), noDelivery);
        return yield* running.result;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.strictEqual(result.message, "The tests need a database.");
      assert.isTrue(result.answeredOperator);
    }).pipe(Effect.scoped),
  );

  it.effect("records the prompt receipt once, after Pi saves a user message", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const trace: Array<string> = [];
      const publish = (event: PiSessionEvent) => {
        for (const listener of listeners) listener(event);
        // As Pi does, appends the message once its listeners return, before it yields.
        if (event.type === "message_end" && event.message.role === "user") trace.push("saved");
      };
      const task: PiMessage = { role: "user", content: childRequest.prompt, timestamp: 0 };
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => Promise.resolve("queued" as const),
              prompt: () => {
                publish({ type: "message_start", message: task });
                publish({ type: "message_end", message: task });
                publish({ type: "message_end", message: fauxAssistantMessage("Pi child done.") });
                publish({ type: "message_end", message: task });
                return Promise.resolve();
              },
            },
          }),
      });
      const result = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        return yield* running.result;
      }).pipe(
        Effect.scoped,
        Effect.provideService(ChildSessionJournal, {
          started: () => Effect.void,
          prompted: Effect.sync(() => {
            trace.push("prompted");
          }),
          continued: () => Effect.void,
          received: () => Effect.void,
          delivered: () => Effect.void,
        }),
        Effect.provide(piChildLayer.pipe(Layer.provideMerge(sdk))),
      );
      for (let spin = 0; spin < 100; spin += 1) yield* Effect.yieldNow;
      assert.strictEqual(result.message, "Pi child done.");
      assert.deepStrictEqual(trace, ["saved", "saved", "prompted"]);
    }),
  );

  it.effect("reads no operator message at the start of the task that the message repeats", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => Promise.resolve("queued" as const),
              prompt: () => new Promise<void>(() => {}),
            },
          }),
      });
      const echo = AttemptChannel.Steer.make({ message: childRequest.prompt });
      const reads: Array<string> = [];
      /** Starts a user message with the task's text, as Pi does when it reads an input. */
      const start = () => {
        const message: PiMessage = { role: "user", content: childRequest.prompt, timestamp: 0 };
        for (const listener of listeners) listener({ type: "message_start", message });
      };
      const readAtTask = yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        yield* running.intervene(echo, (delivered) =>
          Effect.sync(() => {
            reads.push(`${Option.isSome(delivered) ? "read" : "unread"} ${echo.id}`);
          }),
        );
        // The task that the session sent first starts after the operator's steer is queued.
        start();
        for (let spin = 0; spin < 100; spin += 1) yield* Effect.yieldNow;
        const readAtTask = [...reads];
        start();
        for (let spin = 0; reads.length === 0; spin += 1) {
          if (spin > 1_000) return assert.fail("the read was never reported");
          yield* Effect.yieldNow;
        }
        return readAtTask;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.deepStrictEqual(readAtTask, []);
      assert.deepStrictEqual(reads, [`read ${echo.id}`]);
    }),
  );

  it.effect("reads a steer that repeats a task that its turn never started", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const turns = yield* Queue.make<() => void>();
      const idle = yield* Queue.make<void>();
      const context = yield* Effect.context<never>();
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => Promise.resolve("queued" as const),
              prompt: () =>
                new Promise<void>((complete) => {
                  Effect.runForkWith(context)(Queue.offer(turns, complete));
                }),
            },
          }),
      });
      const echo = AttemptChannel.Steer.make({ message: childRequest.prompt });
      const reads: Array<string> = [];
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          ChildRequest.make({ ...childRequest, held: true }),
        );
        yield* Effect.forkScoped(
          running.events.pipe(
            Stream.runForEach((event) =>
              event._tag === "SessionIdle" ? Queue.offer(idle, undefined) : Effect.void,
            ),
          ),
        );
        // The task's turn ends before Pi starts the task's message.
        (yield* Queue.take(turns))();
        yield* Queue.take(idle);
        yield* running.intervene(
          AttemptChannel.OperatorMessage.make({ message: "Now fix the edge case" }),
          noDelivery,
        );
        yield* Queue.take(turns);
        yield* running.intervene(echo, (delivered) =>
          Effect.sync(() => {
            reads.push(`${Option.isSome(delivered) ? "read" : "unread"} ${echo.id}`);
          }),
        );
        const message: PiMessage = { role: "user", content: echo.message, timestamp: 0 };
        for (const listener of listeners) listener({ type: "message_start", message });
        for (let spin = 0; reads.length === 0; spin += 1) {
          if (spin > 1_000) return assert.fail("the read was never reported");
          yield* Effect.yieldNow;
        }
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.deepStrictEqual(reads, [`read ${echo.id}`]);
    }),
  );

  it.effect("reads no steer at the Pi message start of a bare steer with the same text", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => Promise.resolve("queued" as const),
              prompt: () => new Promise<void>(() => {}),
            },
          }),
      });
      const guidance = AttemptChannel.Steer.make({ message: "Run the tests." });
      const reads: Array<string> = [];
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        yield* running.intervene(guidance, (delivered) =>
          Effect.sync(() => {
            reads.push(Option.isSome(delivered) ? "read" : "unread");
          }),
        );
        yield* running.steer(operatorTurn(guidance));
        // Pi starts the bare steer's message only.
        const message: PiMessage = { role: "user", content: guidance.message, timestamp: 0 };
        for (const listener of listeners) listener({ type: "message_start", message });
        for (let spin = 0; spin < 100; spin += 1) yield* Effect.yieldNow;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.deepStrictEqual(reads, ["unread"]);
    }),
  );

  it.effect("reads a steer at the Pi message start after a bare steer with its text fails", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      let steers = 0;
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => {
                steers += 1;
                return steers === 1
                  ? Promise.reject(new Error("steer refused"))
                  : Promise.resolve("queued" as const);
              },
              prompt: () => new Promise<void>(() => {}),
            },
          }),
      });
      const guidance = AttemptChannel.Steer.make({ message: "Run the tests." });
      const reads: Array<string> = [];
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        yield* Effect.flip(running.steer(operatorTurn(guidance)));
        yield* running.intervene(guidance, (delivered) =>
          Effect.sync(() => {
            reads.push(Option.isSome(delivered) ? "read" : "unread");
          }),
        );
        const message: PiMessage = { role: "user", content: guidance.message, timestamp: 0 };
        for (const listener of listeners) listener({ type: "message_start", message });
        // A message that stays unread is reported when the scope closes.
        for (let spin = 0; spin < 1000 && reads.length === 0; spin += 1) yield* Effect.yieldNow;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.deepStrictEqual(reads, ["read"], "the failed steer has no record to claim");
    }),
  );

  it.effect("reports one read for a Pi message start that arrives twice", () =>
    Effect.gen(function* () {
      const listeners: Array<(event: PiSessionEvent) => void> = [];
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () =>
          Promise.resolve({
            _tag: "Started",
            harnessSession: Option.none(),
            model: childRequest.session.brain.model,
            pool: apiKeys.id,
            tools: childTools,
            session: {
              messages: [],
              dispose: () => {},
              abort: () => Promise.resolve(),
              subscribe: (listener) => {
                listeners.push(listener);
                return () => {};
              },
              steer: () => Promise.resolve("queued" as const),
              prompt: () => new Promise<void>(() => {}),
            },
          }),
      });
      const reads: Array<string> = [];
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        for (const action of [
          AttemptChannel.Steer.make({ message: "Run the tests." }),
          AttemptChannel.Steer.make({ message: "Run the tests." }),
        ])
          yield* running.intervene(action, (delivered) =>
            Effect.sync(() => {
              reads.push(`${Option.isSome(delivered) ? "read" : "unread"} ${action.id}`);
            }),
          );
        const message: PiMessage = {
          role: "user",
          content: [{ type: "text", text: "Run the tests." }],
          timestamp: 0,
        };
        for (const listener of listeners) {
          listener({ type: "message_start", message });
          listener({ type: "message_start", message });
        }
        for (let spin = 0; reads.length === 0; spin += 1) {
          if (spin > 1_000) return assert.fail("the read was never reported");
          yield* Effect.yieldNow;
        }
        for (let spin = 0; spin < 100; spin += 1) yield* Effect.yieldNow;
      }).pipe(Effect.scoped, Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      assert.lengthOf(reads, 2);
      assert.match(reads[0] ?? "", /^read /u);
      assert.match(reads[1] ?? "", /^unread /u);
    }),
  );

  it.effect.each([
    { pool: chatgptPlan.id, model: "openai-codex/gpt-5.6-sol" },
    { pool: apiKeys.id, model: "ollama/qwen3" },
  ] as const)("normalizes $pool events and controls", ({ pool, model }) => {
    let options: PiStartOptions | undefined;
    const listeners: Array<(event: PiSessionEvent) => void> = [];
    const publish = (event: PiSessionEvent) => {
      for (const listener of listeners) listener(event);
    };
    let prompt = "";
    let steer = "";
    let interrupted = false;
    const session: PiSession = {
      abort: () => {
        interrupted = true;
        return Promise.resolve();
      },
      dispose: () => undefined,
      messages: [],
      prompt: (value) => {
        prompt = value;
        // SDK events with no normalized form are logged and skipped; they must not enter the queue
        // or stop the bridge.
        publish({ type: "compaction_start", reason: "threshold" });
        publish({
          type: "message_end",
          message: {
            ...fauxAssistantMessage("Pi child done."),
            usage: {
              input: 10,
              output: 5,
              cacheRead: 20,
              cacheWrite: 2,
              totalTokens: 37,
              cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
            },
          },
        });
        return Promise.resolve();
      },
      steer: (value) => {
        steer = value;
        return Promise.resolve();
      },
      subscribe: (found) => {
        listeners.push(found);
        return () => undefined;
      },
    };
    const effectiveModel = ModelId.make(model);
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: (found) => {
        options = found;
        return Promise.resolve({
          _tag: "Started",
          harnessSession: Option.none(),
          model: effectiveModel,
          pool,
          session,
          tools: childTools,
        });
      },
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        yield* running.steer(taskTurn("Check the test output."));
        yield* running.interrupt;
        const [events, result] = yield* Effect.all([
          Stream.runCollect(running.events),
          running.result,
        ]);
        assert.strictEqual(result.message, "Pi child done.");
        assert.strictEqual(running.session.brain.model, effectiveModel);
        assert.strictEqual(sessionPool(running.session), pool);
        assert.deepStrictEqual(running.session.pool, Option.some(pool));
        assert.deepStrictEqual(
          running.session.endpoint,
          pool === apiKeys.id ? Option.some(model.split("/")[0]) : Option.none(),
        );
        const usage = events.find((event) => event._tag === "SessionTokensUpdated");
        assert(usage?._tag === "SessionTokensUpdated");
        assert.strictEqual(sessionPool(usage.session), pool);
        assert.strictEqual(usage.totalTokens, 17);
        assert.deepStrictEqual(usage.costUsd, Option.some(0.03));
        assert.strictEqual(prompt, childRequest.prompt);
        assert.strictEqual(steer, "Check the test output.");
        assert.strictEqual(interrupted, true);
        assert.deepStrictEqual(
          options?.extensions.map(({ name }) => name),
          ["usine-session-intervention"],
        );
        assert.strictEqual(options?.model, childRequest.session.brain.model);
        assert.deepStrictEqual(options?.environment, Option.some(childRequest.environment));
        assert.deepStrictEqual(
          events.map((event) => event._tag),
          [
            "SessionStarted",
            "SessionTokensUpdated",
            "ProviderAnswered",
            "TextOutput",
            "SessionFinished",
          ],
        );
      }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  it.effect("reports Pi's retries and recovery with context only for answers", () => {
    const listeners: Array<(event: PiSessionEvent) => void> = [];
    const publish = (event: PiSessionEvent) => {
      for (const listener of listeners) listener(event);
    };
    const end = (message: PiMessage) => publish({ type: "message_end", message });
    const retry = (attempt: number, errorMessage: string) => {
      publish({ type: "auto_retry_start", attempt, maxAttempts: 3, delayMs: 2_000, errorMessage });
    };
    const session: PiSession = {
      abort: () => Promise.resolve(),
      dispose: () => undefined,
      getContextUsage: () => ({ contextWindow: 32768 }),
      messages: [],
      prompt: () => {
        end(fauxAssistantMessage([], { stopReason: "aborted" }));
        retry(1, "terminated");
        const errorMessage = "429 Too Many Requests";
        end(fauxAssistantMessage([], { stopReason: "error", errorMessage }));
        retry(2, errorMessage);
        end(fauxAssistantMessage("Pi child done."));
        publish({ type: "auto_retry_end", success: true, attempt: 2 });
        end(fauxAssistantMessage("Pi child checked."));
        publish({ type: "agent_settled", aborted: false });
        // Retry numbering restarts at 1 on the next turn; a retry that Pi abandons has no recovery.
        end(fauxAssistantMessage([], { stopReason: "error", errorMessage: "terminated" }));
        retry(1, "terminated");
        publish({ type: "auto_retry_end", success: false, attempt: 1, finalError: "terminated" });
        publish({ type: "agent_settled", aborted: false });
        return Promise.resolve();
      },
      steer: () => Promise.resolve(),
      subscribe: (found) => {
        listeners.push(found);
        return () => undefined;
      },
    };
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: () =>
        Promise.resolve({
          _tag: "Started",
          harnessSession: Option.none(),
          model: childRequest.session.brain.model,
          pool: apiKeys.id,
          session,
          tools: childTools,
        }),
    });
    const warnings: Array<string> = [];
    const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(jsonKey(message));
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(childRequest);
        const [events] = yield* Effect.all([Stream.runCollect(running.events), running.result]);
        const context = Option.some(ContextUsage.make({ used: 0, window: 32768 }));
        assert.deepStrictEqual(
          events.flatMap((event) => (event._tag === "SessionTokensUpdated" ? [event.context] : [])),
          [Option.none(), Option.none(), context, context, Option.none()],
        );
        assert.deepStrictEqual(
          events
            .filter((event) => event._tag !== "SessionTokensUpdated")
            .map((event) =>
              event._tag === "TextOutput" ? `TextOutput: ${event.text}` : event._tag,
            ),
          [
            "SessionStarted",
            "ProviderRetrying",
            "ProviderRetrying",
            "ProviderAnswered",
            "TextOutput: Pi child done.",
            "ProviderRecovered",
            "TextOutput: Pi child checked.",
            "ProviderRetrying",
            "SessionFinished",
          ],
        );
        assert.deepStrictEqual(
          events.flatMap((event) =>
            event._tag === "ProviderRetrying" ? [[event.message, event.retries]] : [],
          ),
          [
            ["terminated", 1],
            ["429 Too Many Requests", 2],
            ["terminated", 1],
          ],
        );
        const recovered = events.find((event) => event._tag === "ProviderRecovered");
        assert(recovered?._tag === "ProviderRecovered");
        assert.strictEqual(recovered.retries, 2);
        const retries = warnings.filter((line) => line.includes("cannot reach its provider"));
        assert.lengthOf(retries, 3, "one warning per provider retry");
      }).pipe(
        Effect.provide(
          piChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(Logger.layer([logger]))),
        ),
      ),
    );
  });

  it.effect("refuses a remote host before starting the Pi SDK", () => {
    let started = false;
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: () => {
        started = true;
        return Promise.resolve({ _tag: "UnknownModel" });
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          (yield* ChildBackend).launch(
            ChildRequest.make({
              ...childRequest,
              host: RemoteShell.make({
                ssh: { command: "ssh", args: [] },
                sshEnvironment: {},
                destination: "worker.exe.xyz",
              }),
            }),
          ),
        );
        const matchesError = Schema.is(AgentResultError)(error);
        assert(matchesError);
        assert.include(error.message, "pi cannot run as coding-agent at ssh: lacks ssh");
        assert.strictEqual(toAttemptFailure(error)._tag, "AgentFailure");
        assert.strictEqual(started, false);
      }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  it.effect("surfaces an unknown configured child model as a typed failure", () => {
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: () => Promise.resolve({ _tag: "UnknownModel" }),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* ChildBackend;
        const error = yield* Effect.flip(backend.launch(childRequest));
        const matchesError = Schema.is(UnknownModelError)(error);
        assert(matchesError);
        assert.strictEqual(error.harness, "pi");
      }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  for (const [started, pool] of [
    [
      { _tag: "AuthenticationUnavailable", model: ModelId.make("openai-codex/gpt-5.6-sol") },
      chatgptPlan.id,
    ],
    [
      {
        _tag: "UnsupportedAuthentication",
        model: ModelId.make("github-copilot/gpt-5.6-sol"),
        authentication: { _tag: "OAuth", subscription: true },
      },
      apiKeys.id,
    ],
  ] as const) {
    it.effect(`rejects ${started.model} with ${started._tag}`, () => {
      const sdk = Layer.succeed(PiSdk)({
        complete: noCompletion,
        start: () => Promise.resolve(started),
      });
      return Effect.scoped(
        Effect.gen(function* () {
          const backend = yield* ChildBackend;
          const error = yield* Effect.flip(backend.launch(childRequest));
          const matchesError = Schema.is(PoolUnavailableError)(error);
          assert(matchesError);
          assert.strictEqual(error.pool, pool);
          assert.strictEqual(error.model, started.model);
        }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk)))),
      );
    });
  }

  it.effect("runs a child's bash commands with exactly its environment and nothing inherited", () =>
    Effect.gen(function* () {
      const directory = mkdtempSync(join(tmpdir(), "usine-pi-bash-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
      );
      const names = yield* environmentNames(
        environmentBashTool(directory, { PATH: "/usr/bin:/bin", USINE_ONLY: "yes" }),
      );
      assert(names.includes("USINE_ONLY"));
      assert.deepStrictEqual(names.filter(notShellSet(["PATH", "USINE_ONLY"])), []);
    }).pipe(Effect.scoped),
  );

  it.effect("gives a child Pi's default tools whatever the global defaultTools setting adds", () =>
    Effect.gen(function* () {
      const directory = mkdtempSync(join(tmpdir(), "usine-pi-tools-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
      );
      // The SDK test deliberately changes the host environment to verify tool isolation.
      // @effect-diagnostics-next-line processEnvInEffect:off
      process.env.USINE_ORCHESTRATOR_ONLY = "yes";
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          // The SDK test deliberately changes the host environment to verify tool isolation.
          // @effect-diagnostics-next-line processEnvInEffect:off
          delete process.env.USINE_ORCHESTRATOR_ONLY;
        }),
      );
      const start = (tools: Pick<CreateAgentSessionOptions, "customTools" | "tools">) =>
        Effect.acquireRelease(
          Effect.promise(() =>
            createAgentSession({
              ...tools,
              agentDir: directory,
              cwd: directory,
              sessionManager: SessionManager.inMemory(directory),
              settingsManager: SettingsManager.inMemory({
                defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
              }),
            }),
          ),
          ({ session }) => Effect.sync(() => session.dispose()),
        ).pipe(Effect.map(({ session }) => session));
      const unpinned = yield* start({});
      assert.includeMembers(unpinned.getActiveToolNames(), ["grep", "find", "ls"]);

      const child = yield* start(
        piSessionTools(
          directory,
          Option.some({ PATH: "/usr/bin:/bin", USINE_REQUEST_ONLY: "yes" }),
          "all",
          [],
          Option.none(),
        ),
      );
      assert.sameMembers(child.getActiveToolNames(), childTools);
      assert.sameMembers(
        child.getAllTools().map(({ name }) => name),
        childTools,
      );
      const bash = child.getToolDefinition("bash");
      assert(bash !== undefined);
      const names = yield* environmentNames(bash);
      assert(names.includes("USINE_REQUEST_ONLY"));
      assert.notInclude(names, "USINE_ORCHESTRATOR_ONLY");
      assert.deepStrictEqual(names.filter(notShellSet(["PATH", "USINE_REQUEST_ONLY"])), []);
    }).pipe(Effect.scoped),
  );

  it.effect("disposes a child session that resolves after launch interruption", () => {
    const delayed = delayedPiStart();
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: delayed.start,
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* ChildBackend;
        const launchFiber = yield* Effect.forkChild(backend.launch(childRequest));
        yield* Effect.promise(() => delayed.startCalled);
        const interruptFiber = yield* launchFiber.pipe(Fiber.interrupt, Effect.forkChild);
        yield* Effect.yieldNow;
        delayed.resolve({
          _tag: "Started",
          model: childRequest.session.brain.model,
          pool: apiKeys.id,
        });
        yield* Effect.promise(() => delayed.disposed);
        yield* Fiber.join(interruptFiber);
        assert.strictEqual(delayed.disposeCount(), 1);
      }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk)))),
    );
  });

  it.effect("reports a failed native reopen as interrupted", () => {
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: (options) => {
        assert.strictEqual(options.storage._tag, "Resume");
        return Promise.reject(new Error("Saved conversation unavailable"));
      },
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const error = yield* (yield* ChildBackend)
          .launch(
            ChildRequest.make({
              ...childRequest,
              resume: Option.some(
                HarnessSession.make({
                  id: HarnessSessionId.make("saved-pi"),
                  cwd: childRequest.cwd,
                }),
              ),
            }),
          )
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "SessionInterruptedError");
      }),
    ).pipe(Effect.provide(piChild.pipe(Layer.provide(sdk))));
  });

  it.effect("reports each restored message that a Pi recovery steer handles as read", () => {
    const restored = [
      AttemptChannel.OperatorMessage.make({ message: "Run the tests too." }),
      AttemptChannel.OperatorMessage.make({ message: "Check the lint." }),
    ];
    const deliveries: Array<string> = [];
    const steered: Array<string> = [];
    const sdk = Layer.succeed(PiSdk)({
      complete: noCompletion,
      start: () =>
        Promise.resolve({
          _tag: "Started",
          harnessSession: Option.none(),
          model: childRequest.session.brain.model,
          pool: apiKeys.id,
          tools: childTools,
          session: {
            messages: [],
            dispose: () => {},
            abort: () => Promise.resolve(),
            subscribe: () => () => {},
            steer: (message: string) => {
              steered.push(message);
              return Promise.resolve("handled" as const);
            },
            prompt: () => new Promise<void>(() => {}),
          },
        }),
    });
    return Effect.gen(function* () {
      yield* Effect.scoped(
        (yield* ChildBackend).launch(
          ChildRequest.make({
            ...childRequest,
            resume: Option.some(
              HarnessSession.make({ id: HarnessSessionId.make("saved-pi"), cwd: childRequest.cwd }),
            ),
            unread: restored.map(({ id, message }) => ({ id, message })),
          }),
        ),
      );
      // Reading a message removes it from the queue that recovery sends from.
      assert.deepStrictEqual(
        steered.filter((message) => restored.some((input) => input.message === message)),
        restored.map(({ message }) => message),
      );
      assert.deepStrictEqual(
        deliveries,
        restored.map(({ id }) => `read ${id}`),
      );
    }).pipe(
      Effect.provideService(ChildSessionJournal, {
        started: () => Effect.void,
        prompted: Effect.void,
        continued: () => Effect.void,
        received: () => Effect.void,
        delivered: (id, state) =>
          Effect.sync(() => {
            deliveries.push(`${Option.isSome(state) ? "read" : "unread"} ${id}`);
          }),
      }),
      Effect.provide(piChild.pipe(Layer.provide(sdk))),
    );
  });

  for (const scenario of [
    {
      name: "classifies HTTP 529 when the SDK does not recognize it as retryable",
      message: "HTTP 529",
      retry: {},
      responses: 1,
      outcome: "capacity",
    },
    {
      name: "classifies capacity after SDK retries are exhausted",
      message: "HTTP 529: overloaded_error",
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      responses: 2,
      outcome: "capacity",
    },
    {
      name: "finishes successfully when an SDK retry recovers from an overload",
      message: "HTTP 529: overloaded_error",
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      responses: 1,
      outcome: "success",
    },
  ]) {
    it.live(scenario.name, () =>
      Effect.gen(function* () {
        const directory = mkdtempSync(join(tmpdir(), "usine-pi-capacity-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(directory, { force: true, recursive: true })),
        );
        const faux = fauxProvider();
        faux.setResponses([
          ...Array.from({ length: scenario.responses }, () =>
            fauxAssistantMessage([], { stopReason: "error", errorMessage: scenario.message }),
          ),
          fauxAssistantMessage("Recovered"),
        ]);
        const modelRuntime = yield* Effect.promise(() =>
          ModelRuntime.create({
            authPath: join(directory, "auth.json"),
            modelsPath: null,
            refreshOnCreate: false,
          }),
        );
        modelRuntime.registerNativeProvider(faux.provider);
        const { session } = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createAgentSession({
              agentDir: directory,
              cwd: directory,
              model: faux.getModel(),
              modelRuntime,
              tools: [],
              sessionManager: SessionManager.inMemory(directory),
              settingsManager: SettingsManager.inMemory({ retry: scenario.retry }),
            }),
          ),
          ({ session }) => Effect.sync(() => session.dispose()),
        );
        const sdk = Layer.succeed(PiSdk)({
          complete: noCompletion,
          start: () =>
            Promise.resolve({
              _tag: "Started",
              harnessSession: Option.none(),
              model: ModelId.make(`${faux.provider.id}/${faux.getModel().id}`),
              pool: apiKeys.id,
              session,
              tools: [],
            }),
        });
        yield* Effect.gen(function* () {
          const running = yield* (yield* ChildBackend).launch(childRequest);
          if (scenario.outcome === "capacity") {
            const error = yield* Effect.flip(running.result);
            const matchesError = Schema.is(AgentCapacityError)(error);
            assert(matchesError);
            assert.strictEqual(error.message, scenario.message);
            assert.deepStrictEqual(error.sessionId, Option.some(childRequest.session.id));
          } else {
            const result = yield* running.result;
            assert.strictEqual(result.message, "Recovered");
          }
          assert.strictEqual(
            faux.state.callCount,
            scenario.responses + (scenario.outcome === "success" ? 1 : 0),
          );
        }).pipe(Effect.provide(piChild.pipe(Layer.provideMerge(sdk))));
      }).pipe(Effect.scoped),
    );
  }
});
