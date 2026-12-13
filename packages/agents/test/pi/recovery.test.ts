import { assert, describe, it } from "@effect/vitest";
import { ToolFinished } from "@usine/core/agent/session";
import { Interrupt, OperatorMessage, Steer } from "@usine/core/attempt/channel";
import { Cause, Deferred, Effect, Fiber, Option, Queue, Ref, Stream } from "effect";
import type { OperatorMessageId } from "@usine/core/agent/session";
import { TestClock } from "effect/testing";
import { WorkerName } from "@usine/core/worker";
import { type ChildHost, LocalProcess, RemoteShell } from "../../src/child-host/child-host.ts";
import { ChildProcessLost } from "../../src/child-host/process.ts";
import { AdmissionContext, AdmittedBrain } from "../../src/harness/admission.ts";
import {
  CONTINUATION_MESSAGE,
  type ContinuationPolicy,
  continuationPolicy,
} from "../../src/harness/continuation.ts";
import { SessionSpec } from "../../src/harness/contract.ts";
import { codingAgent } from "../../src/harness/launch.ts";
import { sessionRecovery } from "../../src/harness/recovery.ts";
import {
  type AgentSessionError,
  ChildSessionJournal,
  type OnDelivery,
  ChildSessionLifecycle,
  RestartState,
  SessionOperationError,
  WorkingDirectory,
} from "../../src/runtime.ts";
import {
  capturedLogs,
  child,
  conversation,
  loggedTimes,
  noDelivery,
} from "./conversation/fixture.ts";
import { taskTurn } from "../../src/harness/user-turn.ts";

const remote = RemoteShell.make({
  ssh: { command: "ssh", args: [] },
  sshEnvironment: {},
  destination: "worker",
});
const local = LocalProcess.make();

/** An output line of the scripted harness: a tool call that starts, or the turn's answer. */
type Output = { readonly tool: string } | { readonly answer: string };
type Process = Queue.Queue<Output, SessionOperationError | Cause.Done>;

const failure = (message: string, cause: unknown) =>
  SessionOperationError.make({ operation: "stream", sessionId: Option.none(), message, cause });
const lost = failure(
  "The harness process stopped",
  ChildProcessLost.make({ exitCode: 255, stderrTail: "" }),
);

/**
 * Makes a session over a scripted native transport: each process is a queue of output lines, and
 * every step that the recovery runs is recorded in `steps`.
 */
const scripted = (
  id: string,
  options: {
    readonly host?: ChildHost;
    readonly reopenFails?: boolean;
    readonly empty?: boolean;
    /** Whether `fail` waits for `failed` after it signals `failing`. */
    readonly holdFail?: boolean;
    /** How many of the first sends fail with the loss of the new process. */
    readonly lostSends?: number;
    /**
     * What a send that fails with a loss does first: close the conversation, start the attempt's
     * stop, or end the session.
     */
    readonly onLostSend?: "close" | "stop" | "end";
    /** Whether the history read of every reopen fails with the loss of the new process. */
    readonly historyLoses?: boolean;
    /** The continuation times that the session restores from before an orchestrator restart. */
    readonly continuations?: ReadonlyArray<number>;
    /** Whether the session restores a held child, which waits for guidance after a recovery. */
    readonly held?: boolean;
    /** Whether the recovery runs the shared policy's own `recover` instead of a stub. */
    readonly sharedRecover?: boolean;
    /**
     * Where the first recovery waits for `release` after it signals `reached`: in the reopen, or
     * after `processRestarted` reset the inbox.
     */
    readonly holdAt?: "reopen" | "reset";
  },
) =>
  Effect.gen(function* () {
    const steps: Array<string> = [];
    const step = (name: string) => Effect.sync(() => steps.push(name));
    const session = child(id);
    const restored = RestartState.make({
      held: options.held ?? false,
      idle: Option.none(),
      idleAnsweredOperator: false,
      continuations: options.continuations ?? [],
    });
    const shared = yield* continuationPolicy(
      SessionSpec.make({
        session,
        admitted: AdmittedBrain.make({
          role: codingAgent,
          brain: session.brain,
          context: AdmissionContext.make({ placement: "ssh", credential: "gateway" }),
          pool: Option.none(),
        }),
        host: options.host ?? remote,
        worker: WorkerName.make("worker"),
        machine: Option.none(),
        cwd: WorkingDirectory.make("/checkout"),
        environment: {},
      }),
      "The task",
      restored,
    ).pipe(Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop));
    // The shared policy's reopen, and its recovery or a stub of it that always continues.
    const policy: ContinuationPolicy = {
      restored,
      journal: ChildSessionJournal.noop,
      reopen: (native) => shared.reopen(step("policy reopens").pipe(Effect.andThen(native))),
      recover:
        options.sharedRecover !== true
          ? (state, tools, _unread, emit, send) =>
              Effect.forEach(tools, (tool) =>
                emit(ToolFinished.make({ session, ...tool, output: "interrupted", isError: true })),
              ).pipe(
                Effect.andThen(
                  send(taskTurn(state.empty === true ? "The task" : "Continue the task.")),
                ),
              )
          : shared.recover,
    };
    const controls = yield* conversation(session, {}, Option.none(), () => policy);
    const process = Queue.make<Output, SessionOperationError | Cause.Done>();
    const first: Process = yield* process;
    const second: Process = yield* process;
    // The processes of the first four reopens; later reopens reuse the last one.
    const processes: ReadonlyArray<Process> = [
      first,
      second,
      ...(yield* Effect.replicateEffect(process, 3)),
    ];
    const opened = yield* Ref.make(0);
    const current = Effect.map(
      Ref.get(opened),
      (index) => processes[Math.min(index, processes.length - 1)] ?? second,
    );
    const closing = yield* Ref.make(false);
    const stopping = yield* Ref.make(false);
    const lifecycle = yield* ChildSessionLifecycle.current;
    const lostSends = yield* Ref.make(options.lostSends ?? 0);
    const failing = yield* Deferred.make<void>();
    const failed = yield* Deferred.make<void>();
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    /** Holds the first recovery at `at` when the options name it. */
    const hold = (at: "reopen" | "reset") =>
      Effect.gen(function* () {
        if (options.holdAt !== at || (yield* Deferred.isDone(reached))) return;
        yield* Deferred.succeed(reached, undefined);
        yield* Deferred.await(release);
      });
    const recovered = yield* Deferred.make<void>();
    const recoveries = yield* Queue.unbounded<void>();
    const recovery = yield* sessionRecovery({
      sessionId: session.id,
      host: options.host ?? remote,
      channel: controls.channel,
      conversation: {
        processLost: step("processLost").pipe(Effect.andThen(controls.processLost)),
        processRestarted: step("processRestarted").pipe(
          Effect.andThen(controls.processRestarted),
          Effect.andThen(hold("reset")),
        ),
        recover: (tools, send, empty) =>
          controls
            .recover(tools, send, empty)
            .pipe(
              Effect.andThen(Deferred.succeed(recovered, undefined)),
              Effect.andThen(Queue.offer(recoveries, undefined)),
            ),
        isClosing: Effect.flatMap(Ref.get(closing), (closed) =>
          closed ? Effect.succeed(true) : controls.isClosing,
        ),
      },
      policy,
      read: Stream.unwrap(Effect.map(current, Stream.fromQueue)).pipe(
        Stream.runForEach((output) =>
          "tool" in output ? controls.runTool(output.tool) : controls.finish(output.answer),
        ),
      ),
      release: step("release"),
      reopen: Effect.gen(function* () {
        yield* step("reopen");
        if (options.reopenFails === true)
          return yield* failure("The new process didn't start", new Error("refused"));
        const index = yield* Ref.updateAndGet(opened, (count) => count + 1);
        yield* hold("reopen");
        return index;
      }),
      history: (index) =>
        step(`history of process ${index}`).pipe(
          Effect.andThen(
            options.historyLoses === true ? lost : Effect.succeed(options.empty ?? false),
          ),
        ),
      send: (message) =>
        Effect.gen(function* () {
          yield* step(`send ${message}`);
          const loses = yield* Ref.modify(lostSends, (left) => [left > 0, Math.max(0, left - 1)]);
          if (!loses) return "read" as const;
          if (options.onLostSend === "close") yield* Ref.set(closing, true);
          if (options.onLostSend === "stop") yield* Ref.set(stopping, true);
          if (options.onLostSend === "end")
            yield* controls.channel.fail(failure("The operator ended the session", "ended"));
          return yield* lost;
        }),
      fail: (error: AgentSessionError) =>
        step(`fail: ${error.message}`).pipe(
          Effect.andThen(
            options.holdFail === true
              ? Deferred.succeed(failing, undefined).pipe(Effect.andThen(Deferred.await(failed)))
              : Effect.void,
          ),
          Effect.andThen(controls.channel.fail(error)),
        ),
      ended: failure("The output ended without a result", new Error("end of output")),
      lost: "The scripted harness process stopped; reopening its saved session",
      recovered: "The scripted harness recovered its session",
    }).pipe(
      Effect.provideService(ChildSessionLifecycle, {
        isStopping: Effect.flatMap(Ref.get(stopping), (stops) =>
          stops ? Effect.succeed(true) : lifecycle.isStopping,
        ),
      }),
    );
    return {
      ...controls,
      steps,
      recovery,
      first,
      second,
      processes,
      closing,
      stopping,
      failing,
      failed,
      reached,
      release,
      recovered,
      /** Receives one value at the end of each `recover` that succeeds. */
      recoveries,
    };
  });

describe("the recovery of a session from a lost harness process", () => {
  for (const empty of [false, true])
    it.effect(
      `reopens a remote process lost during a tool call and ${empty ? "sends the task to an empty history" : "continues the task"}`,
      () =>
        Effect.gen(function* () {
          const harness = yield* scripted(`lost-${empty}`, { empty });
          yield* Effect.forkChild(harness.recovery.loop);
          yield* Queue.offer(harness.first, { tool: "call-1" });
          yield* Queue.fail(harness.first, lost);
          yield* Queue.offer(harness.second, { answer: "Done" });
          const result = yield* Fiber.join(harness.result);
          const events = yield* harness.events;
          const inFlight = yield* harness.channel.toolsInFlight;
          assert.strictEqual(result.message, "Done");
          assert.deepStrictEqual(harness.steps, [
            "processLost",
            "release",
            "policy reopens",
            "reopen",
            "history of process 1",
            "processRestarted",
            `send ${empty ? "The task" : "Continue the task."}`,
          ]);
          const finished = events.filter((event) => event._tag === "ToolFinished");
          assert.deepStrictEqual(
            finished.map(({ callId, isError }) => ({ callId, isError })),
            [{ callId: "call-1", isError: true }],
          );
          assert.deepStrictEqual(inFlight, []);
        }),
    );

  /** Records whether the session read each operator message that the conversation reports. */
  const deliveries = () => {
    const reported: Array<{ readonly id: OperatorMessageId; readonly read: boolean }> = [];
    const onDelivery =
      (id: OperatorMessageId): OnDelivery =>
      (delivered) =>
        Effect.sync(() => {
          reported.push({ id, read: Option.isSome(delivered) });
        });
    return { reported, onDelivery };
  };
  /** The inputs that the recovery sent to the new process. */
  const recoverySends = (steps: ReadonlyArray<string>) =>
    steps.filter((step) => step.startsWith("send ")).map((step) => step.slice(5));

  for (const input of [
    Steer.make({ message: "Use pnpm." }),
    OperatorMessage.make({ message: "Wait for my review." }),
  ])
    for (const at of ["reopen", "reset"] as const)
      it.effect(
        `answers a${input._tag === "Steer" ? " steer" : "n operator message"} at once while the ${at === "reopen" ? "reopen" : "inbox reset"} blocks, and the recovery sends it once`,
        () =>
          Effect.gen(function* () {
            const harness = yield* scripted(`input-during-${at}-${input._tag}`, {
              holdAt: at,
              sharedRecover: true,
            });
            yield* Effect.forkChild(harness.recovery.loop);
            yield* Queue.fail(harness.first, lost);
            yield* Deferred.await(harness.reached);
            const answered = yield* harness.intervene(input, noDelivery);
            assert.deepStrictEqual(
              { queued: answered.queued, held: answered.held },
              { queued: true, held: input._tag === "OperatorMessage" },
            );
            assert.deepStrictEqual(
              harness.turns,
              [],
              "no input reaches a process during the recovery",
            );
            assert.deepStrictEqual(recoverySends(harness.steps), []);
            yield* Deferred.succeed(harness.release, undefined);
            yield* Deferred.await(harness.recovered);
            const emitted = yield* harness.emitted;
            assert.notInclude(
              emitted,
              "SessionIdle",
              "the queued input starts a turn instead of an idle report",
            );
            yield* harness.intervene(OperatorMessage.make({ message: "Then merge." }), noDelivery);
            // A held child gets no continuation: the operator's message starts its next turn.
            assert.deepStrictEqual(
              recoverySends(harness.steps),
              input._tag === "Steer" ? [CONTINUATION_MESSAGE, input.message] : [input.message],
            );
            assert.deepStrictEqual(
              harness.turns.map(({ message }) => message),
              ["Then merge."],
              "input after the recovery reaches the new process at once",
            );
          }),
      );

  it.effect(
    "answers each operator call during a blocked reopen at once, and sends them in order",
    () => {
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const harness = yield* scripted("inputs-during-reopen", {
          holdAt: "reopen",
          sharedRecover: true,
        });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        yield* Deferred.await(harness.reached);
        const first = yield* harness.intervene(
          OperatorMessage.make({ message: "Wait for my review." }),
          noDelivery,
        );
        const second = yield* harness.intervene(Steer.make({ message: "Use pnpm." }), noDelivery);
        assert.isTrue(first.queued && second.queued);
        assert.strictEqual(
          loggedTimes(logs, "the recovery sends the operator's input to the new process"),
          2,
        );
        yield* Deferred.succeed(harness.release, undefined);
        yield* Deferred.await(harness.recovered);
        assert.deepStrictEqual(recoverySends(harness.steps), ["Wait for my review.", "Use pnpm."]);
        assert.deepStrictEqual(harness.turns, []);
      }).pipe(Effect.provide(logs.layer));
    },
  );

  it.effect(
    "pauses a session that the operator interrupts during a blocked reopen before the recovery sends anything",
    () =>
      Effect.gen(function* () {
        const harness = yield* scripted("interrupt-during-reopen", {
          holdAt: "reopen",
          sharedRecover: true,
        });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        yield* Deferred.await(harness.reached);
        yield* harness.intervene(
          OperatorMessage.make({ message: "Wait for my review." }),
          noDelivery,
        );
        const interrupted = yield* harness.intervene(Interrupt.make(), noDelivery);
        assert.isTrue(interrupted.paused);
        const requested = yield* harness.pauseRequests;
        assert.strictEqual(requested, 0, "the pause sends no request to the lost process");
        yield* Deferred.succeed(harness.release, undefined);
        yield* Deferred.await(harness.recovered);
        assert.deepStrictEqual(recoverySends(harness.steps), [], "the paused child gets no input");
        const requestedAfter = yield* harness.pauseRequests;
        assert.strictEqual(requestedAfter, 0);
        const paused = yield* harness.isPaused;
        const emitted = yield* harness.emitted;
        assert.isTrue(paused);
        assert.include(emitted, "SessionIdle");
        // Guidance after the pause sends the queued message before it.
        yield* harness.intervene(Steer.make({ message: "Go on." }), noDelivery);
        assert.deepStrictEqual(
          harness.turns.map(({ message }) => message),
          ["Wait for my review.", "Go on."],
        );
      }),
  );

  it.effect(
    "sends no queued input to the lost process when the operator interrupts and steers during a blocked reopen",
    () =>
      Effect.gen(function* () {
        const harness = yield* scripted("interrupt-and-steer-during-reopen", {
          holdAt: "reopen",
          sharedRecover: true,
        });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        yield* Deferred.await(harness.reached);
        yield* harness.intervene(
          OperatorMessage.make({ message: "Wait for my review." }),
          noDelivery,
        );
        yield* harness.intervene(Interrupt.make(), noDelivery);
        // The steer resumes the paused child; the message queued before the pause stays queued.
        const steered = yield* harness.intervene(Steer.make({ message: "Go on." }), noDelivery);
        assert.isTrue(steered.queued);
        assert.deepStrictEqual(harness.turns, [], "no input reaches a process during the recovery");
        assert.deepStrictEqual(recoverySends(harness.steps), []);
        yield* Deferred.succeed(harness.release, undefined);
        yield* Deferred.await(harness.recovered);
        assert.deepStrictEqual(recoverySends(harness.steps), ["Wait for my review.", "Go on."]);
        assert.deepStrictEqual(harness.turns, []);
      }),
  );

  it.effect(
    "reports a held child idle when it loses its process again after a recovery that sent the operator's input",
    () =>
      Effect.gen(function* () {
        const harness = yield* scripted("loss-after-guided-recovery", {
          holdAt: "reopen",
          sharedRecover: true,
        });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        yield* Deferred.await(harness.reached);
        yield* harness.intervene(
          OperatorMessage.make({ message: "Wait for my review." }),
          noDelivery,
        );
        yield* Deferred.succeed(harness.release, undefined);
        yield* Queue.take(harness.recoveries);
        const afterFirst = yield* harness.emitted;
        assert.notInclude(afterFirst, "SessionIdle");
        assert.deepStrictEqual(recoverySends(harness.steps), ["Wait for my review."]);
        // The turn that the message started loses its process before it answers.
        yield* Queue.fail(harness.second, lost);
        yield* Queue.take(harness.recoveries);
        const afterSecond = yield* harness.emitted;
        assert.include(
          afterSecond,
          "SessionIdle",
          "the held child that no input guides reports idle",
        );
        assert.deepStrictEqual(
          recoverySends(harness.steps),
          ["Wait for my review."],
          "the second recovery sends nothing to a held child",
        );
      }),
  );

  it.effect("sends no operator input during or after a recovery that fails the session", () =>
    Effect.gen(function* () {
      const { reported, onDelivery } = deliveries();
      const first = OperatorMessage.make({ message: "Wait for my review." });
      const second = OperatorMessage.make({ message: "Then merge." });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* scripted("input-during-failed-recovery", {
            holdAt: "reopen",
            historyLoses: true,
            holdFail: true,
          });
          yield* Effect.forkChild(harness.recovery.loop);
          yield* Queue.fail(harness.first, lost);
          yield* Deferred.await(harness.reached);
          assert.isTrue((yield* harness.intervene(first, onDelivery(first.id))).queued);
          yield* Deferred.succeed(harness.release, undefined);
          // `fail` hasn't ended the session yet, as Codex and OpenCode close the connection first.
          yield* Deferred.await(harness.failing);
          assert.isTrue((yield* harness.intervene(second, onDelivery(second.id))).queued);
          yield* Deferred.succeed(harness.failed, undefined);
          const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
          assert.strictEqual(error, lost);
          const refused = yield* Effect.flip(
            harness.intervene(Steer.make({ message: "Use pnpm." }), noDelivery),
          );
          assert.strictEqual(refused.message, "This session has already returned");
          assert.deepStrictEqual(harness.turns, []);
          assert.deepStrictEqual(recoverySends(harness.steps), []);
        }),
      );
      assert.deepStrictEqual(reported, [
        { id: first.id, read: false },
        { id: second.id, read: false },
      ]);
    }),
  );

  it.effect(
    "answers operator input after its recovery is interrupted, and reports it unread when the session's scope closes",
    () =>
      Effect.gen(function* () {
        const { reported, onDelivery } = deliveries();
        const first = OperatorMessage.make({ message: "Wait for my review." });
        const second = OperatorMessage.make({ message: "Then merge." });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* scripted("input-during-interrupted-recovery", {
              holdAt: "reopen",
            });
            const loop = yield* Effect.forkChild(harness.recovery.loop);
            yield* Queue.fail(harness.first, lost);
            yield* Deferred.await(harness.reached);
            assert.isTrue((yield* harness.intervene(first, onDelivery(first.id))).queued);
            yield* Fiber.interrupt(loop);
            assert.isTrue((yield* harness.intervene(second, onDelivery(second.id))).queued);
            assert.deepStrictEqual(harness.turns, []);
            assert.deepStrictEqual(recoverySends(harness.steps), []);
          }),
        );
        assert.deepStrictEqual(reported, [
          { id: first.id, read: false },
          { id: second.id, read: false },
        ]);
      }),
  );

  it.effect("reopens a remote process again when it is lost during the continuation send", () => {
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const harness = yield* scripted("lost-during-send", { lostSends: 1 });
      yield* Effect.forkChild(harness.recovery.loop);
      yield* Queue.fail(harness.first, lost);
      yield* Queue.offer(harness.processes[2] ?? harness.second, { answer: "Done" });
      const result = yield* Fiber.join(harness.result);
      assert.strictEqual(result.message, "Done");
      const recovery = [
        "processLost",
        "release",
        "policy reopens",
        "reopen",
        "history of process 2",
        "processRestarted",
        "send Continue the task.",
      ];
      assert.deepStrictEqual(harness.steps, [
        ...recovery.map((step) => step.replace("process 2", "process 1")),
        ...recovery,
      ]);
      assert.strictEqual(
        loggedTimes(logs, "The new harness process was lost during the recovery; recovering again"),
        1,
      );
    }).pipe(Effect.provide(logs.layer));
  });

  for (const [onLostSend, reason, when] of [
    ["close", "conversation closing", "the conversation closes"],
    ["stop", "attempt stopping", "the attempt starts stopping"],
    ["end", "session ended", "the session ends"],
  ] as const)
    it.effect(`skips another recovery when ${when} during a recovery`, () => {
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const harness = yield* scripted(`skip-${onLostSend}`, { lostSends: 1, onLostSend });
        const loop = yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        yield* Queue.end(harness.second);
        yield* Fiber.join(loop);
        assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 1);
        const skipped = logs.entries.filter(
          ({ message }) =>
            Array.isArray(message) &&
            message[0] ===
              "The new harness process was lost during the recovery; skipping another recovery",
        );
        assert.lengthOf(skipped, 1);
        const [entry] = skipped;
        assert.strictEqual(entry?.logLevel, "Info");
        assert.deepInclude(Array.isArray(entry?.message) ? entry.message[1] : undefined, {
          reason,
        });
      }).pipe(Effect.provide(logs.layer));
    });

  it.effect(
    "fails the session with the loss when every reopen of one recovery loses its process during the history read",
    () => {
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const harness = yield* scripted("lost-during-history", { historyLoses: true });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
        assert.strictEqual(error, lost);
        assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 3);
        assert.isFalse(
          harness.steps.some((step) => step.startsWith("send")),
          "no recovery reaches the continuation",
        );
        assert.strictEqual(
          loggedTimes(
            logs,
            "The new harness process was lost during the recovery; recovering again",
          ),
          2,
        );
        const failed = logs.entries.filter(
          ({ message }) =>
            Array.isArray(message) &&
            message[0] ===
              "The new harness process was lost during three recoveries in a row; failing the session",
        );
        assert.lengthOf(failed, 1);
        const [entry] = failed;
        assert.strictEqual(entry?.logLevel, "Warn");
        assert.deepInclude(Array.isArray(entry?.message) ? entry.message[1] : undefined, {
          recoveries: 3,
        });
      }).pipe(Effect.provide(logs.layer));
    },
  );

  it.effect("reopens a held child each time its process is lost when every recovery succeeds", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("held-losses", { held: true, sharedRecover: true });
      yield* Effect.forkChild(harness.recovery.loop);
      for (const process of harness.processes.slice(0, 4)) yield* Queue.fail(process, lost);
      yield* Effect.yieldNow.pipe(
        Effect.repeat({
          until: () => harness.steps.filter((step) => step === "processRestarted").length === 4,
        }),
      );
      assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 4);
      assert.isFalse(
        harness.steps.some((step) => step.startsWith("send")),
        "the held child waits for guidance after each recovery",
      );
      assert.isUndefined(harness.result.pollUnsafe(), "the session keeps running");
    }),
  );

  it.effect(
    "fails the session at the continuation limit when a child restored with three recent continuations loses its process",
    () =>
      Effect.gen(function* () {
        const harness = yield* scripted("restored-continuations", {
          continuations: [0, 0, 0],
          sharedRecover: true,
        });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.fail(harness.first, lost);
        const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
        assert.strictEqual(error._tag, "ContinuationLimitError");
        assert.strictEqual(
          error.message,
          "The child reached its limit of three continuations within ten minutes",
        );
        assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 1);
        assert.isFalse(
          harness.steps.some((step) => step.startsWith("send")),
          "the refused recovery sends no continuation",
        );
      }),
  );

  it.effect("recovers again when a reported loss's recovery loses the new process", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("reported-lost-during-send", { lostSends: 1 });
      yield* harness.recovery.report(lost);
      assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 2);
      assert.isUndefined(harness.result.pollUnsafe());
    }),
  );

  const failures: ReadonlyArray<
    readonly [string, ChildHost, (process: Process) => Effect.Effect<boolean>, string]
  > = [
    ["a lost local process", local, Queue.fail(lost), "The harness process stopped"],
    [
      "a remote failure that isn't a lost process",
      remote,
      Queue.fail(failure("The request failed", new Error("refused"))),
      "The request failed",
    ],
    [
      "an output that ends without a result",
      remote,
      Queue.end,
      "The output ended without a result",
    ],
  ];
  for (const [name, host, end, message] of failures)
    it.effect(`fails the session on ${name}`, () =>
      Effect.gen(function* () {
        const harness = yield* scripted(name, { host });
        yield* Effect.forkChild(harness.recovery.loop);
        yield* end(harness.first);
        const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
        assert.strictEqual(error.message, message);
        assert.deepStrictEqual(harness.steps, [`fail: ${message}`]);
      }),
    );

  it.effect("ends the loop without a failure when the output of a closing session ends", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("closing", {});
      const loop = yield* Effect.forkChild(harness.recovery.loop);
      yield* Ref.set(harness.closing, true);
      yield* Queue.end(harness.first);
      yield* Fiber.join(loop);
      assert.deepStrictEqual(harness.steps, []);
      assert.isUndefined(harness.result.pollUnsafe());
    }),
  );

  it.effect("neither reopens nor fails again when the process of an ended session is lost", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("ended", {});
      const loop = yield* Effect.forkChild(harness.recovery.loop);
      const outside = failure("The operator's operation failed", new Error("refused"));
      yield* harness.channel.fail(outside);
      yield* Queue.fail(harness.first, lost);
      yield* Queue.end(harness.second);
      yield* Fiber.join(loop);
      const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(error, outside);
      assert.deepStrictEqual(harness.steps, []);
    }),
  );

  it.effect("neither reopens nor fails nor warns while the attempt stops", () => {
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const harness = yield* scripted("stopping", {});
      const loop = yield* Effect.forkChild(harness.recovery.loop);
      yield* Queue.fail(harness.first, lost);
      yield* Fiber.join(loop);
      const report = yield* Effect.forkChild(harness.recovery.report(lost));
      yield* TestClock.adjust("1 hour");
      assert.isUndefined(report.pollUnsafe(), "the report never returns to its caller");
      assert.deepStrictEqual(harness.steps, []);
      assert.isUndefined(harness.result.pollUnsafe());
      assert.deepStrictEqual(
        logs.entries.filter(({ logLevel }) => ["WARN", "ERROR"].includes(logLevel.toUpperCase())),
        [],
      );
    }).pipe(
      Effect.provideService(ChildSessionLifecycle, { isStopping: Effect.succeed(true) }),
      Effect.provide(logs.layer),
    );
  });

  it.effect("fails the session as interrupted without a reset when the reopen fails", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("reopen-fails", { reopenFails: true });
      yield* Effect.forkChild(harness.recovery.loop);
      yield* Queue.fail(harness.first, lost);
      const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(error._tag, "SessionInterruptedError");
      assert.deepStrictEqual(harness.steps, [
        "processLost",
        "release",
        "policy reopens",
        "reopen",
        `fail: ${error.message}`,
      ]);
    }),
  );

  it.effect("reopens once when the read and an operation outside it report the same loss", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("reported-twice", {});
      yield* Effect.forkChild(harness.recovery.loop, { startImmediately: true });
      yield* harness.recovery.report(lost);
      assert.deepStrictEqual(harness.steps, [], "the loop's read recovers the loss");
      yield* Queue.fail(harness.first, lost);
      yield* Queue.offer(harness.second, { answer: "Done" });
      const result = yield* Fiber.join(harness.result);
      assert.strictEqual(result.message, "Done");
      assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 1);
    }),
  );

  it.effect("leaves a loss reported while the loop fails the session to the loop", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("reported-while-failing", {
        reopenFails: true,
        holdFail: true,
      });
      yield* Effect.forkChild(harness.recovery.loop, { startImmediately: true });
      yield* Queue.fail(harness.first, lost);
      yield* Deferred.await(harness.failing);
      yield* harness.recovery.report(lost);
      yield* Deferred.succeed(harness.failed, undefined);
      const error = yield* harness.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(error._tag, "SessionInterruptedError");
      assert.deepStrictEqual(harness.steps, [
        "processLost",
        "release",
        "policy reopens",
        "reopen",
        `fail: ${error.message}`,
      ]);
    }),
  );

  it.effect(
    "recovers a loss reported before the loop reads, and returns other failures and a local loss",
    () =>
      Effect.gen(function* () {
        const harness = yield* scripted("reported-first", {});
        const other = failure("The turn didn't start", new Error("refused"));
        const returned = yield* Effect.flip(harness.recovery.report(other));
        assert.strictEqual(returned, other);
        yield* harness.recovery.report(lost);
        yield* Effect.forkChild(harness.recovery.loop);
        yield* Queue.offer(harness.second, { answer: "Done" });
        const result = yield* Fiber.join(harness.result);
        assert.strictEqual(result.message, "Done");
        assert.deepStrictEqual(harness.steps, [
          "processLost",
          "release",
          "policy reopens",
          "reopen",
          "history of process 1",
          "processRestarted",
          "send Continue the task.",
        ]);
        const onLocal = yield* scripted("reported-first-local", { host: local });
        const returnedLoss = yield* Effect.flip(onLocal.recovery.report(lost));
        assert.strictEqual(returnedLoss, lost);
        assert.deepStrictEqual(onLocal.steps, []);
      }),
  );

  it.effect("returns a failure after the session ended, and skips a lost process", () =>
    Effect.gen(function* () {
      const harness = yield* scripted("reported-after-end", {});
      const outside = failure("The operator's operation failed", new Error("refused"));
      yield* harness.channel.fail(outside);
      const returned = yield* Effect.flip(harness.recovery.report(outside));
      assert.strictEqual(returned, outside);
      yield* harness.recovery.report(lost);
      assert.deepStrictEqual(harness.steps, []);
    }),
  );

  // Only the close of the session's scope interrupts the loop. The test holds the reset of the read
  // flag when the loop ends: `report` doesn't leave a loss to a loop that no longer reads.
  it.effect(
    "recovers a loss reported after the loop was interrupted, and logs the recovery",
    () => {
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const harness = yield* scripted("reported-after-loop", {});
        const loop = yield* Effect.forkChild(harness.recovery.loop, { startImmediately: true });
        yield* Fiber.interrupt(loop);
        yield* harness.recovery.report(lost);
        assert.strictEqual(harness.steps.filter((step) => step === "reopen").length, 1);
        assert.strictEqual(loggedTimes(logs, "The scripted harness recovered its session"), 1);
      }).pipe(Effect.provide(logs.layer));
    },
  );
});
