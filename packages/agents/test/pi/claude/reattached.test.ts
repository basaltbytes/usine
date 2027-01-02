// @module-tag timing
import { assert, it } from "@effect/vitest";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { Interrupt, OperatorMessage, Release, Steer } from "@usine/core/attempt/channel";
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
import { ChildProcessLost } from "../../../src/child-host/loss.ts";
import { type ClaudeQueryOptions, ClaudeSdk } from "../../../src/harness/claude/claude.ts";
import type { ClaudeUserMessage } from "../../../src/harness/claude/sdk.ts";
import { ChildBackend, ChildRequest } from "../../../src/runtime.ts";
import { jsonLine, scriptedOwner, scriptedTarget } from "../../child-host/scripted-owner.ts";
import { noDelivery } from "../conversation/fixture.ts";
import {
  answered,
  assistant,
  claudeChildWith,
  goesOn,
  infoLines,
  lifecycle,
  request,
  scripted,
  snapshots,
  state,
  tasks,
  turnDriver,
  turnlessNotification,
  workerCommands,
} from "./fixture.ts";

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
      yield* goesOn(inputs, output);
      return yield* running.result;
    }).pipe(Effect.scoped, Effect.provide(layer));
    assert.strictEqual(result.message, "Task done", "the reply starts one more turn");
  }).pipe(Effect.scoped),
);

it.live("counts a steer that a reattached process got before usine restarted", () =>
  Effect.gen(function* () {
    const { inputs, output, layer } = yield* retainedSdk;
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
      });
      yield* goesOn(inputs, output);
      return (yield* Stream.runCollect(running.events)).map(({ _tag }) => _tag);
    }).pipe(Effect.scoped, Effect.provide(layer));
    assert.include(tags, "OperatorMessageRead");
  }).pipe(Effect.scoped),
);

it.effect("answers a restored steer that Claude reports long after a turn without a result", () =>
  Effect.gen(function* () {
    const { inputs, output, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const logs = infoLines();
    yield* Effect.gen(function* () {
      const running = yield* (yield* ChildBackend).launch(
        reattach({ unread: [{ id: steer.id, message: steer.message }] }),
      );
      const result = yield* Effect.forkScoped(running.result);
      const unfinished = [state("running"), assistant("Checking"), state("idle"), tasks()];
      yield* Queue.offerAll(output, unfinished);
      while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
      yield* TestClock.adjust("299 seconds");
      yield* Queue.offerAll(output, unfinished);
      while (snapshots(logs.lines) < 2) yield* Effect.yieldNow;
      yield* TestClock.adjust("10 minutes");
      assert.isUndefined(result.pollUnsafe(), "no wait limit is configured");
      yield* Queue.offerAll(output, [
        lifecycle(steer.id, "queued"),
        state("running"),
        assistant("Lint passed"),
        { ...answered("Lint passed"), user_message_uuids: [steer.id] },
        state("idle"),
      ]);
      yield* goesOn(inputs, output);
      assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))));
  }).pipe(Effect.scoped),
);

// Claude can write the result of the turn that ran before the restart after the restore, so that
// result says nothing about the restored steer.
it.effect.each([
  { old: "counts no queued turn", names: false, sessionStates: true, queued: false },
  { old: "names only an earlier message", names: true, sessionStates: true, queued: false },
  {
    old: "arrives before the steer's queued report",
    names: false,
    sessionStates: true,
    queued: true,
  },
  {
    old: "names an earlier message without session states",
    names: true,
    sessionStates: false,
    queued: false,
  },
])(
  "answers a restored steer when the earlier turn's result $old",
  ({ names, sessionStates, queued }) =>
    Effect.gen(function* () {
      const { inputs, output, layer } = yield* retainedSdk;
      const steer = Steer.make({ message: "Also check lint" });
      const earlier = Steer.make({ message: "Build it" });
      const logs = infoLines();
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          reattach({ unread: [{ id: steer.id, message: steer.message }] }),
        );
        const events = yield* running.events.pipe(Stream.runCollect, Effect.forkScoped);
        const result = yield* Effect.forkScoped(running.result);
        const states = (next: "running" | "idle") => (sessionStates ? [state(next)] : []);
        const named = (id: string) => (names ? { user_message_uuids: [id] } : {});
        yield* Queue.offerAll(output, [
          ...states("running"),
          assistant("Built"),
          { ...answered("Built"), ...named(earlier.id) },
          ...(queued ? [lifecycle(steer.id, "queued")] : []),
          ...states("idle"),
          tasks(),
        ]);
        while (snapshots(logs.lines) < 1) yield* Effect.yieldNow;
        assert.isUndefined(result.pollUnsafe(), "the restored steer starts a turn");
        yield* Queue.offerAll(output, [
          ...states("running"),
          assistant("Lint passed"),
          { ...answered("Lint passed"), ...named(steer.id) },
          ...states("idle"),
        ]);
        yield* goesOn(inputs, output);
        assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
        const tags = (yield* Fiber.join(events)).map(({ _tag }) => _tag);
        assert.deepStrictEqual(
          tags.filter((tag) => ["BackgroundWorkUpdated", "OperatorMessageRead"].includes(tag)),
          ["BackgroundWorkUpdated", "OperatorMessageRead"],
          "only the steer's own turn, after the snapshot, reads it",
        );
      }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(logs.layer))));
    }).pipe(Effect.scoped),
);

/** Reattaches a process that has an unread steer, and returns its controls. */
const restoredSteer = (fields: Parameters<typeof reattach>[0] = {}) =>
  Effect.gen(function* () {
    const { inputs, output, outputs, lost, layer } = yield* retainedSdk;
    const steer = Steer.make({ message: "Also check lint" });
    const logs = infoLines();
    const context = yield* Layer.build(layer.pipe(Layer.provideMerge(logs.layer)));
    const running = yield* Effect.flatMap(ChildBackend, (backend) =>
      backend.launch(reattach({ unread: [{ id: steer.id, message: steer.message }], ...fields })),
    ).pipe(Effect.provide(context));
    const events = yield* running.events.pipe(
      Stream.runCollect,
      Effect.map((all) => all.map(({ _tag }) => _tag)),
      Effect.forkScoped,
    );
    const result = yield* Effect.forkScoped(running.result);
    /** Writes `frames` and waits until the child read them. */
    const write = (...frames: ReadonlyArray<Schema.Json>) =>
      Effect.gen(function* () {
        const before = snapshots(logs.lines);
        yield* Queue.offerAll(output, [...frames, tasks()]);
        while (snapshots(logs.lines) === before) yield* Effect.yieldNow;
      });
    return { running, inputs, output, outputs, lost, steer, events, result, logs, write };
  });

it.effect.each([
  {
    evidence: "an earlier result counted it",
    before: () => [
      assistant("Built"),
      { ...answered("Built"), queued_turn_count: 1 },
      state("running"),
    ],
  },
  {
    evidence: "Claude reported it queued and started",
    before: (id: string) => [lifecycle(id, "queued"), lifecycle(id, "started")],
  },
])("reads a restored steer at a result's count, before any idle state, once $evidence", (row) =>
  Effect.gen(function* () {
    const { inputs, output, steer, events, result, write } = yield* restoredSteer();
    yield* write(state("running"), ...row.before(steer.id));
    assert.isUndefined(result.pollUnsafe(), "the steer's turn follows");
    yield* Queue.offerAll(output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    const read = (yield* Fiber.join(events)).filter((tag) => tag === "OperatorMessageRead");
    assert.lengthOf(read, 1);
  }).pipe(Effect.scoped),
);

it.effect.each(["cancelled", "completed"] as const)(
  "returns the result that counted a restored steer once Claude reports the steer %s",
  (end) =>
    Effect.gen(function* () {
      const { output, steer, result, write } = yield* restoredSteer();
      yield* write(
        state("running"),
        assistant("Built"),
        { ...answered("Built"), queued_turn_count: 1 },
        state("idle"),
      );
      assert.isUndefined(result.pollUnsafe(), "the restored steer starts a turn");
      yield* Queue.offer(output, lifecycle(steer.id, end));
      assert.strictEqual((yield* Fiber.join(result)).message, "Built");
    }).pipe(Effect.scoped),
);

// Claude reads its input in order, so what it shows about one restored steer holds for those before
// it and says nothing about those after it.
it.effect("answers the second restored steer after a turn that Claude started for the first", () =>
  Effect.gen(function* () {
    const [first, second] = ["Check the logs", "Also check lint"].map((message) =>
      Steer.make({ message }),
    );
    assert(first !== undefined && second !== undefined);
    const { inputs, output, events, result, write } = yield* restoredSteer({
      unread: [first, second],
    });
    yield* write(
      state("running"),
      lifecycle(first.id, "queued"),
      lifecycle(first.id, "started"),
      assistant("Logs checked"),
      answered("Logs checked"),
      state("idle"),
    );
    assert.isUndefined(result.pollUnsafe(), "the second steer starts a turn");
    yield* Queue.offerAll(output, [
      state("running"),
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    assert.deepStrictEqual(
      (yield* Fiber.join(events)).filter((tag) =>
        ["BackgroundWorkUpdated", "OperatorMessageRead"].includes(tag),
      ),
      ["OperatorMessageRead", "BackgroundWorkUpdated", "OperatorMessageRead"],
      "each turn reads its own steer",
    );
  }).pipe(Effect.scoped),
);

it.effect("reads both restored steers in a turn whose answer names only the second", () =>
  Effect.gen(function* () {
    const [first, second] = ["Check the logs", "Also check lint"].map((message) =>
      Steer.make({ message }),
    );
    assert(first !== undefined && second !== undefined);
    const { inputs, output, events, result } = yield* restoredSteer({ unread: [first, second] });
    yield* Queue.offerAll(output, [
      state("running"),
      { ...assistant("Both checked"), user_message_uuids: [second.id] },
      answered("Both checked"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    const read = (yield* Fiber.join(events)).filter((tag) => tag === "OperatorMessageRead");
    assert.lengthOf(read, 2);
  }).pipe(Effect.scoped),
);

it.effect("returns the result that counted an unlisted message once Claude completes it", () =>
  Effect.gen(function* () {
    const { output, steer, result, write } = yield* restoredSteer();
    const unlisted = Steer.make({ message: "Check the logs" });
    yield* write(
      state("running"),
      assistant("Built"),
      { ...answered("Built"), queued_turn_count: 2 },
      state("idle"),
      lifecycle(unlisted.id, "queued"),
      lifecycle(steer.id, "cancelled"),
    );
    assert.isUndefined(result.pollUnsafe(), "the unlisted message starts a turn");
    yield* Queue.offer(output, lifecycle(unlisted.id, "completed"));
    assert.strictEqual((yield* Fiber.join(result)).message, "Built");
  }).pipe(Effect.scoped),
);

const oldTurn = [state("running"), assistant("Built"), answered("Built"), state("idle")];
const limited = { maxBackgroundWaitMinutes: Option.some(2) };
const lostInput =
  "The agent started no turn for a message within the wait limit of 2m. The message can be lost.";

it.effect("fails at the wait limit when Claude never reports a restored steer", () =>
  Effect.gen(function* () {
    const { result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    yield* TestClock.adjust("119 seconds");
    // A turn that Claude reports and ends without a model turn doesn't extend the limit.
    yield* write(state("running"), state("idle"));
    assert.isUndefined(result.pollUnsafe(), "the steer can still start a turn");
    yield* TestClock.adjust("1 second");
    const failure = yield* result.pipe(Fiber.join, Effect.flip);
    assert.strictEqual(failure._tag, "AgentResultError");
    assert.strictEqual(failure.message, lostInput);
  }).pipe(Effect.scoped),
);

it.effect.each([
  {
    shown: "Claude's reports show",
    frames: (id: string) => [state("running"), lifecycle(id, "started")],
  },
  { shown: "only an assistant message shows", frames: () => [assistant("Linting")] },
  { shown: "only a running state shows", frames: () => [state("running")] },
  { shown: "only a started report shows", frames: (id: string) => [lifecycle(id, "started")] },
])("answers a restored steer whose turn, which $shown, outlasts the wait limit", ({ frames }) =>
  Effect.gen(function* () {
    const { inputs, output, steer, result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    yield* TestClock.adjust("1 minute");
    yield* write(...frames(steer.id));
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(result.pollUnsafe(), "the steer's turn runs");
    yield* Queue.offerAll(output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("answers a steer sent while Claude doesn't report an earlier one", () =>
  Effect.gen(function* () {
    const { inputs, running, output, result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    yield* TestClock.adjust("1 minute");
    yield* running.intervene(Steer.make({ message: "Check lint now" }), noDelivery);
    yield* TestClock.adjust("90 seconds");
    assert.isUndefined(result.pollUnsafe(), "the new steer ends the wait for the earlier one");
    yield* Queue.offerAll(output, [
      state("running"),
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { end: "cancelled", reports: ["queued", "cancelled"] },
  { end: "completed", reports: ["queued", "completed"] },
  { end: "started and completed", reports: ["queued", "started", "completed"] },
] as const)(
  "fails at the wait limit for a lost steer after a later steer is $end without a turn",
  ({ reports }) =>
    Effect.gen(function* () {
      const { running, result, logs, write } = yield* restoredSteer(limited);
      yield* write(...oldTurn);
      yield* TestClock.adjust("1 minute");
      const later = Steer.make({ message: "Check lint now" });
      yield* running.intervene(later, noDelivery).pipe(Effect.provide(logs.layer));
      assert.isTrue(
        logs.lines.some((line) => line.includes("Stopping the wait") && line.includes("new input")),
        "the log says why the limit stopped",
      );
      yield* write(...reports.map((report) => lifecycle(later.id, report)));
      yield* TestClock.adjust("119 seconds");
      assert.isUndefined(result.pollUnsafe(), "the limit counts from the end of the later steer");
      yield* TestClock.adjust("1 second");
      const failure = yield* result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(failure.message, lostInput);
    }).pipe(Effect.scoped),
);

it.effect("answers a later steer whose turn outlasts the wait limit of a lost one", () =>
  Effect.gen(function* () {
    const { inputs, running, output, result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    const later = Steer.make({ message: "Check lint now" });
    yield* running.intervene(later, noDelivery);
    yield* write(lifecycle(later.id, "queued"), lifecycle(later.id, "started"));
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(result.pollUnsafe(), "the later steer's turn runs");
    yield* Queue.offerAll(output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

/** Restores two unread steers, and has an idle Claude start only the first after one minute. */
const firstStarted = (restarted = false) =>
  Effect.gen(function* () {
    const first = Steer.make({ message: "Check the logs" });
    const second = Steer.make({ message: "Also check lint" });
    const session = yield* restoredSteer({ ...limited, unread: [first, second] });
    yield* session.write(...oldTurn);
    if (restarted) {
      const later = Steer.make({ message: "Check the docs" });
      yield* session.running.intervene(later, noDelivery);
      yield* session.write(lifecycle(later.id, "queued"), lifecycle(later.id, "cancelled"));
    }
    yield* TestClock.adjust("1 minute");
    yield* session.write(lifecycle(first.id, "started"));
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(session.result.pollUnsafe(), "the first steer can run a turn");
    return { ...session, first, second };
  });

// Claude reads its input in order, so the second steer waits for the first without being lost.
it.effect.each([
  { limit: "the wait limit", restarted: false },
  { limit: "a wait limit that a cancelled steer restarted", restarted: true },
])("answers a started steer whose turn outlasts $limit for the steer behind it", ({ restarted }) =>
  Effect.gen(function* () {
    const { inputs, output, result } = yield* firstStarted(restarted);
    yield* Queue.offerAll(output, [
      assistant("Both checked"),
      answered("Both checked"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect.each([
  { end: "Claude completes", frames: (id: string) => [lifecycle(id, "completed")] },
  { end: "an idle state ends", frames: () => [state("idle")] },
])("fails at the wait limit for a lost steer after $end the one before it", ({ frames }) =>
  Effect.gen(function* () {
    const { first, result, write } = yield* firstStarted();
    yield* write(...frames(first.id));
    yield* TestClock.adjust("119 seconds");
    assert.isUndefined(result.pollUnsafe(), "the limit counts from the end of the first steer");
    yield* TestClock.adjust("1 second");
    const failure = yield* result.pipe(Fiber.join, Effect.flip);
    assert.strictEqual(failure.message, lostInput);
  }).pipe(Effect.scoped),
);

it.effect("returns the earlier answer when a started steer and the one behind it get no turn", () =>
  Effect.gen(function* () {
    const { output, first, second, result, write } = yield* firstStarted();
    yield* write(lifecycle(first.id, "completed"));
    assert.isUndefined(result.pollUnsafe(), "the second steer can start a turn");
    yield* Queue.offer(output, lifecycle(second.id, "cancelled"));
    assert.strictEqual((yield* Fiber.join(result)).message, "Built");
  }).pipe(Effect.scoped),
);

// Without an idle state after it, the restored steer's turn can run without a sign.
it.effect.each([
  {
    unseen: "Claude reports a running state and a notification",
    old: oldTurn,
    after: [state("running"), turnlessNotification],
  },
  {
    unseen: "a version without session states answers an earlier message",
    old: [
      assistant("Built"),
      {
        ...answered("Built"),
        user_message_uuids: [Steer.make({ message: "Build it" }).id],
      },
    ],
    after: [],
  },
])("sets no wait limit once $unseen", ({ old, after }) =>
  Effect.gen(function* () {
    const { inputs, running, output, result, write } = yield* restoredSteer(limited);
    yield* write(...old);
    const later = Steer.make({ message: "Check lint now" });
    yield* running.intervene(later, noDelivery);
    yield* write(lifecycle(later.id, "queued"), ...after, lifecycle(later.id, "cancelled"));
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(result.pollUnsafe(), "the restored steer's turn can run");
    yield* Queue.offerAll(output, [
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect(
  "doesn't fail an answer that waits for background work at the limit of a cancelled steer",
  () =>
    Effect.gen(function* () {
      const { steer, result, write } = yield* restoredSteer(limited);
      yield* write(...oldTurn);
      yield* TestClock.adjust("1 minute");
      yield* write(tasks("CI"), lifecycle(steer.id, "cancelled"));
      yield* TestClock.adjust("90 seconds");
      assert.isUndefined(result.pollUnsafe(), "the answer waits for its own limit");
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(result)).message, "Built");
    }).pipe(Effect.scoped),
);

it.effect("keeps a paused session open past the wait limit for a lost steer", () =>
  Effect.gen(function* () {
    const { inputs, running, output, result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    yield* running.intervene(Interrupt.make(), noDelivery);
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(result.pollUnsafe(), "the pause waits for the operator");
    yield* running.intervene(Steer.make({ message: "Check lint now" }), noDelivery);
    yield* Queue.offerAll(output, [
      state("running"),
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("doesn't apply the wait limit of a lost process to the process that replaces it", () =>
  Effect.gen(function* () {
    const { inputs, output, outputs, lost, steer, result, write } = yield* restoredSteer(limited);
    yield* write(...oldTurn);
    yield* TestClock.adjust("1 minute");
    yield* Queue.offer(output, lost);
    let sent = yield* Queue.take(inputs);
    while (sent.uuid !== steer.id) sent = yield* Queue.take(inputs);
    yield* TestClock.adjust("4 minutes");
    assert.isUndefined(result.pollUnsafe(), "the new process runs the steer's turn");
    const replacement = outputs[1];
    assert(replacement !== undefined);
    yield* Queue.offerAll(replacement, [
      state("running"),
      assistant("Lint passed"),
      answered("Lint passed"),
      state("idle"),
    ]);
    yield* goesOn(inputs, replacement);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
  }).pipe(Effect.scoped),
);

it.effect("counts the wait limit for a restored steer from the Release of a held session", () =>
  Effect.gen(function* () {
    const { running, result, write } = yield* restoredSteer({ ...limited, held: true });
    yield* write(...oldTurn);
    yield* TestClock.adjust("10 minutes");
    assert.isUndefined(result.pollUnsafe(), "the Hold keeps the session open");
    yield* running.intervene(Release.make(), noDelivery);
    yield* TestClock.adjust("119 seconds");
    assert.isUndefined(result.pollUnsafe(), "the limit counts from the Release");
    yield* TestClock.adjust("1 second");
    const failure = yield* result.pipe(Fiber.join, Effect.flip);
    assert.strictEqual(failure.message, lostInput);
  }).pipe(Effect.scoped),
);

it.live(
  "returns an answer whose restored steer Claude reports completed after its idle state",
  () =>
    Effect.gen(function* () {
      const { output, layer } = yield* retainedSdk;
      const steer = Steer.make({ message: "Also check lint" });
      yield* Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(
          reattach({ unread: [{ id: steer.id, message: steer.message }] }),
        );
        yield* Queue.offerAll(output, [
          state("running"),
          assistant("Done"),
          answered("Done"),
          state("idle"),
          lifecycle(steer.id, "completed"),
          tasks(),
        ]);
        assert.strictEqual((yield* running.result).message, "Done");
      }).pipe(Effect.scoped, Effect.provide(layer));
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

// Catches a restart that returns the idle report from before the steer that ended the Hold, and a
// steer that the process never got, which the session then waits for.
it.effect("goes on with an unread steer that a restart left beside an idle report", () =>
  Effect.gen(function* () {
    const { inputs, output, steer, events, result, write } = yield* restoredSteer({
      idle: Option.some("Finished work."),
    });
    const sent = yield* Queue.take(inputs);
    assert.strictEqual(sent.uuid, steer.id);
    assert.strictEqual(sent.message.content, steer.message);
    yield* write();
    assert.isUndefined(result.pollUnsafe(), "the earlier report doesn't end the session");
    yield* Queue.offerAll(output, [
      state("running"),
      assistant("Lint passed"),
      { ...answered("Lint passed"), user_message_uuids: [steer.id] },
      state("idle"),
    ]);
    yield* goesOn(inputs, output);
    assert.strictEqual((yield* Fiber.join(result)).message, "Task done");
    const finished = (yield* Fiber.join(events)).filter((tag) => tag === "SessionFinished");
    assert.lengthOf(finished, 1);
  }).pipe(Effect.scoped),
);
