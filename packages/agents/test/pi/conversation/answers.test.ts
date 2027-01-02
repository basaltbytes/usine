import { assert, describe, it } from "@effect/vitest";
import {
  Interrupt,
  OperatorMessage,
  Release,
  ReturnAnswer,
  Steer,
} from "@usine/core/attempt/channel";
import { Effect, Fiber, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { BACKGROUND_TURN_GRACE } from "../../../src/harness/conversation/background.ts";
import { ConversationFactory } from "../../../src/harness/conversation/conversation.ts";
import { ChildProcessLost } from "../../../src/child-host/loss.ts";
import {
  AgentResultError,
  type AgentSessionError,
  SessionOperationError,
} from "../../../src/runtime.ts";
import { CONTINUATION_TURN, taskTurn } from "../../../src/harness/user-turn.ts";
import { capturedLogs, child, ciWatch, conversation, logged, noDelivery } from "./fixture.ts";

describe("answers to the operator", () => {
  /** Returns a held child that finished its task turn and waits idle after one tool call. */
  const heldAfterWork = (id: string) =>
    Effect.gen(function* () {
      const session = yield* conversation(child(id));
      yield* session.intervene(OperatorMessage.make({ message: "Wait for me." }), noDelivery);
      yield* session.read((yield* session.unread).map(({ id }) => id));
      yield* session.runTool("call-1");
      yield* session.finish("Opened the pull request.");
      return session;
    });

  it.effect("marks a final answer that replies to the operator's message", () =>
    Effect.gen(function* () {
      const session = yield* heldAfterWork("answered");
      yield* session.intervene(
        OperatorMessage.make({ message: "Why did you skip the tests?" }),
        noDelivery,
      );
      yield* session.finish("The tests need a database.");
      yield* session.intervene(Release.make(), noDelivery);
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, "The tests need a database.");
      assert.isTrue(result.answeredOperator);
    }),
  );

  it.effect("doesn't mark an answer when a tool call followed the operator's input", () =>
    Effect.gen(function* () {
      const session = yield* heldAfterWork("worked-after");
      yield* session.intervene(Steer.make({ message: "Run the tests too." }), noDelivery);
      yield* session.runTool("call-2");
      yield* session.finish("The tests pass.");
      yield* session.intervene(Release.make(), noDelivery);
      assert.isFalse((yield* Fiber.join(session.result)).answeredOperator);
    }),
  );

  it.effect("doesn't mark an answer when a vendor callback queued a later tool call", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("vendor-tool"));
      yield* session.intervene(Steer.make({ message: "What changed?" }), noDelivery);
      yield* session.read((yield* session.unread).map(({ id }) => id));
      yield* session.runToolUnsafe("call-1");
      yield* session.finish("Only the lockfile changed.");
      assert.isFalse((yield* Fiber.join(session.result)).answeredOperator);
    }),
  );

  it.effect("counts a read at the tool-call count that the harness captured", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("captured-read"));
      yield* session.intervene(Steer.make({ message: "What changed?" }), noDelivery);
      const captured = yield* session.toolCalls;
      // A tool call that the harness started before the forked read ran.
      yield* session.runTool("call-1");
      yield* session.read(
        (yield* session.unread).map(({ id }) => id),
        captured,
      );
      yield* session.finish("Only the lockfile changed.");
      assert.isFalse((yield* Fiber.join(session.result)).answeredOperator);
    }),
  );

  it.effect("keeps the later of two reads when the harness reports an earlier one last", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("later-read"));
      yield* session.intervene(Steer.make({ message: "Check the lockfile." }), noDelivery);
      yield* session.intervene(Steer.make({ message: "Check the tests." }), noDelivery);
      const [first, second] = yield* session.unread;
      assert(first !== undefined && second !== undefined);
      yield* session.runTool("call-1");
      const captured = yield* session.toolCalls;
      yield* session.runTool("call-2");
      yield* session.read([first.id]);
      // A forked read that the harness captured before the second tool call runs last.
      yield* session.read([second.id], captured);
      yield* session.finish("Both are fine.");
      assert.lengthOf(session.ownTurns, 1, "the answer replies to the first steer");
    }),
  );

  // A turn's result acknowledges input that the turn folded in at the first tool result after the
  // input was queued, or at its end.
  for (const { name, before, after, answered } of [
    {
      name: "goes on after an answer to a steer that a turn folded in at the next tool result",
      before: [],
      after: ["call-1"],
      answered: true,
    },
    {
      name: "returns an answer to a steer that a turn folded in before a later tool call",
      before: [],
      after: ["call-1", "call-2"],
      answered: false,
    },
  ])
    it.effect(name, () =>
      Effect.gen(function* () {
        const session = yield* conversation(child("turn-read"));
        for (const callId of before) yield* session.runToolRound(callId);
        yield* session.intervene(Steer.make({ message: "Run the tests too." }), noDelivery);
        for (const callId of after) yield* session.runToolRound(callId);
        yield* session.read(
          (yield* session.unread).map(({ id }) => id),
          "turn",
        );
        yield* session.finish("The tests pass.");
        assert.lengthOf(session.ownTurns, answered ? 1 : 0);
      }),
    );

  it.effect("reads several messages of one turn at the latest point that it folded one in", () =>
    Effect.gen(function* () {
      for (const { later, answered } of [
        { later: false, answered: true },
        { later: true, answered: false },
      ]) {
        const session = yield* conversation(child(`turn-reads-${String(later)}`));
        yield* session.intervene(Steer.make({ message: "Check the lockfile." }), noDelivery);
        // The turn folds in the first steer here, and the second one at the next tool result.
        yield* session.runToolRound("call-1");
        yield* session.intervene(Steer.make({ message: "Check the tests." }), noDelivery);
        yield* session.runToolRound("call-2");
        if (later) yield* session.runToolRound("call-3");
        yield* session.read(
          (yield* session.unread).map(({ id }) => id),
          "turn",
        );
        yield* session.finish("Both are fine.");
        assert.lengthOf(session.ownTurns, answered ? 1 : 0);
      }
    }),
  );

  it.effect("doesn't mark an answer after the harness's own continuation input", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("continued"));
      yield* session.intervene(Steer.make({ message: "What changed?" }), noDelivery);
      yield* session.read((yield* session.unread).map(({ id }) => id));
      yield* session.recover([], () => Effect.succeed("queued" as const));
      yield* session.finish("Done.");
      assert.isFalse((yield* Fiber.join(session.result)).answeredOperator);
    }),
  );

  it.effect("keeps the answer to the operator of an idle report restored under a Hold", () =>
    Effect.gen(function* () {
      const answered = yield* heldAfterWork("idle-answer");
      yield* answered.intervene(OperatorMessage.make({ message: "Why?" }), noDelivery);
      yield* answered.events;
      yield* answered.finish("The tests need a database.");
      const [idle] = yield* answered.events;
      assert(idle?._tag === "SessionIdle");
      assert.isTrue(idle.answeredOperator);

      // A restart restores the stored idle report and whether it answered the operator.
      const restored = yield* conversation(child("idle-answer-restored"), {
        held: true,
        idle: idle.message,
        idleAnsweredOperator: idle.answeredOperator,
      });
      yield* restored.intervene(Release.make(), noDelivery);
      const result = yield* Fiber.join(restored.result);
      assert.strictEqual(result.message, "The tests need a database.");
      assert.isTrue(result.answeredOperator);
    }),
  );

  /** Returns a child that works on its task and read `message` after its last tool call. */
  const asked = (
    id: string,
    message: Steer | OperatorMessage = Steer.make({ message: "What changed?" }),
    limit: Option.Option<number> = Option.none(),
  ) =>
    Effect.gen(function* () {
      const session = yield* conversation(child(id), {}, limit);
      yield* session.runTool("call-1");
      yield* session.intervene(message, noDelivery);
      yield* session.read((yield* session.unread).map(({ id }) => id));
      return session;
    });

  // Catches a session that ends in the middle of its task with a reply as its report (#159).
  it.effect.each([
    { action: "a steer", message: Steer.make({ message: "What changed?" }) },
    {
      action: "an operator message whose Hold was released",
      message: OperatorMessage.make({ message: "What changed?" }),
    },
  ])("goes on with the task after an answer to $action", ({ message }) => {
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const session = yield* asked("replied", message);
      if (message._tag === "OperatorMessage") yield* session.intervene(Release.make(), noDelivery);
      yield* session.events;
      yield* session.finish("Only the lockfile changed.");
      assert.deepStrictEqual(session.ownTurns, [CONTINUATION_TURN]);
      assert.isUndefined(session.result.pollUnsafe(), "the reply isn't the report");
      const events = yield* session.events;
      assert.deepStrictEqual(events, [], "the transcript shows no message from usine");
      assert.isTrue(logged(logs, "starting a turn that goes on with the task"));
      yield* session.runTool("call-2");
      yield* session.finish("Opened the pull request.");
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, "Opened the pull request.");
      assert.isFalse(result.answeredOperator);
    }).pipe(Effect.provide(logs.layer));
  });

  it.effect("goes on with the task after an answer to a steer that reached an ended turn", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("replied-after-turn"));
      yield* session.reportBackground(Option.some([ciWatch]));
      yield* session.finish("Watching CI");
      yield* session.intervene(Steer.make({ message: "Is CI green?" }), noDelivery);
      assert.deepStrictEqual(session.turns, [{ message: "Is CI green?", activity: "idle" }]);
      yield* session.turnStarted;
      yield* session.reportBackground(Option.some([]));
      yield* session.settle(Option.some(Result.succeed("Yes.")));
      assert.deepStrictEqual(session.ownTurns, [CONTINUATION_TURN]);
      const settled = yield* session.settle(Option.some(Result.succeed("Merged.")));
      assert.isTrue(settled, "the answered steer no longer asks for a turn");
      assert.strictEqual((yield* Fiber.join(session.result)).message, "Merged.");
    }),
  );

  // Catches a loop of continuations, and a later message that ends the session.
  it.effect("goes on once for each message", () =>
    Effect.gen(function* () {
      const session = yield* asked("replied-twice");
      yield* session.finish("Only the lockfile changed.");
      yield* session.intervene(Steer.make({ message: "Why?" }), noDelivery);
      yield* session.read((yield* session.unread).map(({ id }) => id));
      yield* session.finish("A dependency moved.");
      assert.lengthOf(session.ownTurns, 2);
      yield* session.finish("The task is done.");
      assert.lengthOf(session.ownTurns, 2);
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, "The task is done.");
      assert.isFalse(result.answeredOperator);
    }),
  );

  // Catches a blocked run that gets a second turn.
  it.effect.each([
    { reply: "[usine:blocked]\nNo access.", ends: "AgentBlockedError" },
    { reply: "[usine:question]\nWhich branch?", ends: "AgentQuestionError" },
    { reply: "[usine:outcome passed]\nReviewed.", ends: "[usine:outcome passed]\nReviewed." },
  ])("returns a reply with a report marker at once: $ends", ({ reply, ends }) =>
    Effect.gen(function* () {
      const session = yield* asked("marked");
      yield* session.finish(reply);
      assert.deepStrictEqual(session.ownTurns, []);
      const ended = yield* session.result.pipe(
        Fiber.join,
        Effect.match({ onSuccess: ({ message }) => message, onFailure: ({ _tag }) => _tag }),
      );
      assert.strictEqual(ended, ends);
    }),
  );

  // Catches a supervised session that goes on without the operator.
  it.effect.each(["held", "paused"] as const)("waits after a reply while it is %s", (by) =>
    Effect.gen(function* () {
      const session = yield* asked(
        "supervised",
        by === "held" ? OperatorMessage.make({ message: "What changed?" }) : undefined,
      );
      if (by === "paused") yield* session.intervene(Interrupt.make(), noDelivery);
      yield* session.finish("Only the lockfile changed.");
      const idle = yield* session.isIdle;
      assert.isTrue(idle);
      assert.deepStrictEqual(session.ownTurns, []);
      assert.isUndefined(session.result.pollUnsafe());
    }),
  );

  // Catches a reply that ends the session because background work ran after it.
  it.effect.each([
    { end: "the work ended", goesOn: true },
    { end: "the wait passed its limit", goesOn: false },
    { end: "the operator asked for the answer", goesOn: false },
  ])("decides on a reply that waited for background work once $end", ({ end, goesOn }) =>
    Effect.gen(function* () {
      const session = yield* asked("waited", undefined, Option.some(10));
      yield* session.reportBackground(Option.some([ciWatch]));
      yield* session.finish("CI still runs.");
      assert.deepStrictEqual(session.ownTurns, [], "the reply waits for the work");
      if (goesOn) {
        yield* session.reportBackground(Option.some([]));
        yield* session.emitted;
        yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
        // The wait ends in the transcript, or the next turn shows as waiting for background work.
        const emitted = yield* session.emitted;
        assert.deepStrictEqual(emitted, ["AnswerWaitEnded"]);
      } else if (end === "the wait passed its limit") yield* TestClock.adjust("10 minutes");
      else yield* session.intervene(ReturnAnswer.make(), noDelivery);
      if (goesOn) {
        assert.deepStrictEqual(session.ownTurns, [CONTINUATION_TURN]);
        yield* session.finish("CI passed.");
      }
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, goesOn ? "CI passed." : "CI still runs.");
      assert.strictEqual(result.answeredOperator, !goesOn);
      assert.lengthOf(session.ownTurns, goesOn ? 1 : 0);
    }),
  );

  /** Returns a child that read a steer and whose continuation the harness fails with `error`. */
  const askedFailing = (id: string, error: AgentSessionError) =>
    Effect.gen(function* () {
      const make = yield* ConversationFactory;
      const factory: typeof make = (options) =>
        make({ ...options, startOwnTurn: () => Effect.fail(error) });
      return yield* asked(id).pipe(Effect.provideService(ConversationFactory, factory));
    });

  // Catches a session that never ends because the send ran in a wait timer.
  it.effect.each([
    AgentResultError.make({ sessionId: Option.none(), message: "The harness refused the input" }),
    SessionOperationError.make({
      operation: "steer",
      sessionId: Option.none(),
      message: "The request timed out",
      cause: new Error("timeout"),
    }),
  ])("fails on $_tag from the continuation after background work ended", (refused) =>
    Effect.gen(function* () {
      const session = yield* askedFailing("refused", refused);
      yield* session.reportBackground(Option.some([ciWatch]));
      yield* session.finish("CI still runs.");
      yield* session.reportBackground(Option.some([]));
      yield* TestClock.adjust(BACKGROUND_TURN_GRACE);
      const failure = yield* session.result.pipe(Fiber.join, Effect.flip);
      assert.strictEqual(failure, refused);
    }),
  );

  // Catches a session that fails in place of the recovery that its harness starts.
  it.effect("leaves a process lost during the continuation to the harness", () =>
    Effect.gen(function* () {
      const message = "The process exited";
      const cause = ChildProcessLost.make({ exitCode: 1, stderrTail: "" });
      const lost = SessionOperationError.make({
        operation: "steer",
        sessionId: Option.none(),
        message,
        cause,
      });
      const session = yield* askedFailing("lost-during-continuation", lost);
      const failure = yield* session.finish("Only the lockfile changed.").pipe(Effect.flip);
      assert.strictEqual(failure, lost);
      const ended = yield* session.channel.isTerminal;
      assert.isFalse(ended, "the harness still recovers the session");
    }),
  );

  const failed = AgentResultError.make({ sessionId: Option.none(), message: "The child failed" });

  // Catches a turn that a harness runs for a session that failed while its answer arrived.
  it.effect("starts no turn after a reply of a session that failed", () =>
    Effect.gen(function* () {
      const session = yield* asked("replied-after-failure");
      yield* session.channel.fail(failed);
      yield* session.finish("Only the lockfile changed.");
      assert.deepStrictEqual(session.ownTurns, []);
    }),
  );

  // Catches a wait limit that closes the harness, or idles, after the session failed.
  it.effect("does nothing at the wait limit of a session that failed", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("limit-after-failure"), {}, Option.some(1));
      yield* session.reportBackground(Option.some([ciWatch]));
      yield* session.finish("CI still runs.");
      yield* session.channel.fail(failed);
      yield* TestClock.adjust("1 minute");
      const stopped = yield* session.stopped;
      assert.isFalse(stopped);
    }),
  );

  // Catches a held child whose reply ends the attempt, because its answer came before the Release.
  it.effect("goes on with the task after a steer that released the Hold", () =>
    Effect.gen(function* () {
      const session = yield* heldAfterWork("steer-releases");
      const state = yield* session.intervene(
        Steer.make({ message: "Why?", release: true }),
        noDelivery,
      );
      assert.isFalse(state.held);
      yield* session.finish("The tests need a database.");
      assert.deepStrictEqual(session.ownTurns, [CONTINUATION_TURN]);
      yield* session.finish("Opened the pull request.");
      assert.strictEqual((yield* Fiber.join(session.result)).message, "Opened the pull request.");
    }),
  );

  // Catches a restart that returns a reply which waits for the operator as the report.
  it.effect("waits after a restart with a reply that no turn followed", () =>
    Effect.gen(function* () {
      const session = yield* conversation(child("reply-restored"), {
        idle: Option.some("Because."),
        idleAnsweredOperator: true,
      });
      assert.isUndefined(session.result.pollUnsafe());
      const idle = yield* session.isIdle;
      assert.isTrue(idle);
      yield* session.intervene(Release.make(), noDelivery);
      const result = yield* Fiber.join(session.result);
      assert.strictEqual(result.message, "Because.");
      assert.isTrue(result.answeredOperator);
    }),
  );

  // Catches a second continuation when the harness process is lost after the reply.
  it.effect("leaves the continuation to the recovery that runs", () =>
    Effect.gen(function* () {
      const session = yield* asked("replied-while-lost");
      yield* session.processLost;
      yield* session.finish("Only the lockfile changed.");
      assert.deepStrictEqual(session.ownTurns, []);
      assert.isUndefined(session.result.pollUnsafe(), "the reply isn't the report");
      const sent: Array<string> = [];
      yield* session.processRestarted;
      yield* session.recover([], (message) =>
        Effect.sync(() => {
          sent.push(message);
          return "queued" as const;
        }),
      );
      assert.deepStrictEqual(sent, [taskTurn("Continue the task.")]);
      yield* session.finish("The task is done.");
      assert.strictEqual((yield* Fiber.join(session.result)).message, "The task is done.");
    }),
  );
});
