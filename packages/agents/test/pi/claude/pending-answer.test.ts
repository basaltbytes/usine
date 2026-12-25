import { assert, it } from "@effect/vitest";
import { Steer } from "@usine/core/attempt/channel";
import { Deferred, Effect, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ConversationFactory } from "../../../src/harness/conversation/conversation.ts";
import { ChildBackend } from "../../../src/runtime.ts";
import { noDelivery } from "../conversation/fixture.ts";
import { claudeChild, infoLines, openOutput, request } from "./fixture.ts";

const state = (state: "running" | "idle") => ({
  type: "system",
  subtype: "session_state_changed",
  state,
});
const tasks = (...ids: ReadonlyArray<string>) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash", description: id })),
});
const answered = (result: string) => ({
  type: "result",
  subtype: "success",
  result,
  queued_turn_count: 0,
});
const answeredWithWork = [
  state("running"),
  tasks("ci-watch"),
  answered("Waiting for CI"),
  state("idle"),
];

const waiting = (lines: ReadonlyArray<string>) =>
  lines.some((line) => line.includes("Session is waiting for its background work"));
/** The number of background task snapshots that the child logged. */
const snapshots = (lines: ReadonlyArray<string>) =>
  lines.filter((line) => line.includes("Session reported its background work")).length;

const turnlessNotification = {
  ...answered(""),
  num_turns: 0,
  origin: { kind: "task-notification" },
};

it.effect.each([
  { reported: "after the answer waits for the work", idle: true },
  { reported: "before Claude reports the answer's idle state", idle: false },
])("returns the answer when a notification runs no model turn $reported", ({ idle }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(answeredWithWork.slice(0, idle ? 4 : 3));
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const session = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(session.result);
      if (idle) while (!waiting(logs.lines)) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, [
        tasks(),
        state("running"),
        turnlessNotification,
        state("idle"),
      ]);
      while (!logs.lines.some((line) => line.includes("ended background work without a turn")))
        yield* Effect.yieldNow;
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("answers a steer that arrives between a turn's result and its idle state", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([
      state("running"),
      answered("First answer"),
      tasks(),
    ]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      // The snapshot follows the result, so the child has read the result.
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the answer waits for the idle state");
      yield* running.intervene(Steer.make({ message: "Also run the linter." }), noDelivery);
      yield* Queue.offerAll(output, [
        state("idle"),
        state("running"),
        { type: "assistant", message: { content: [{ type: "text", text: "Lint passed" }] } },
        answered("Lint passed"),
        state("idle"),
      ]);
      assert.strictEqual((yield* Fiber.join(result)).message, "Lint passed");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("answers a steer that is being sent when Claude reports its idle state", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([
      state("running"),
      answered("First answer"),
      tasks(),
    ]);
    const logs = infoLines();
    const idleRead = yield* Deferred.make<void>();
    const sending = yield* Deferred.make<void>();
    const finishing = yield* Deferred.make<void>();
    let readsIdle = false;
    const make = yield* ConversationFactory;
    /**
     * Starts the send once the child read the idle state, and completes it once the first answer
     * waits for the conversation's lock.
     */
    const factory: typeof make = (options) =>
      make({
        ...options,
        send: (...args) =>
          Deferred.succeed(sending, undefined).pipe(
            Effect.andThen(Deferred.await(finishing)),
            Effect.andThen(options.send(...args)),
          ),
      }).pipe(
        Effect.map((conversation) => ({
          ...conversation,
          observe: (signal: Parameters<typeof conversation.observe>[0]) =>
            conversation
              .observe(signal)
              .pipe(
                Effect.tap(() =>
                  readsIdle
                    ? Deferred.succeed(idleRead, undefined).pipe(
                        Effect.andThen(Deferred.await(sending)),
                      )
                    : Effect.void,
                ),
              ),
          finishUnlessUnread: (message: string, unread: Effect.Effect<number>) =>
            Deferred.succeed(finishing, undefined).pipe(
              Effect.andThen(conversation.finishUnlessUnread(message, unread)),
            ),
        })),
      );
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      readsIdle = true;
      yield* Queue.offer(output, state("idle"));
      yield* Deferred.await(idleRead);
      yield* running.intervene(Steer.make({ message: "Also run the linter." }), noDelivery);
      yield* Queue.offerAll(output, [answered("Lint passed"), state("idle")]);
      assert.strictEqual((yield* Fiber.join(result)).message, "Lint passed");
    }).pipe(
      Effect.provideService(ConversationFactory, factory),
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("reports a steer read on the turn after a notification without a turn", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([state("running")]);
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const events = yield* running.events.pipe(Stream.runCollect, Effect.forkChild);
      yield* running.intervene(Steer.make({ message: "Also run the linter." }), noDelivery);
      yield* Queue.offerAll(output, [
        turnlessNotification,
        { type: "assistant", message: { content: [{ type: "text", text: "Lint passed" }] } },
        answered("Lint passed"),
        state("idle"),
      ]);
      const tags = (yield* Fiber.join(events)).map(({ _tag }) => _tag);
      assert.deepStrictEqual(
        tags.filter((tag) => tag === "TextOutput" || tag === "OperatorMessageRead"),
        ["TextOutput", "OperatorMessageRead"],
      );
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
  }),
);
