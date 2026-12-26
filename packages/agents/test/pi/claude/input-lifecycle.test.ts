import { assert, it } from "@effect/vitest";
import { Release } from "@usine/core/attempt/channel";
import { Effect, Fiber, Layer, Queue } from "effect";
import { TestClock } from "effect/testing";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { taskTurn } from "../../../src/harness/user-turn.ts";
import { noDelivery } from "../conversation/fixture.ts";
import {
  answered,
  answeredWithWork,
  assistant,
  claudeChild,
  infoLines,
  lifecycle,
  openOutput,
  request,
  snapshots,
  state,
  tasks,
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
const launched = (frames: Parameters<typeof openOutput>[0], held = false) =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput(frames);
    const logs = infoLines();
    const context = yield* Layer.build(
      claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
    );
    const running = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(ChildRequest.make({ ...request(), held })),
    ).pipe(Effect.provide(context));
    const result = yield* Effect.forkScoped(running.result);
    yield* Queue.take(inputs);
    /** Sends a bare steer and returns the ID that Claude reports it by. */
    const steer = (message: string) =>
      Effect.gen(function* () {
        yield* running.steer(taskTurn(message));
        const { uuid } = yield* Queue.take(inputs);
        assert(uuid !== undefined);
        return uuid;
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
    return { running, output, result, steer, until, write };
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
])("answers a bare steer that Claude reports queued $report, without a result", ({ frames }) =>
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
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Lint passed");
  }).pipe(Effect.scoped),
);

it.effect("fails a turn without a result that read the bare steer during a tool call", () =>
  Effect.gen(function* () {
    const session = yield* inTool;
    const id = yield* session.steer("Also run the linter.");
    yield* Queue.offerAll(session.output, [
      lifecycle(id, "queued"),
      toolResult,
      lifecycle(id, "started"),
      assistant("Done"),
      state("idle"),
    ]);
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
  },
  {
    turn: "of a steer when Claude cancels another",
    frames: (first: string, second: string) => [
      lifecycle(first, "started"),
      lifecycle(second, "cancelled"),
    ],
  },
])("answers the turn $turn after a turn without a result", ({ frames }) =>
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
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Lint passed");
  }).pipe(Effect.scoped),
);

it.effect.each(
  (["cancelled", "completed"] as const).flatMap((end) =>
    (["before", "after"] as const).map((released) => ({ end, released })),
  ),
)(
  "returns the kept answer on a Release $released Claude reports the bare steer $end",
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
