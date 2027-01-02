import { assert } from "@effect/vitest";
import {
  OperatorMessage,
  Interrupt,
  Release,
  Steer,
  type InterventionState,
} from "@usine/core/attempt/channel";
import type { AgentSessionEvent, HarnessSession } from "@usine/core/agent/session";
import { Effect, Fiber, FileSystem, Option, Queue, Result, Schema, Stream } from "effect";
import {
  AgentCapacityError,
  ChildBackend,
  ChildRequest,
  SessionOperationError,
} from "../../src/runtime.ts";
import { ChildProcessLost } from "../../src/child-host/process.ts";
import { ConversationFactory } from "../../src/harness/conversation/conversation.ts";
import { CONTINUATION_TURN } from "../../src/harness/user-turn.ts";
import { answerOwnTurn, endBackgroundWork, holdSend } from "./waiting.ts";
import type { SessionScenario } from "./transcript.ts";

export const waitScript = `const fs = require('node:fs');
fs.writeFileSync('started', 'ready');
const timer = setInterval(() => {
  if (fs.existsSync('release')) { clearInterval(timer); process.exit(0); }
}, 25);
setTimeout(() => process.exit(1), 120000).unref();
`;
export const waitingPrompt =
  "Run exactly `node wait.cjs` with your command tool and wait for it to finish. " +
  "Then reply with exactly REPLAY_DONE. The test controls the command. Do not use any other tools.";
const guidance = "Change the final reply to exactly REPLAY_GUIDED. Do not use any more tools.";

/**
 * Starts the waiting task, stops the session while its command runs, as an orchestrator restart
 * does, and reopens the saved conversation, which continues to the final reply.
 */
const restart = (base: ChildRequest) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const backend = yield* ChildBackend;
    yield* fs.writeFileString(`${base.cwd}/wait.cjs`, waitScript);
    const request = ChildRequest.make({ ...base, prompt: waitingPrompt });
    const reference = yield* Effect.scoped(
      Effect.gen(function* () {
        const running = yield* backend.launch(request);
        const events = yield* Queue.unbounded<AgentSessionEvent>();
        yield* running.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        let saved = Option.none<HarnessSession>();
        for (;;) {
          const event = yield* Queue.take(events);
          if (event._tag === "SessionStarted") saved = event.harnessSession;
          if (event._tag === "ToolStarted") break;
        }
        assert(Option.isSome(saved), "the session saves its conversation before the first turn");
        return saved.value;
      }),
    ).pipe(Effect.timeout("90 seconds"));
    yield* fs.writeFileString(`${base.cwd}/release`, "ready");
    const resumed = yield* backend.launch(
      ChildRequest.make({ ...request, resume: Option.some(reference) }),
    );
    const collected = yield* resumed.events.pipe(Stream.runCollect, Effect.forkScoped);
    const result = yield* resumed.result.pipe(Effect.timeout("90 seconds"));
    const events = yield* Fiber.join(collected);
    assert.include(result.message, "REPLAY_DONE");
    const started = events[0];
    assert(started?._tag === "SessionStarted");
    assert.deepStrictEqual(
      Option.map(started.harnessSession, ({ id }) => id),
      Option.some(reference.id),
      "the session reopens the saved conversation",
    );
    assert.strictEqual(events.at(-1)?._tag, "SessionFinished");
    return [...events];
  });

export const runScenario = (
  scenario: SessionScenario,
  base: ChildRequest,
  controls?: {
    readonly drop: Effect.Effect<void>;
    readonly boundary: Effect.Effect<void>;
    readonly toolReady: Effect.Effect<void>;
    readonly releaseCommand: Effect.Effect<void>;
    readonly sessionReleased: Effect.Effect<void>;
    readonly nativeReceipts?: boolean;
  },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const backend = yield* ChildBackend;
      const control = controls ?? {
        drop: Effect.void,
        boundary: Effect.void,
        toolReady: Effect.void,
        releaseCommand: fs.writeFileString(`${base.cwd}/release`, "ready").pipe(Effect.orDie),
        sessionReleased: Effect.void,
      };
      if (scenario === "restart") return yield* restart(base);
      const background = scenario === "background-ends-while-waiting";
      const usesTool = scenario !== "simple" && !background;
      const ownTurn =
        scenario === "steer" || scenario === "cancelled-input"
          ? yield* answerOwnTurn("REPLAY_GUIDED, and the task is done")
          : undefined;
      const duringSend =
        scenario === "interrupt-during-send"
          ? yield* holdSend
          : scenario === "cancelled-input" && ownTurn !== undefined
            ? yield* holdSend.pipe(Effect.provideService(ConversationFactory, ownTurn.factory))
            : undefined;
      if (usesTool) yield* fs.writeFileString(`${base.cwd}/wait.cjs`, waitScript);
      const request = usesTool
        ? ChildRequest.make({ ...base, prompt: waitingPrompt })
        : background
          ? ChildRequest.make({ ...base, maxBackgroundWaitMinutes: Option.some(10) })
          : base;
      if (scenario === "early-exit") {
        const failure = yield* backend.launch(base).pipe(Effect.flip);
        assert(Schema.is(SessionOperationError)(failure), "early exit is a transport failure");
        assert(Schema.is(ChildProcessLost)(failure.cause), "the failure keeps the lost process");
        assert.strictEqual(failure.cause.exitCode, 7);
        assert.include(failure.cause.stderrTail, "replayed early exit");
        return [];
      }
      const factory = background
        ? yield* endBackgroundWork
        : (duringSend?.factory ?? ownTurn?.factory);
      const launch = backend.launch(request);
      const running = yield* factory === undefined
        ? launch
        : launch.pipe(Effect.provideService(ConversationFactory, factory));
      const events: Array<AgentSessionEvent> = [];
      const pending = yield* Queue.unbounded<AgentSessionEvent>();
      const collected = yield* running.events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(Effect.andThen(Queue.offer(pending, event))),
        ),
        Effect.forkScoped,
      );
      const until = (tag: AgentSessionEvent["_tag"]) =>
        Effect.gen(function* () {
          for (;;) {
            const event = yield* Queue.take(pending);
            if (event._tag === tag) return event;
          }
        }).pipe(Effect.timeout("90 seconds"));
      const releaseCommand = control.releaseCommand;
      if (usesTool) yield* until("ToolStarted");
      if (scenario === "transport-loss") yield* control.drop;
      if (scenario === "steer")
        yield* running.intervene(Steer.make({ message: guidance }), () => Effect.void);
      if (scenario === "cancelled-input") {
        assert(duringSend !== undefined);
        yield* duringSend.intervene(running, guidance, scenario);
      }
      if (
        scenario === "queued-message" ||
        scenario === "hold-release" ||
        scenario === "pause-idle"
      ) {
        const delivery = yield* Queue.unbounded<Option.Option<InterventionState>>();
        const state = yield* running.intervene(
          OperatorMessage.make({ message: guidance }),
          (taken) => Queue.offer(delivery, taken).pipe(Effect.asVoid),
        );
        assert(state.held);
        assert(state.queued);
        yield* releaseCommand;
        yield* until("SessionIdle");
        if (controls?.nativeReceipts !== false) {
          const delivered = yield* Queue.take(delivery);
          assert(Option.isSome(delivered));
          assert(delivered.value.held);
          assert(!delivered.value.queued);
        } else {
          const reports = yield* Queue.clear(delivery);
          assert.deepStrictEqual(reports, [], "legacy traffic contains no native receipts");
        }
        assert(!events.some((event) => event._tag === "SessionFinished"));
        if (scenario === "pause-idle") {
          const paused = yield* running.intervene(Interrupt.make(), () => Effect.void);
          assert(paused.paused && paused.held);
          const released = yield* running.intervene(Release.make(), () => Effect.void);
          assert(released.paused && !released.held);
        }
        if (scenario === "hold-release" || scenario === "pause-idle") {
          const second = yield* running.intervene(
            OperatorMessage.make({
              message: "Reply with exactly REPLAY_SECOND. Do not use tools.",
            }),
            (taken) => Queue.offer(delivery, taken).pipe(Effect.asVoid),
          );
          assert(!second.paused && second.held);
          yield* until("SessionResumed");
          yield* until("SessionIdle");
          // A harness that starts the turn with the message reads it at once, with no later receipt.
          if (second.queued) {
            const delivered = yield* Queue.take(delivery);
            assert(Option.isSome(delivered));
            assert(delivered.value.held);
            assert(!delivered.value.queued);
          } else {
            const receipts = yield* Queue.clear(delivery);
            assert.deepStrictEqual(receipts, []);
          }
        }
        yield* running.intervene(Release.make(), () => Effect.void);
        yield* control.sessionReleased;
      } else if (scenario === "interrupt-guidance" || scenario === "interrupt-during-send") {
        yield* control.toolReady;
        if (scenario === "interrupt-during-send") {
          assert(duringSend !== undefined);
          yield* duringSend.intervene(running, "Keep waiting for the command.", scenario);
        } else yield* running.intervene(Interrupt.make(), () => Effect.void);
        yield* releaseCommand;
        const harness = base.session.brain.harness;
        // Claude Code and Pi hold the turn at their next tool or model boundary; Codex ends it.
        if (harness === "claude") yield* control.boundary;
        else if (harness === "pi") yield* until("ToolFinished");
        else yield* until("SessionIdle");
        yield* running.intervene(OperatorMessage.make({ message: guidance }), () => Effect.void);
        yield* until("SessionResumed");
        yield* until("SessionIdle");
        if (harness === "pi") {
          // Pi's pause gate holds the model request after the interrupted tool, so no text
          // arrives until the guidance resumes the session.
          const resumed = events.findIndex((event) => event._tag === "SessionResumed");
          const text = events.findIndex((event) => event._tag === "TextOutput");
          assert.isAbove(text, resumed, "Pi writes no text before the guidance resumes it");
        }
        yield* running.intervene(Release.make(), () => Effect.void);
        yield* control.sessionReleased;
      } else if (usesTool) {
        yield* releaseCommand;
      }
      const result = yield* running.result.pipe(Effect.timeout("90 seconds"));
      yield* Fiber.join(collected);
      const expected =
        scenario === "hold-release" || scenario === "pause-idle"
          ? "REPLAY_SECOND"
          : !usesTool || scenario === "transport-loss"
            ? "REPLAY_DONE"
            : "REPLAY_GUIDED";
      if (ownTurn !== undefined)
        assert.deepStrictEqual(
          ownTurn.inputs,
          [CONTINUATION_TURN],
          "the reply to the steer starts one more turn",
        );
      if (background) {
        const work = events.filter((event) => event._tag === "BackgroundWorkUpdated");
        assert.deepEqual(
          work.slice(-2).map(({ work }) => Option.map(work, (tasks) => tasks.length)),
          [Option.some(1), Option.some(0)],
        );
        const finished = events.at(-1);
        assert(finished?._tag === "SessionFinished" && !finished.backgroundWaitLimitPassed);
      }
      assert.include(result.message, expected);
      assert.strictEqual(events[0]?._tag, "SessionStarted");
      assert.lengthOf(
        events.filter((event) => event._tag === "SessionStarted"),
        1,
      );
      assert.strictEqual(events.at(-1)?._tag, "SessionFinished");
      assert(events.some((event) => event._tag === "TextOutput" && event.text.includes(expected)));
      assert.lengthOf(
        events.filter((event) => event._tag === "ProviderAnswered"),
        1,
        "the session reports the provider's first answer once",
      );
      if (scenario === "interrupt-guidance") {
        yield* fs.remove(`${base.cwd}/release`);
        const interrupted = yield* backend.launch(request);
        const started = yield* Queue.unbounded<void>();
        const output: Array<AgentSessionEvent> = [];
        const draining = yield* interrupted.events.pipe(
          Stream.runForEach((event) => {
            output.push(event);
            return event._tag === "ToolStarted" ? Queue.offer(started, undefined) : Effect.void;
          }),
          Effect.result,
          Effect.forkScoped,
        );
        yield* Queue.take(started);
        yield* interrupted.interrupt;
        const outcome = yield* interrupted.result.pipe(Effect.result, Effect.timeout("30 seconds"));
        const stream = yield* Fiber.join(draining);
        assert.strictEqual(stream._tag, outcome._tag);
        if (Result.isFailure(outcome)) assert.strictEqual(outcome.failure._tag, "AgentResultError");
        else assert.notInclude(outcome.success.message, "REPLAY_DONE");
        assert(
          !output.some(
            (event) => event._tag === "TextOutput" && event.text.includes("REPLAY_DONE"),
          ),
        );
      }
      return events;
    }),
  );

/**
 * Runs the usage-limit scenario: the provider refuses the first request because the plan or key
 * reached its usage limit. Returns the capacity refusal that ends the session.
 */
export const runUsageLimit = (request: ChildRequest) =>
  Effect.scoped(
    Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request);
      const events: Array<AgentSessionEvent> = [];
      const collected = yield* running.events.pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event))),
        Effect.result,
        Effect.forkScoped,
      );
      const failure = yield* running.result.pipe(Effect.flip, Effect.timeout("30 seconds"));
      yield* Fiber.join(collected);
      assert(Schema.is(AgentCapacityError)(failure), `a usage limit is a capacity refusal`);
      assert.deepStrictEqual(failure.sessionId, Option.some(request.session.id));
      assert.strictEqual(events[0]?._tag, "SessionStarted");
      assert(!events.some((event) => event._tag === "SessionFinished"));
      assert(
        !events.some((event) => event._tag === "ProviderAnswered"),
        "a usage-limit refusal is no answer from the provider",
      );
      return failure;
    }),
  );
