import { assert, it } from "@effect/vitest";
import { Interrupt, Release, Steer } from "@usine/core/attempt/channel";
import { Effect, Fiber, Layer, Option, Queue, Result } from "effect";
import { TestClock } from "effect/testing";
import { CONTINUATION_MESSAGE } from "../../../src/harness/continuation.ts";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ChildBackend, ChildRequest, type OnDelivery } from "../../../src/runtime.ts";
import { noDelivery } from "../conversation/fixture.ts";
import {
  answered,
  answeredWithWork,
  assistant,
  claudeChild,
  goesOn,
  infoLines,
  inputOf,
  lifecycle,
  openOutput,
  request,
  snapshots,
  state,
  tasks,
  turnDriver,
  turnlessNotification,
  waiting,
} from "./fixture.ts";

const toolCall = {
  type: "assistant",
  message: {
    model: "claude-sonnet-4-6",
    content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "ls" } }],
  },
};
const toolResult = {
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "ok" }] },
};

/** Launches a child on `frames`, and returns its controls and result. */
const launched = (
  frames: Parameters<typeof openOutput>[0],
  held = false,
  maxBackgroundWaitMinutes = Option.none<number>(),
) =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput(frames);
    const logs = infoLines();
    const context = yield* Layer.build(
      claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
    );
    const running = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(ChildRequest.make({ ...request(), held, maxBackgroundWaitMinutes })),
    ).pipe(Effect.provide(context));
    const result = yield* Effect.forkScoped(running.result);
    /** Waits until Claude gets `message`, and returns the UUID that Claude reports it by. */
    const taken = (message: string) =>
      Effect.gen(function* () {
        const uuid = yield* inputOf(inputs, message);
        assert(uuid !== undefined);
        return uuid;
      });
    /** Sends an operator steer, and returns the UUID that Claude reports it by. */
    const steer = (message: string, onDelivery: OnDelivery = noDelivery) =>
      Effect.gen(function* () {
        yield* running.intervene(Steer.make({ message }), onDelivery);
        return yield* taken(message);
      });
    /** Sends a steer that also ends the Hold, as the apps do for a held session. */
    const releasingSteer = (message: string) =>
      Effect.gen(function* () {
        yield* running.intervene(Steer.make({ message, release: true }), noDelivery);
        return yield* taken(message);
      });
    const until = (condition: (lines: ReadonlyArray<string>) => boolean) =>
      Effect.gen(function* () {
        while (!condition(logs.lines)) yield* Effect.yieldNow;
      });
    /** Writes `frames`, and waits until the child handled them. */
    const write = (...frames: Parameters<typeof openOutput>[0]) =>
      Effect.gen(function* () {
        const before = snapshots(logs.lines);
        yield* Queue.offerAll(output, [...frames, tasks()]);
        yield* until((lines) => snapshots(lines) > before);
      });
    return {
      running,
      output,
      result,
      steer,
      releasingSteer,
      taken,
      until,
      write,
      goesOn: goesOn(inputs, output),
    };
  });

/** Launches a child that runs a tool. */
const inTool = Effect.gen(function* () {
  const session = yield* launched([state("running"), toolCall, tasks()]);
  yield* session.until((lines) => snapshots(lines) === 1);
  return session;
});

it.effect.each([
  {
    report: "before the turn's last answer",
    frames: (queued: ReturnType<typeof lifecycle>) => [queued, assistant("Done"), state("idle")],
  },
  {
    report: "after the turn's last answer",
    frames: (queued: ReturnType<typeof lifecycle>) => [assistant("Done"), queued, state("idle")],
  },
  {
    report: "after the idle state",
    frames: (queued: ReturnType<typeof lifecycle>) => [assistant("Done"), state("idle"), queued],
  },
])("answers a steer that Claude reports queued $report, without a result", ({ frames }) =>
  Effect.gen(function* () {
    const session = yield* inTool;
    yield* session.write(toolResult);
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(...frames(lifecycle(id, "queued")));
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offerAll(session.output, [
      state("running"),
      lifecycle(id, "started"),
      assistant("Lint passed"),
      { ...answered("Lint passed"), user_message_uuids: [id] },
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

// The frames of `fixtures/replay/cancelled-input/claude.json`, without the turn's result.
it.effect.each([
  {
    end: "completes before the idle state",
    frames: (id: string) => [
      lifecycle(id, "started"),
      assistant("Done"),
      lifecycle(id, "completed"),
      state("idle"),
    ],
  },
  {
    end: "completes after the idle state",
    frames: (id: string) => [
      lifecycle(id, "started"),
      assistant("Done"),
      state("idle"),
      lifecycle(id, "completed"),
    ],
  },
  {
    end: "never completes",
    frames: (id: string) => [lifecycle(id, "started"), assistant("Done"), state("idle")],
  },
  {
    end: "is cancelled",
    frames: (id: string) => [assistant("Done"), lifecycle(id, "cancelled"), state("idle")],
  },
])("fails a turn without a result whose steer, sent during a tool, $end", ({ frames }) =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const id = yield* session.steer("Also run the linter.");
    yield* Queue.offerAll(session.output, [lifecycle(id, "queued"), toolResult, ...frames(id)]);
    const failure = yield* session.result.pipe(Fiber.join, Effect.flip);
    assert.strictEqual(failure.message, "The agent session ended without an answer");
  }).pipe(Effect.scoped),
);

it.effect.each(["cancelled", "completed"] as const)(
  "fails an idle turn without a result once Claude reports its last queued steer %s",
  (end) =>
    Effect.gen(function* () {
      const session = yield* inTool;
      const first = yield* session.steer("Also run the linter.");
      const second = yield* session.steer("Check the logs.");
      yield* session.write(
        lifecycle(first, "queued"),
        toolResult,
        assistant("Done"),
        lifecycle(second, "queued"),
        state("idle"),
        lifecycle(first, end),
      );
      assert.isUndefined(session.result.pollUnsafe(), "the second steer starts a turn");
      yield* Queue.offer(session.output, lifecycle(second, end));
      const failure = yield* session.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(failure.message, "The agent session ended without an answer");
    }).pipe(Effect.scoped),
);

it.effect.each([
  {
    turn: "of ended background work when Claude cancels the queued steers",
    frames: (first: string, second: string) => [
      state("running"),
      lifecycle(first, "cancelled"),
      lifecycle(second, "cancelled"),
    ],
    answer: "Lint passed",
  },
  {
    turn: "of a steer when Claude cancels another",
    frames: (first: string, second: string) => [
      lifecycle(first, "started"),
      lifecycle(second, "cancelled"),
    ],
    answer: "Task done",
  },
])("answers the turn $turn after a turn without a result", ({ frames, answer }) =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const first = yield* session.steer("Also run the linter.");
    const second = yield* session.steer("Check the logs.");
    yield* session.write(
      lifecycle(first, "queued"),
      lifecycle(second, "queued"),
      toolResult,
      assistant("Done"),
      state("idle"),
    );
    yield* session.write(...frames(first, second));
    assert.isUndefined(session.result.pollUnsafe(), "the next turn runs");
    yield* Queue.offerAll(session.output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    if (answer === "Task done") yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, answer);
  }).pipe(Effect.scoped),
);

it.effect.each(
  (["cancelled", "completed"] as const).flatMap((end) =>
    (["before", "after"] as const).map((released) => ({ end, released })),
  ),
)(
  "returns the kept answer on a Release $released Claude reports the steer $end",
  ({ end, released }) =>
    Effect.gen(function* () {
      const session = yield* launched(answeredWithWork, true);
      yield* session.until(waiting);
      yield* session.write();
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      yield* session.until((lines) =>
        lines.some((line) => line.includes("Hold or pause keeps its answer until a Release")),
      );
      const id = yield* session.steer("Also run the linter.");
      yield* session.write(lifecycle(id, "queued"));
      const release = session.running.intervene(Release.make(), noDelivery);
      if (released === "before") {
        yield* release;
        yield* session.write(state("idle"));
        assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
        yield* Queue.offer(session.output, lifecycle(id, end));
      } else {
        yield* session.write(lifecycle(id, end), state("idle"));
        assert.isUndefined(session.result.pollUnsafe(), "the Hold keeps the answer");
        yield* release;
      }
      assert.strictEqual((yield* Fiber.join(session.result)).message, "Waiting for CI");
    }).pipe(Effect.scoped),
);

/** Launches a child that answered "Built" and waits idle for the operator. */
const idleAnswer = (supervision: "held" | "paused") =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), tasks()], supervision === "held");
    const driver = yield* turnDriver(session.running, () => session.output);
    yield* session.until((lines) => snapshots(lines) === 1);
    if (supervision === "paused") yield* session.running.intervene(Interrupt.make(), noDelivery);
    yield* Queue.offerAll(session.output, [assistant("Built"), answered("Built"), state("idle")]);
    yield* driver.until("SessionIdle");
    return { ...session, driver };
  });

it.effect.each(
  (["cancelled", "completed"] as const).flatMap((end) => [
    { end, idle: false },
    { end, idle: true },
  ]),
)("reports the held answer again when its steer is $end without a turn", ({ end, idle }) =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("held");
    const deliveries: Array<boolean> = [];
    const id = yield* session.steer("Also run the linter.", (delivered) =>
      Effect.sync(() => deliveries.push(Option.isSome(delivered))),
    );
    yield* session.driver.until("SessionResumed");
    yield* session.write(lifecycle(id, "queued"));
    // Claude can also report a turn that it ends before the model answers.
    if (idle) yield* session.write(state("running"), lifecycle(id, end), state("idle"));
    else yield* session.write(lifecycle(id, end));
    yield* session.driver.until("SessionIdle");
    assert.isUndefined(session.result.pollUnsafe(), "the Hold keeps the session open");
    // Only a cancellation says that no turn read the message.
    assert.deepStrictEqual(deliveries, end === "cancelled" ? [false] : []);
    yield* session.running.intervene(Release.make(), noDelivery);
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Built");
  }).pipe(Effect.scoped),
);

it.effect("returns the held answer when Claude cancels the steer after a Release", () =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("held");
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(lifecycle(id, "queued"));
    yield* session.running.intervene(Release.make(), noDelivery);
    yield* session.write();
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offer(session.output, lifecycle(id, "cancelled"));
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Built");
  }).pipe(Effect.scoped),
);

it.effect("pauses the session again when Claude cancels the steer that resumed it", () =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("paused");
    const id = yield* session.steer("Also run the linter.");
    yield* session.driver.until("SessionResumed");
    yield* session.write(lifecycle(id, "queued"), lifecycle(id, "cancelled"));
    yield* session.driver.until("SessionIdle");
    assert.isUndefined(session.result.pollUnsafe(), "the pause keeps the session open");
    const next = yield* session.steer("Run the linter now.");
    yield* Queue.offerAll(session.output, [
      lifecycle(next, "queued"),
      state("running"),
      lifecycle(next, "started"),
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

// Catches a reply that ends the session because the message after it got no turn, and a continuation
// in place of an answer whose wait limit passed or that the operator released.
it.effect.each([
  { kept: "after the work ended, under a pause", goesOn: true },
  { kept: "after its wait limit passed, under a pause", goesOn: false },
  { kept: "after the work ended, under a Hold that a Release ends", goesOn: false },
])("ends a reply kept $kept when Claude cancels the next steer", ({ kept, goesOn }) =>
  Effect.gen(function* () {
    const limit = kept.includes("limit");
    const held = kept.includes("Hold");
    const session = yield* launched(
      [state("running"), tasks("ci-watch")],
      held,
      limit ? Option.some(1) : Option.none(),
    );
    const question = yield* session.steer("Is CI green?");
    yield* Queue.offerAll(session.output, [
      assistant("Not yet"),
      { ...answered("Not yet"), user_message_uuids: [question] },
      state("idle"),
    ]);
    yield* session.until(waiting);
    if (!held) yield* session.running.intervene(Interrupt.make(), noDelivery);
    if (limit) yield* TestClock.adjust("1 minute");
    else {
      yield* session.write();
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
    }
    yield* session.until((lines) =>
      lines.some((line) => line.includes("Hold or pause keeps its answer until a Release")),
    );
    const next = yield* session.steer("Also run the linter.");
    if (held) yield* session.running.intervene(Release.make(), noDelivery);
    yield* Queue.offerAll(session.output, [
      lifecycle(next, "queued"),
      lifecycle(next, "cancelled"),
      state("idle"),
    ]);
    if (goesOn) yield* session.goesOn;
    const { message } = yield* Fiber.join(session.result);
    assert.strictEqual(message, goesOn ? "Task done" : "Not yet");
  }).pipe(Effect.scoped),
);

/** Launches a held child that answered the steer "Is CI green?" with "Not yet", while CI runs. */
const heldReply = (answer: "idle" | "kept") =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), tasks("ci-watch")], true);
    const driver = yield* turnDriver(session.running, () => session.output);
    const question = yield* session.steer("Is CI green?");
    if (answer === "idle") yield* session.write();
    yield* Queue.offerAll(session.output, [
      assistant("Not yet"),
      { ...answered("Not yet"), user_message_uuids: [question] },
      state("idle"),
    ]);
    if (answer === "idle") yield* driver.until("SessionIdle");
    else {
      yield* session.until(waiting);
      yield* session.write();
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      yield* session.until((lines) =>
        lines.some((line) => line.includes("Hold or pause keeps its answer until a Release")),
      );
    }
    return { ...session, driver };
  });

// Catches a run that ends with the earlier answer because Claude dropped the message from the box.
it.effect.each([
  { last: "idle report", held: idleAnswer("held"), message: "Built", reply: false },
  { last: "idle reply", held: heldReply("idle"), message: "Not yet", reply: true },
  { last: "kept reply", held: heldReply("kept"), message: "Not yet", reply: true },
])(
  "waits for the operator with the $last when Claude cancels the steer that ended the Hold",
  ({ held, message, reply }) =>
    Effect.gen(function* () {
      const session = yield* held;
      const first = yield* session.releasingSteer("Also run the linter.");
      yield* Queue.offerAll(session.output, [
        lifecycle(first, "queued"),
        lifecycle(first, "cancelled"),
        state("idle"),
      ]);
      yield* session.driver.until("SessionIdle");
      const next = yield* session.steer("Run the linter now.");
      yield* Queue.offerAll(session.output, [
        lifecycle(next, "queued"),
        lifecycle(next, "cancelled"),
        state("idle"),
      ]);
      yield* session.driver.until("SessionIdle");
      yield* session.running.intervene(Release.make(), noDelivery);
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, message);
      assert.strictEqual(result.answeredOperator, reply);
    }).pipe(Effect.scoped),
);

it.effect("returns the held answer on a Release after the steer that ended the Hold", () =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("held");
    const id = yield* session.releasingSteer("Also run the linter.");
    yield* session.running.intervene(Release.make(), noDelivery);
    yield* session.write(lifecycle(id, "queued"));
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offer(session.output, lifecycle(id, "cancelled"));
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Built");
  }).pipe(Effect.scoped),
);

// Catches a run that hangs, or ends with the reply, because Claude dropped the input that goes on
// with the task.
it.effect.each([
  { ends: "cancels it", frames: (id: string) => [lifecycle(id, "cancelled")] },
  {
    ends: "starts it without a turn",
    frames: (id: string) => [lifecycle(id, "started"), state("running"), state("idle")],
  },
])("waits for the operator after a reply when Claude $ends", ({ frames }) =>
  Effect.gen(function* () {
    const session = yield* launched([state("running")]);
    const driver = yield* turnDriver(session.running, () => session.output);
    const question = yield* session.steer("Why?");
    yield* Queue.offerAll(session.output, [
      assistant("Because"),
      { ...answered("Because"), user_message_uuids: [question] },
      state("idle"),
    ]);
    const own = yield* session.taken(CONTINUATION_MESSAGE);
    // Claude reports idle again before it starts the turn of the input that it queued.
    yield* session.write(lifecycle(own, "queued"), state("idle"));
    assert.notInclude(driver.taken, "SessionIdle", "the queued input starts a turn");
    yield* Queue.offerAll(session.output, frames(own));
    yield* driver.until("SessionIdle");
    assert.isUndefined(session.result.pollUnsafe(), "the reply isn't the report");
    const next = yield* session.steer("Go on.");
    yield* driver.until("SessionResumed");
    yield* Queue.offerAll(session.output, [
      state("running"),
      lifecycle(next, "started"),
      toolCall,
      toolResult,
      answered("Pushed"),
      state("idle"),
    ]);
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Pushed");
  }).pipe(Effect.scoped),
);

it.effect("returns the answer of a steer's turn when a Release arrives during that turn", () =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("held");
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(state("running"), lifecycle(id, "started"), assistant("Linting"));
    yield* session.running.intervene(Release.make(), noDelivery);
    yield* session.write();
    assert.isUndefined(session.result.pollUnsafe(), "the steer's turn runs");
    yield* Queue.offerAll(session.output, [answered("Lint passed"), state("idle")]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { answer: "Built", settles: "returns the last result" },
  { answer: "", settles: "fails an empty result" },
])("$settles once Claude cancels the turn that it queued", ({ answer }) =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(
      lifecycle(id, "queued"),
      toolResult,
      assistant("Built"),
      { ...answered(answer), queued_turn_count: 1 },
      state("idle"),
    );
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offer(session.output, lifecycle(id, "cancelled"));
    const result = yield* session.result.pipe(Fiber.join, Effect.result);
    assert.deepStrictEqual(
      Result.match(result, {
        onSuccess: ({ message }) => message,
        onFailure: ({ message }) => message,
      }),
      answer === "" ? "The agent session ended without an answer" : answer,
    );
  }).pipe(Effect.scoped),
);

it.effect("answers a counted turn after Claude completes the message of the turn before it", () =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const id = yield* session.steer("Also run the linter.");
    // The count covers a message that this session didn't send.
    yield* session.write(
      toolResult,
      assistant("Built"),
      { ...answered("Built"), user_message_uuids: [id], queued_turn_count: 1 },
      lifecycle(id, "completed"),
      state("idle"),
    );
    assert.isUndefined(session.result.pollUnsafe(), "the other message's turn is still queued");
    yield* Queue.offerAll(session.output, [
      state("running"),
      assistant("Logs checked"),
      answered("Logs checked"),
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("answers a counted turn after Claude completes a message that it never queued", () =>
  Effect.gen(function* () {
    const session = yield* launched([
      state("running"),
      assistant("Built"),
      { ...answered("Built"), queued_turn_count: 1 },
      state("idle"),
    ]);
    yield* session.write(lifecycle(Steer.make({ message: "Build it" }).id, "completed"));
    assert.isUndefined(session.result.pollUnsafe(), "the counted turn is still queued");
    yield* Queue.offerAll(session.output, [
      state("running"),
      assistant("Logs checked"),
      answered("Logs checked"),
      state("idle"),
    ]);
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Logs checked");
  }).pipe(Effect.scoped),
);

it.effect("answers a steer that Claude queues after a result that names another steer", () =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const first = yield* session.steer("Check the logs.");
    const second = yield* session.steer("Also run the linter.");
    yield* session.write(
      toolResult,
      assistant("Logs checked"),
      { ...answered("Logs checked"), user_message_uuids: [first] },
      lifecycle(second, "queued"),
      state("idle"),
    );
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offerAll(session.output, [
      state("running"),
      assistant("Lint passed"),
      { ...answered("Lint passed"), user_message_uuids: [second] },
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("returns the last result when Claude starts and completes a steer without a turn", () =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), assistant("Built"), answered("Built")]);
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(lifecycle(id, "queued"), state("idle"), lifecycle(id, "started"));
    assert.isUndefined(session.result.pollUnsafe(), "the started steer can still get a turn");
    yield* Queue.offer(session.output, lifecycle(id, "completed"));
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Built");
  }).pipe(Effect.scoped),
);

it.effect.each(
  (["cancelled", "completed"] as const).flatMap((end) => [
    {
      order: `a notification without a turn, then reports the steer ${end}`,
      frames: (id: string) => [turnlessNotification, lifecycle(id, end)],
    },
    {
      order: `a started report and a notification without a turn, then reports the steer ${end}`,
      frames: (id: string) => [lifecycle(id, "started"), turnlessNotification, lifecycle(id, end)],
    },
    {
      order: `the steer ${end}, then a notification without a turn`,
      frames: (id: string) => [lifecycle(id, end), turnlessNotification],
    },
  ]),
)("returns the last result when Claude sends $order, and no idle state", ({ frames }) =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), assistant("Built"), answered("Built")]);
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(lifecycle(id, "queued"), state("idle"), state("running"));
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* Queue.offerAll(session.output, frames(id));
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Built");
  }).pipe(Effect.scoped),
);

it.effect("answers a turn that a notification without a turn interrupts", () =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const id = yield* session.steer("Also run the linter.");
    yield* session.write(
      lifecycle(id, "queued"),
      lifecycle(id, "started"),
      turnlessNotification,
      lifecycle(id, "completed"),
    );
    assert.isUndefined(session.result.pollUnsafe(), "the tool still runs");
    yield* Queue.offerAll(session.output, [
      toolResult,
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("answers a started steer after a notification without a turn", () =>
  Effect.gen(function* () {
    const session = yield* idleAnswer("held");
    const id = yield* session.steer("Also run the linter.");
    yield* session.running.intervene(Release.make(), noDelivery);
    yield* session.write(state("running"), lifecycle(id, "started"), turnlessNotification);
    assert.isUndefined(session.result.pollUnsafe(), "the steer's turn runs");
    yield* Queue.offerAll(session.output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* session.goesOn;
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Task done");
  }).pipe(Effect.scoped),
);
