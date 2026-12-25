// @module-tag timing
import { assert, it } from "@effect/vitest";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { OperatorMessage, Release, Steer } from "@usine/core/attempt/channel";
import {
  type Cause,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  type Schema,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { createInterface } from "node:readline";
import { ChildProcessLost } from "../../../src/child-host/process.ts";
import { type ClaudeQueryOptions, ClaudeSdk } from "../../../src/harness/claude/claude.ts";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import type { ClaudeUserMessage } from "../../../src/harness/claude/sdk.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { jsonLine, scriptedOwner, scriptedTarget } from "../../child-host/scripted-owner.ts";
import { noDelivery } from "../conversation/fixture.ts";
import {
  answered,
  assistant,
  claudeChildWith,
  infoLines,
  request,
  scripted,
  state,
  tasks,
  turnDriver,
  workerCommands,
} from "./fixture.ts";

/** The ID of a message that Claude read before usine restarted. */
const EARLIER_ID = "0b7c1d52-6a3e-4c55-9f0e-2f6f3f0a9d11";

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
      const reattached = Deferred.makeUnsafe<void>();
      lines.once("line", () => Deferred.doneUnsafe(reattached, Effect.void));
      Stream.fromAsyncIterable(input, (cause) => new Error("Claude input failed", { cause })).pipe(
        Stream.runForEach((message) => Queue.offer(inputs, message)),
        Effect.orDie,
        Effect.runForkWith(context),
      );
      return {
        ...scripted([]),
        supportedModels: () =>
          Deferred.await(reattached).pipe(
            Effect.as([{ value: "sonnet", resolvedModel: "claude-sonnet-4-6" }]),
            Effect.runPromiseWith(context),
          ),
        close: () => {
          lines.close();
          Queue.endUnsafe(current);
        },
        ...Stream.toAsyncIterable(
          Stream.fromQueue(current).pipe(
            Stream.mapEffect((message) =>
              message === lost
                ? Effect.fail(ChildProcessLost.make({ exitCode: 255, stderrTail: "" }))
                : Effect.succeed(message),
            ),
          ),
        ),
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
  const layer = claudeChildWith(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner)(owner)).pipe(
    Layer.provideMerge(sdk),
  );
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

it.live("counts a steer that a reattached process got before usine restarted", () =>
  Effect.gen(function* () {
    const { output, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Check the logs" });
    const tags = yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        reattach({ unread: [{ id: steer.id, message: steer.message }] }),
      );
      yield* Queue.offer(output, {
        type: "result",
        subtype: "success",
        result: "Done",
        queued_turn_count: 0,
        user_message_uuids: [steer.id],
      });
      return (yield* Stream.runCollect(running.events)).map(({ _tag }) => _tag);
    }).pipe(Effect.scoped, Effect.provide(layer));
    assert.include(tags, "OperatorMessageRead");
  }).pipe(Effect.scoped),
);

// The journal keeps an unread steer, but not whether Claude read it before a result that the owner
// replays. Only Claude's own reports place it.
it.live.each([
  { evidence: "a result without names", old: answered("Old answer"), queued: false },
  {
    evidence: "a result that names an earlier message",
    old: { ...answered("Old answer"), user_message_uuids: [EARLIER_ID] },
    queued: false,
  },
  { evidence: "a lifecycle report after the result", old: answered("Old answer"), queued: true },
])("answers a restored steer that Claude reads after $evidence", ({ old, queued }) =>
  Effect.gen(function* () {
    const { output, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const { message, events } = yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        reattach({ unread: [{ id: steer.id, message: steer.message }] }),
      );
      yield* Queue.offerAll(output, [
        state("running"),
        old,
        ...(queued ? [{ type: "command_lifecycle", command_uuid: steer.id, state: "queued" }] : []),
        state("idle"),
        state("running"),
        assistant("Lint passed"),
        { ...answered("Lint passed"), user_message_uuids: [steer.id] },
        state("idle"),
      ]);
      const events = yield* Stream.runCollect(running.events);
      return { message: (yield* running.result).message, events };
    }).pipe(Effect.scoped, Effect.provide(layer));
    assert.strictEqual(message, "Lint passed");
    assert.deepStrictEqual(
      events
        .map(({ _tag }) => _tag)
        .filter((tag) => tag === "TextOutput" || tag === "OperatorMessageRead"),
      ["TextOutput", "OperatorMessageRead"],
      "the earlier result doesn't read the steer",
    );
  }).pipe(Effect.scoped),
);

// Claude reads its input in order, so its report of the later steer places the restored one.
it.live.each([
  { result: "names the later steer only", named: true, read: 1 },
  { result: "names no message", named: false, read: 2 },
])("answers without waiting for a restored steer when a result $result", ({ named, read }) =>
  Effect.gen(function* () {
    const { inputs, output, layer } = yield* retainedSdk;
    const restored = Steer.make({ message: "Also check lint" });
    const later = Steer.make({ message: "Check the logs" });
    const events = yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        reattach({ unread: [{ id: restored.id, message: restored.message }] }),
      );
      yield* running.intervene(later, noDelivery);
      yield* Queue.take(inputs);
      yield* Queue.offerAll(output, [
        state("running"),
        named ? { ...answered("Done"), user_message_uuids: [later.id] } : answered("Done"),
        state("idle"),
      ]);
      const events = yield* Stream.runCollect(running.events);
      assert.strictEqual((yield* running.result).message, "Done");
      return events;
    }).pipe(Effect.scoped, Effect.provide(layer));
    assert.lengthOf(
      events.filter(({ _tag }) => _tag === "OperatorMessageRead"),
      read,
    );
  }).pipe(Effect.scoped),
);

/** Yields until `logs` has a line with `text`. */
const untilLogged = (logs: ReturnType<typeof infoLines>, text: string) =>
  Effect.gen(function* () {
    while (!logs.lines.some((line) => line.includes(text))) yield* Effect.yieldNow;
  });

it.effect("waits for a restored steer that a result counts as queued", () =>
  Effect.gen(function* () {
    const { output, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        reattach({ unread: [{ id: steer.id, message: steer.message }] }),
      );
      const result = yield* Effect.forkScoped(running.result);
      const old = { ...answered("Old answer"), queued_turn_count: 1 };
      yield* Queue.offerAll(output, [state("running"), old, state("idle"), tasks()]);
      yield* untilLogged(logs, "Session reported its background work");
      // usine sends a retained process a heartbeat every second, so a longer wait runs slowly.
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      assert.isUndefined(result.pollUnsafe(), "the queued steer starts a turn");
      yield* Queue.offerAll(output, [
        assistant("Checking"),
        answered("Lint passed"),
        state("idle"),
      ]);
      assert.strictEqual((yield* Fiber.join(result)).message, "Lint passed");
    }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))));
  }).pipe(Effect.scoped),
);

it.effect("keeps a paused turn without a result open while it holds unsent guidance", () =>
  Effect.gen(function* () {
    const { inputs, output, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const unread = [{ id: steer.id, message: steer.message }];
      const running = yield* (yield* ChildBackend).launch(
        reattach({ prompted: false, paused: true, unread }),
      );
      const result = yield* Effect.forkScoped(running.result);
      yield* Queue.take(inputs);
      yield* Queue.offerAll(output, [
        state("running"),
        assistant("Checking"),
        state("idle"),
        tasks(),
      ]);
      yield* untilLogged(logs, "Session reported its background work");
      assert.isUndefined(result.pollUnsafe(), "the operator's next message sends the guidance");
      yield* running.intervene(Steer.make({ message: "Go on" }), noDelivery);
      assert.strictEqual((yield* Queue.take(inputs)).uuid, steer.id);
    }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))));
  }).pipe(Effect.scoped),
);

it.live("forgets the lost process's report of a steer that the new process gets", () =>
  Effect.gen(function* () {
    const { inputs, outputs, output, lost, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const report = { type: "command_lifecycle", command_uuid: steer.id, state: "started" };
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(reattach());
      yield* running.intervene(steer, noDelivery);
      yield* Queue.take(inputs);
      yield* Queue.offerAll(output, [report, lost]);
      while ((yield* Queue.take(inputs)).uuid !== steer.id);
      const current = outputs[1];
      assert.isDefined(current);
      yield* Queue.offerAll(current, [
        state("running"),
        assistant("Continued"),
        state("idle"),
        state("running"),
        assistant("Lint passed"),
        { ...answered("Lint passed"), user_message_uuids: [steer.id] },
        state("idle"),
      ]);
      assert.strictEqual((yield* running.result).message, "Lint passed");
    }).pipe(Effect.scoped, Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect.each([
  { ends: "with an answer", frames: [answered("Old answer")], outcome: "Old answer" },
  {
    ends: "without a result",
    frames: [assistant("Checking")],
    outcome: "The agent session ended without an answer",
  },
])(
  "settles a turn that ended $ends once a restored steer never reached Claude",
  ({ frames, outcome }) =>
    Effect.gen(function* () {
      const { output, layer } = yield* retainedSdk;
      const steer = Steer.make({ message: "Also check lint" });
      const logs = infoLines();
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          reattach({ unread: [{ id: steer.id, message: steer.message }] }),
        );
        const result = yield* running.result.pipe(Effect.result, Effect.forkScoped);
        yield* Queue.offerAll(output, [state("running"), ...frames, state("idle")]);
        yield* untilLogged(logs, "waits for Claude's report of restored");
        assert.isUndefined(result.pollUnsafe(), "Claude can still report the steer");
        yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
        const settled = yield* Fiber.join(result);
        assert.strictEqual(
          settled._tag === "Success" ? settled.success.message : settled.failure.message,
          outcome,
        );
      }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))));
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
