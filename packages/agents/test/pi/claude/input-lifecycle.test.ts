import { assert, it } from "@effect/vitest";
import { Release, Steer } from "@usine/core/attempt/channel";
import { Duration, Effect, Fiber, Layer, Option, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { taskTurn } from "../../../src/harness/user-turn.ts";
import {
  answered,
  answeredWithWork,
  assistant,
  claudeChild,
  infoLines,
  openOutput,
  request,
  snapshots,
  state,
  tasks,
  waiting,
} from "./fixture.ts";

type Lifecycle = "queued" | "started" | "completed" | "cancelled";
/** Claude's report of the message `id`. */
const lifecycle = (id: string, state: Lifecycle) => ({
  type: "command_lifecycle",
  command_uuid: id,
  state,
});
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

/** Launches a child on `frames` and returns its controls, its input, and its events. */
const launched = (
  frames: Parameters<typeof openOutput>[0],
  fields: Partial<Parameters<typeof ChildRequest.make>[0]> = {},
) =>
  Effect.gen(function* () {
    const { inputs, output, sdk } = yield* openOutput(frames);
    const logs = infoLines();
    const context = yield* Layer.build(
      claudeChild.pipe(Layer.provideMerge(sdk), Layer.provideMerge(logs.layer)),
    );
    const running = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(ChildRequest.make({ ...request(), ...fields })),
    ).pipe(Effect.provide(context));
    const events = yield* running.events.pipe(Stream.runCollect, Effect.forkScoped);
    const result = yield* Effect.forkScoped(running.result);
    if (fields.idle === undefined) yield* Queue.take(inputs);
    const deliveries: Array<string> = [];
    /** Sends a steer and returns the ID that Claude reports it by. */
    const steer = (kind: "operator" | "bare", message = "Also run the linter.") =>
      Effect.gen(function* () {
        if (kind === "bare") yield* running.steer(taskTurn(message));
        else
          yield* running.intervene(Steer.make({ message }), (delivered) =>
            Effect.sync(() => {
              deliveries.push(Option.isSome(delivered) ? "read" : "unread");
            }),
          );
        const { uuid } = yield* Queue.take(inputs);
        assert.isDefined(uuid);
        return uuid;
      });
    /** Writes `frames`, and waits until the child handled them. */
    const write = (...frames: Parameters<typeof openOutput>[0]) =>
      Effect.gen(function* () {
        const before = snapshots(logs.lines);
        yield* Queue.offerAll(output, [...frames, tasks()]);
        while (snapshots(logs.lines) === before) yield* Effect.yieldNow;
      });
    const until = (condition: (lines: ReadonlyArray<string>) => boolean) =>
      Effect.gen(function* () {
        while (!condition(logs.lines)) yield* Effect.yieldNow;
      });
    return { running, output, result, steer, write, until, deliveries, events };
  });

const kinds = ["operator", "bare"] as const;

// Claude names a folded message only on the turn's result, so the missing result hides its read.
it.effect.each(kinds)(
  "fails a turn without a result that read the %s steer during a tool call",
  (kind) =>
    Effect.gen(function* () {
      const session = yield* launched([state("running"), toolCall, tasks()]);
      yield* session.until((lines) => snapshots(lines) === 1);
      const id = yield* session.steer(kind);
      yield* Queue.offerAll(session.output, [
        lifecycle(id, "queued"),
        toolResult,
        lifecycle(id, "started"),
        assistant("REPLAY_GUIDED"),
        lifecycle(id, "completed"),
        state("idle"),
      ]);
      const failure = yield* session.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(failure.message, "The agent session ended without an answer");
      assert.deepStrictEqual(session.deliveries, kind === "operator" ? ["read"] : []);
    }).pipe(Effect.scoped),
);

it.effect("answers a bare steer that Claude still queues after a turn without a result", () =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), toolCall, tasks()]);
    yield* session.until((lines) => snapshots(lines) === 1);
    const id = yield* session.steer("bare");
    yield* session.write(lifecycle(id, "queued"), toolResult, assistant("Done"), state("idle"));
    assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
    yield* session.write(
      state("running"),
      lifecycle(id, "started"),
      assistant("Lint passed"),
      { ...answered("Lint passed"), user_message_uuids: [id] },
      state("idle"),
    );
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Lint passed");
  }).pipe(Effect.scoped),
);

it.effect.each(
  kinds.flatMap((kind) => (["before", "after"] as const).map((cancelled) => ({ kind, cancelled }))),
)(
  "returns the waiting answer when Claude cancels the $kind steer $cancelled the grace period ends",
  ({ kind, cancelled }) =>
    Effect.gen(function* () {
      const session = yield* launched(answeredWithWork);
      yield* session.until(waiting);
      yield* session.write();
      const id = yield* session.steer(kind);
      yield* session.write(lifecycle(id, "queued"));
      if (cancelled === "after") {
        yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
        assert.isUndefined(session.result.pollUnsafe(), "the steer's turn replaces the answer");
      }
      yield* Queue.offer(session.output, lifecycle(id, "cancelled"));
      yield* session.until((lines) =>
        lines.some((line) => line.includes("requested a turn ended without a model turn")),
      );
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.strictEqual((yield* Fiber.join(session.result)).message, "Waiting for CI");
      return session.deliveries;
    }).pipe(
      Effect.scoped,
      Effect.map((deliveries) =>
        assert.deepStrictEqual(deliveries, kind === "operator" ? ["unread"] : []),
      ),
    ),
);

it.effect("waits for a second steer when Claude cancels the first", () =>
  Effect.gen(function* () {
    const session = yield* launched(answeredWithWork);
    yield* session.until(waiting);
    yield* session.write();
    const first = yield* session.steer("operator");
    const second = yield* session.steer("bare", "Check the logs.");
    yield* session.write(lifecycle(first, "queued"), lifecycle(second, "queued"));
    yield* session.write(lifecycle(first, "cancelled"), state("idle"));
    yield* TestClock.adjust("1 day");
    assert.isUndefined(session.result.pollUnsafe(), "the second steer starts a turn");
    yield* session.write(lifecycle(second, "cancelled"));
    yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Waiting for CI");
  }).pipe(Effect.scoped),
);

it.effect("restores a waiting answer that a turn reported for a cancelled steer dropped", () =>
  Effect.gen(function* () {
    const session = yield* launched(answeredWithWork);
    yield* session.until(waiting);
    yield* session.write();
    const id = yield* session.steer("bare");
    yield* session.write(state("running"), lifecycle(id, "cancelled"));
    yield* TestClock.adjust("1 day");
    assert.isUndefined(session.result.pollUnsafe(), "the reported turn can still answer");
    yield* session.write(state("idle"));
    yield* TestClock.adjust(Duration.subtract(BACKGROUND_TURN_GRACE, Duration.seconds(1)));
    assert.isUndefined(session.result.pollUnsafe(), "the answer waits for another turn");
    yield* TestClock.adjust("1 second");
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Waiting for CI");
  }).pipe(Effect.scoped),
);

// The steer is sent before Claude's idle state, so the session holds the answer back for its turn.
it.effect.each([
  { result: answered("Done"), queued: "after the result", answer: Option.some("Done") },
  {
    result: { ...answered("Done"), queued_turn_count: 1 },
    queued: "before the result",
    answer: Option.some("Done"),
  },
  {
    result: { ...answered(""), queued_turn_count: 1 },
    queued: "before an empty result",
    answer: Option.none<string>(),
  },
])(
  "settles a turn when Claude cancels the steer that it queued $queued",
  ({ result, queued, answer }) =>
    Effect.gen(function* () {
      const session = yield* launched([state("running"), assistant("Done"), tasks()]);
      yield* session.until((lines) => snapshots(lines) === 1);
      if (queued === "after the result") yield* session.write(result);
      const id = yield* session.steer("operator");
      if (queued === "after the result") yield* session.write(lifecycle(id, "queued"));
      else yield* session.write(lifecycle(id, "queued"), result);
      yield* session.write(state("idle"));
      assert.isUndefined(session.result.pollUnsafe(), "the queued steer starts a turn");
      yield* Queue.offer(session.output, lifecycle(id, "cancelled"));
      const settled = yield* session.result.pipe(Fiber.join, Effect.result);
      assert.strictEqual(
        settled._tag === "Success" ? settled.success.message : settled.failure.message,
        Option.getOrElse(answer, () => "The agent session ended without an answer"),
      );
      assert.deepStrictEqual(session.deliveries, ["unread"]);
    }).pipe(Effect.scoped),
);

it.effect("returns a released idle report once Claude cancels the steers that replaced it", () =>
  Effect.gen(function* () {
    const session = yield* launched([], { held: true, idle: Option.some("Done") });
    const first = yield* session.steer("operator");
    const second = yield* session.steer("bare");
    yield* session.write(lifecycle(first, "queued"), lifecycle(second, "queued"));
    yield* session.running.intervene(Release.make(), () => Effect.void);
    yield* session.write(lifecycle(first, "cancelled"));
    assert.isUndefined(session.result.pollUnsafe(), "the second steer starts a turn");
    yield* Queue.offer(session.output, lifecycle(second, "cancelled"));
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Done");
  }).pipe(Effect.scoped),
);

// Older Claude Code versions report no running state, so the model's answer shows the turn.
it.effect("keeps a turn that runs when Claude cancels another steer", () =>
  Effect.gen(function* () {
    const session = yield* launched([state("running"), answered("Old"), tasks()]);
    yield* session.until((lines) => snapshots(lines) === 1);
    const first = yield* session.steer("operator");
    yield* session.write(state("idle"), assistant("Checking"));
    const second = yield* session.steer("operator");
    yield* session.write(lifecycle(first, "completed"), lifecycle(second, "cancelled"));
    assert.isUndefined(session.result.pollUnsafe(), "the first steer's turn runs");
    yield* Queue.offerAll(session.output, [answered("Lint passed"), state("idle")]);
    assert.strictEqual((yield* Fiber.join(session.result)).message, "Lint passed");
  }).pipe(Effect.scoped),
);

it.effect.each(kinds)(
  "returns the answer to the %s steer when a Release arrives during its turn",
  (kind) =>
    Effect.gen(function* () {
      const session = yield* launched(
        [state("running"), answered("Old answer"), state("idle"), tasks()],
        { held: true },
      );
      yield* session.until((lines) => snapshots(lines) === 1);
      yield* session.steer(kind);
      yield* session.write(state("running"), assistant("Checking"));
      yield* session.running.intervene(Release.make(), () => Effect.void);
      assert.isUndefined(session.result.pollUnsafe(), "the turn replaces the idle report");
      yield* Queue.offerAll(session.output, [answered("Lint passed"), state("idle")]);
      assert.strictEqual((yield* Fiber.join(session.result)).message, "Lint passed");
      const tags = (yield* Fiber.join(session.events)).map(({ _tag }) => _tag);
      const supervised = tags.filter((tag) =>
        ["SessionIdle", "SessionResumed", "OperatorMessageRead"].includes(tag),
      );
      assert.deepStrictEqual(supervised, [
        "SessionIdle",
        "SessionResumed",
        ...(kind === "operator" ? ["OperatorMessageRead"] : []),
      ]);
    }).pipe(Effect.scoped),
);
