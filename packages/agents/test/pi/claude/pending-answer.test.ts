import { assert, it } from "@effect/vitest";
import { Steer } from "@usine/core/attempt/channel";
import { Deferred, Duration, Effect, Fiber, Layer, Option, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ConversationFactory } from "../../../src/harness/conversation/conversation.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { noDelivery } from "../conversation/fixture.ts";
import {
  answered,
  answeredWithWork,
  assistant,
  claudeChild,
  goesOn,
  infoLines,
  lifecycle,
  openOutput,
  request,
  snapshots,
  state,
  tasks,
  turnlessNotification,
  waiting,
} from "./fixture.ts";

/** An assistant message that Claude Code writes itself, without a model turn. */
const synthetic = {
  type: "assistant",
  message: { model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] },
};
/** A background subagent's tool call, which is no turn of the session. */
const subagentCall = {
  type: "assistant",
  parent_tool_use_id: "agent-1",
  message: {
    model: "claude-sonnet-4-6",
    content: [{ type: "tool_use", id: "read-1", name: "Read", input: {} }],
  },
};

it.effect.each([
  { reported: "after the answer waits for the work", idle: true },
  { reported: "before Claude reports the answer's idle state", idle: false },
])("returns the answer when a notification runs no model turn $reported", ({ idle }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(answeredWithWork.slice(0, idle ? 5 : 4));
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

it.effect.each([
  { order: "after the work ended", ended: [tasks(), state("running")] },
  { order: "before the work ended", ended: [state("running"), tasks()] },
])("returns the answer when a turn reported $order goes idle without a result", ({ ended }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(answeredWithWork);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const session = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(session.result);
      while (!waiting(logs.lines)) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, [...ended, state("idle"), tasks()]);
      while (snapshots(logs.lines) < 3) yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the answer waits for another turn");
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
    const { inputs, output, sdk } = yield* openOutput([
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
      yield* goesOn(inputs, output);
      assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect.each([
  { arrives: "while Claude's result is applied", namedOn: "result" },
  { arrives: "while Claude's result waits for an earlier message", namedOn: "assistant" },
])("answers a steer that is accepted $arrives", ({ namedOn }) =>
  Effect.gen(function* () {
    const { inputs, output, query, sdk } = yield* openOutput([state("running")]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      const reading = yield* Deferred.make<void>();
      const read = yield* Deferred.make<void>();
      const first = Steer.make({ message: "Check the logs." });
      // The read report of the first steer holds the conversation's lock.
      yield* running.intervene(first, () =>
        Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(read))),
      );
      const assistant = {
        type: "assistant",
        message: { content: [{ type: "text", text: "First answer" }] },
      };
      const named = { user_message_uuids: [first.id] };
      const frames =
        namedOn === "assistant"
          ? [{ ...assistant, ...named }, answered("First answer")]
          : [assistant, { ...answered("First answer"), ...named }];
      yield* Queue.offerAll(output, frames);
      yield* Deferred.await(reading);
      // The child asks for a message after the login event, the running state, and both frames.
      while (query.reads < 5) yield* Effect.promise(() => Promise.resolve());
      let secondRead = false;
      const second = yield* running
        .intervene(Steer.make({ message: "Also run the linter." }), (delivery) =>
          Effect.sync(() => {
            secondRead = Option.isSome(delivery);
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(read, undefined);
      assert.isTrue((yield* Fiber.join(second)).queued);
      yield* Queue.offerAll(output, [state("idle"), tasks()]);
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      assert.isFalse(secondRead, "the first answer's result can't read the second steer");
      yield* Queue.offerAll(output, [
        state("running"),
        { type: "assistant", message: { content: [{ type: "text", text: "Lint passed" }] } },
        answered("Lint passed"),
        state("idle"),
      ]);
      yield* goesOn(inputs, output);
      assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
      assert.isTrue(secondRead);
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("answers a steer that is being sent when Claude reports its idle state", () =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput([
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
          settle: (turn: Parameters<typeof conversation.settle>[0]) =>
            Deferred.succeed(finishing, undefined).pipe(Effect.andThen(conversation.settle(turn))),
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
      yield* goesOn(inputs, output);
      assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    }).pipe(
      Effect.provideService(ConversationFactory, factory),
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("reports a steer read on the turn after a notification without a turn", () =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput([state("running")]);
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
      yield* goesOn(inputs, output);
      const tags = (yield* Fiber.join(events)).map(({ _tag }) => _tag);
      assert.deepStrictEqual(
        tags.filter((tag) => tag === "TextOutput" || tag === "OperatorMessageRead"),
        ["TextOutput", "OperatorMessageRead", "TextOutput"],
      );
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
  }),
);

it.effect.each([
  { sent: "is accepted", max: Option.none<number>(), answer: "Task done" },
  { sent: "is accepted under a wait limit", max: Option.some(6), answer: "Waiting for CI" },
])("answers a steer that $sent before the grace period ends", ({ max, answer }) =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput([...answeredWithWork, tasks()]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        ChildRequest.make({ ...request(), maxBackgroundWaitMinutes: max }),
      );
      const result = yield* Effect.forkChild(running.result);
      while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.subtract(BACKGROUND_TURN_GRACE, Duration.seconds(1)));
      yield* running.intervene(Steer.make({ message: "Also run the linter." }), noDelivery);
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(result.pollUnsafe(), "the steer's turn replaces the answer");
      if (Option.isSome(max)) yield* TestClock.adjust("1 minute");
      else {
        yield* Queue.offerAll(output, [
          state("running"),
          assistant("Lint passed"),
          answered("Lint passed"),
          state("idle"),
        ]);
        yield* goesOn(inputs, output);
      }
      assert.strictEqual((yield* Fiber.join(result)).message, answer);
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect.each([
  {
    frames: "Claude Code's own message and a notification without a turn",
    before: answeredWithWork,
    after: [tasks(), state("running"), synthetic, turnlessNotification, state("idle"), tasks()],
  },
  {
    frames: "Claude Code's own message and no result",
    before: answeredWithWork,
    after: [tasks(), state("running"), synthetic, state("idle"), tasks()],
  },
  {
    frames: "Claude Code's own message before the answer's idle state",
    before: answeredWithWork.slice(0, 4),
    after: [synthetic, turnlessNotification, state("idle"), tasks(), tasks()],
  },
  {
    frames: "a subagent's tool call before the answer's idle state",
    before: answeredWithWork.slice(0, 4),
    after: [subagentCall, state("idle"), tasks(), tasks()],
  },
  {
    frames: "a subagent's tool call while the answer waits",
    before: answeredWithWork,
    after: [subagentCall, state("idle"), tasks(), tasks()],
  },
])("returns the waiting answer after $frames", ({ before, after }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(before);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      if (before === answeredWithWork) while (!waiting(logs.lines)) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, after);
      while (snapshots(logs.lines) < 3) yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the answer waits for another turn");
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("fails a session whose turn answered and went idle without a result", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(answeredWithWork);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      while (!waiting(logs.lines)) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, [
        tasks(),
        state("running"),
        assistant("CI failed; fixing it."),
        state("idle"),
      ]);
      const failure = yield* Effect.flip(running.result);
      assert.strictEqual(failure._tag, "AgentResultError");
      assert.strictEqual(failure.message, "The agent session ended without an answer");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect.each([
  { steer: "a steer that Claude hasn't read", sentFirst: true },
  { steer: "a steer sent after the turn's last message", sentFirst: false },
])("answers $steer after a turn that goes idle without a result", ({ sentFirst }) =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput([state("running")]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      const steer = running.intervene(Steer.make({ message: "Also run the linter." }), noDelivery);
      if (sentFirst) yield* steer;
      yield* Queue.offerAll(output, [assistant("Checking the logs."), tasks()]);
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      if (!sentFirst) yield* steer;
      yield* Queue.offerAll(output, [
        state("idle"),
        state("running"),
        assistant("Lint passed"),
        answered("Lint passed"),
        state("idle"),
      ]);
      yield* goesOn(inputs, output);
      assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect.each([
  { when: "is cancelled before the grace period ends", last: "cancelled", passed: false },
  { when: "is cancelled after the grace period ended", last: "cancelled", passed: true },
  { when: "completes without a turn", last: "completed", passed: true },
] as const)("returns the waiting answer once the last pending steer $when", ({ last, passed }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([...answeredWithWork, tasks()]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
      const deliveries: Array<string> = [];
      const steers = ["lint", "logs"].map((message) => Steer.make({ message }));
      for (const steer of steers)
        yield* running.intervene(steer, (delivery) =>
          Effect.sync(() => {
            deliveries.push(`${steer.message} ${Option.isSome(delivery) ? "read" : "unread"}`);
          }),
        );
      const [first, second] = steers;
      assert(first !== undefined && second !== undefined);
      yield* Queue.offerAll(output, [lifecycle(first.id, "cancelled"), state("idle"), tasks()]);
      while (snapshots(logs.lines) < 3) yield* Effect.yieldNow;
      if (passed) yield* TestClock.adjust("1 day");
      assert.isUndefined(result.pollUnsafe(), "the second steer starts a turn");
      yield* Queue.offerAll(output, [lifecycle(second.id, last), state("idle"), tasks()]);
      while (snapshots(logs.lines) < 4) yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the answer waits for another turn");
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
      assert.deepStrictEqual(
        deliveries,
        last === "cancelled" ? ["lint unread", "logs unread"] : ["lint unread"],
      );
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect.each([
  { when: "is cancelled before the idle state", end: "cancelled", idleFirst: false },
  { when: "is cancelled after the idle state", end: "cancelled", idleFirst: true },
  { when: "completes without a turn", end: "completed", idleFirst: true },
] as const)("returns a turn's answer when the steer sent after it $when", ({ end, idleFirst }) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([state("running"), answered("Done"), tasks()]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      const steer = Steer.make({ message: "Also run the linter." });
      yield* running.intervene(steer, noDelivery);
      yield* Queue.offerAll(output, [
        idleFirst ? state("idle") : lifecycle(steer.id, end),
        tasks(),
      ]);
      while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
      assert.isUndefined(result.pollUnsafe(), "the session waits for the steer or the idle state");
      yield* Queue.offer(output, idleFirst ? lifecycle(steer.id, end) : state("idle"));
      assert.strictEqual((yield* Fiber.join(result)).message, "Done");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect(
  "returns an answer whose folded steer Claude reports completed after its idle state",
  () =>
    Effect.gen(function* () {
      const { output, sdk } = yield* openOutput([state("running"), assistant("Checking"), tasks()]);
      const logs = infoLines();
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(request());
        while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
        const steer = Steer.make({ message: "Also run the linter." });
        yield* running.intervene(steer, noDelivery);
        const earlier = "0b7c1d52-6a3e-4c55-9f0e-2f6f3f0a9d11";
        yield* Queue.offerAll(output, [
          lifecycle(steer.id, "queued"),
          { ...answered("Done"), user_message_uuids: [earlier] },
          state("idle"),
          lifecycle(steer.id, "completed"),
          tasks(),
        ]);
        assert.strictEqual((yield* running.result).message, "Done");
      }).pipe(
        Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
        Effect.scoped,
      );
    }),
);

/** Launches a child whose answer waits for background work, with a steer that Claude hasn't read. */
const steeredWait = (frames: ReadonlyArray<ReturnType<typeof tasks>>) =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([...answeredWithWork, ...frames]);
    const logs = infoLines();
    const context = yield* Layer.build(
      claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
    );
    const running = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(request()),
    ).pipe(Effect.provide(context));
    const result = yield* Effect.forkScoped(running.result);
    while (!waiting(logs.lines) || snapshots(logs.lines) < 1 + frames.length)
      yield* Effect.yieldNow;
    const steer = Steer.make({ message: "Also run the linter." });
    yield* running.intervene(steer, noDelivery);
    /** Ends the steer without a turn, and waits until the session goes back to its answer. */
    const withdraw = (...reports: ReadonlyArray<Parameters<typeof lifecycle>[1]>) =>
      Effect.gen(function* () {
        yield* Queue.offerAll(
          output,
          reports.map((report) => lifecycle(steer.id, report)),
        );
        while (!logs.lines.some((line) => line.includes("No requested or reported turn follows")))
          yield* Effect.yieldNow;
      });
    return { output, logs, result, withdraw };
  });

it.effect.each([
  { end: "cancels", reports: ["cancelled"] },
  { end: "starts and completes", reports: ["queued", "started", "completed"] },
] as const)(
  "returns the waiting answer without another report once Claude $end the steer after the grace period",
  ({ reports }) =>
    Effect.gen(function* () {
      const { result, withdraw } = yield* steeredWait([tasks()]);
      yield* TestClock.adjust("1 day");
      yield* withdraw(...reports);
      assert.isUndefined(result.pollUnsafe(), "the grace period starts again");
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
    }).pipe(Effect.scoped),
);

it.effect("keeps waiting for background work that runs when Claude cancels the steer", () =>
  Effect.gen(function* () {
    const { output, logs, result, withdraw } = yield* steeredWait([]);
    yield* withdraw("cancelled");
    yield* TestClock.adjust("1 day");
    assert.isUndefined(result.pollUnsafe(), "the work still runs");
    yield* Queue.offer(output, tasks());
    while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
    yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
    assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
  }).pipe(Effect.scoped),
);

it.effect("counts the grace period from the end of the steer that outlasted the work", () =>
  Effect.gen(function* () {
    const { output, logs, result, withdraw } = yield* steeredWait([]);
    yield* Queue.offer(output, tasks());
    while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
    const beforeGrace = Duration.subtract(BACKGROUND_TURN_GRACE, Duration.seconds(1));
    yield* TestClock.adjust(beforeGrace);
    yield* withdraw("cancelled");
    yield* TestClock.adjust(beforeGrace);
    assert.isUndefined(result.pollUnsafe(), "the steer ended less than a grace period ago");
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
  }).pipe(Effect.scoped),
);

it.effect("answers a turn that only its assistant message shows, after a grace period", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput([...answeredWithWork, tasks()]);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, [assistant("CI failed; fixing it."), tasks()]);
      while (snapshots(logs.lines) < 3) yield* Effect.yieldNow;
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.isUndefined(result.pollUnsafe(), "the turn runs");
      yield* Queue.offerAll(output, [answered("CI fixed"), state("idle")]);
      assert.strictEqual((yield* Fiber.join(result)).message, "CI fixed");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("returns the waiting answer after a notification without a turn or an idle state", () =>
  Effect.gen(function* () {
    const { output, sdk } = yield* openOutput(answeredWithWork);
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      while (!waiting(logs.lines)) yield* Effect.yieldNow;
      yield* Queue.offerAll(output, [tasks(), state("running"), turnlessNotification, tasks()]);
      while (snapshots(logs.lines) < 3) yield* Effect.yieldNow;
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(result)).message, "Waiting for CI");
    }).pipe(
      Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer))),
      Effect.scoped,
    );
  }),
);

it.effect("gives a result's queued turn to the steer sent before it, not to a later one", () =>
  Effect.gen(function* () {
    const { output, query, sdk } = yield* openOutput([state("running")]);
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(request());
      const result = yield* Effect.forkChild(running.result);
      const reading = yield* Deferred.make<void>();
      const read = yield* Deferred.make<void>();
      const [first, queued, later] = ["Check the logs.", "Run the linter.", "Push."].map(
        (message) => Steer.make({ message }),
      );
      assert(first !== undefined && queued !== undefined && later !== undefined);
      // The read report of the first steer holds the conversation's lock.
      yield* running.intervene(first, () =>
        Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(read))),
      );
      yield* running.intervene(queued, noDelivery);
      yield* Queue.offerAll(output, [
        { ...assistant("Logs checked"), user_message_uuids: [first.id] },
        { ...answered("Logs checked"), queued_turn_count: 1 },
      ]);
      yield* Deferred.await(reading);
      // The child asks for a message after the login event, the running state, and both frames.
      while (query.reads < 5) yield* Effect.promise(() => Promise.resolve());
      const sending = yield* running
        .intervene(later, noDelivery)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(read, undefined);
      yield* Fiber.join(sending);
      yield* Queue.offerAll(output, [
        state("idle"),
        state("running"),
        {
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            content: [{ type: "tool_use", id: "lint", name: "Bash", input: { command: "lint" } }],
          },
        },
        {
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "lint", content: "ok" }] },
        },
        assistant("Lint passed"),
        { ...answered("Lint passed"), user_message_uuids: [queued.id] },
        lifecycle(later.id, "cancelled"),
        state("idle"),
      ]);
      const { message, answeredOperator } = yield* Fiber.join(result);
      assert.strictEqual(message, "Lint passed");
      assert.isFalse(answeredOperator, "the steer started the turn, before its tool call");
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk))), Effect.scoped);
  }),
);
