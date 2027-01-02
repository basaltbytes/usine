// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Effect, Fiber, Layer, Option } from "effect";
import { AttemptJournal } from "../src/coordinator/journal.ts";
import {
  afterApplying,
  coordinated,
  coordinator,
  coordinatorOver,
  orchestrator,
  saveSession,
  stored,
  toParent,
  until,
  withoutEvent,
  workAndReply,
} from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase, trace } from "./support.ts";

describe("event-driven coordinator, after a child's answer to operator input", () => {
  // Catches an attempt that ends with the agent's answer to the guard, before the agent's work.
  it.live("ends with the report that follows an answer to the runaway guard", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("input/guard-answer");
      const process = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* process.execute(request, recordingSink().sink);
      const child = yield* process.nextChild;
      const warning = AttemptChannel.Steer.make({
        message: "85 of 100 tokens used by this Attempt; commit and push your work now.",
      });
      yield* process.attempts.intervene(request.spec.attemptId, toParent(warning, "engine"));
      yield* child.reply("I'll push now.");
      yield* child.reply("Pushed the work.");
      const report = yield* Fiber.join(execution);
      yield* process.stop;

      assert.strictEqual(report.message, "Pushed the work.");
      assert.isFalse(report.answeredOperator);
    }).pipe(Effect.scoped),
  );

  // Catches a test double that goes on with the task where a harness returns the report.
  it.live("ends with an answer to the runaway guard that has a report marker", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("input/guard-marker");
      const process = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* process.execute(request, recordingSink().sink);
      const child = yield* process.nextChild;
      const warning = AttemptChannel.Steer.make({ message: "Commit and push your work now." });
      yield* process.attempts.intervene(request.spec.attemptId, toParent(warning, "engine"));
      yield* child.reply("[usine:outcome passed]\nReviewed.");
      const report = yield* Fiber.join(execution);
      yield* process.stop;

      assert.strictEqual(report.message, "[usine:outcome passed]\nReviewed.");
    }).pipe(Effect.scoped),
  );

  // Catches a held child whose fast answer to the message box ends the Attempt.
  it.live("goes on after the answer to a steer that ends the Hold", () =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("input/steer-release");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const process = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* process.execute(request, recording.sink);
      const child = yield* process.nextChild;
      yield* process.attempts.intervene(
        attemptId,
        toParent(AttemptChannel.OperatorMessage.make({ message: "Why skip the tests?" })),
      );
      yield* child.reply("The tests need a database.");
      yield* process.attempts.intervene(
        attemptId,
        toParent(AttemptChannel.Steer.make({ message: "Use the fixture.", release: true })),
      );
      const released = yield* stored(database, attemptId);
      yield* child.reply("I'll use it.");
      yield* child.reply("Ran the tests.");
      const report = yield* Fiber.join(execution);
      yield* process.stop;

      assert.deepStrictEqual(
        Option.map(released, ({ supervision }) => supervision),
        Option.some([]),
      );
      assert.strictEqual(report.message, "Ran the tests.");
      assert.isFalse(report.answeredOperator);
    }).pipe(Effect.scoped),
  );

  // Catches a restart that ends the Attempt with the report from before the message, because the end
  // of the Hold, the message, or the end of the idle report was missing from the journal.
  it.live.each([
    { stop: "before the child gets it", idle: true },
    { stop: "after the child queued it", idle: true },
    { stop: "after the child read it", idle: false },
  ])("goes on with a steer that ended the Hold when the process dies $stop", ({ stop, idle }) =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const request = coordinated("input/steer-restart");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const question = AttemptChannel.OperatorMessage.make({ message: "Did you run the tests?" });
      const steer = AttemptChannel.Steer.make({ message: "Also check CI.", release: true });
      let steering = false;
      let dead = false;
      /** Ends the process at `point`: nothing that it does later reaches the journal. */
      const diesAt = (point: string) =>
        Effect.suspend(() => {
          if (!steering || stop !== point) return Effect.void;
          dead = true;
          return Effect.interrupt;
        });
      const write = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.suspend(() => (dead ? Effect.interrupt : effect));
      const dying = (journal: Layer.Layer<AttemptJournal>) =>
        Layer.effect(
          AttemptJournal,
          Effect.map(Effect.service(AttemptJournal), (inner) =>
            AttemptJournal.of({
              ...inner,
              supervise: (...change) => write(inner.supervise(...change)),
              saveProgress: (...change) => write(inner.saveProgress(...change)),
              queueInput: (...input) =>
                write(inner.queueInput(...input)).pipe(
                  Effect.andThen(diesAt("before the child gets it")),
                ),
              forgetInput: (...input) =>
                write(inner.forgetInput(...input)).pipe(
                  Effect.tap(() => diesAt("after the child read it")),
                ),
            }),
          ),
        ).pipe(Layer.provide(journal));
      const children = afterApplying((applied) =>
        diesAt("after the child queued it").pipe(Effect.as(applied)),
      ).pipe(withoutEvent("SessionResumed"));
      const first = yield* orchestrator(
        sqliteJournal(database).pipe(dying, coordinatorOver(children)),
      );
      yield* first.execute(request, recording.sink);
      const working = yield* first.nextChild;
      yield* saveSession(working, request);
      yield* first.attempts.intervene(attemptId, toParent(question));
      yield* workAndReply(working, "Finished work.");
      yield* until(() => trace(recording.outbound()).includes("child.SessionIdle"));
      steering = true;
      yield* first.attempts.intervene(attemptId, toParent(steer)).pipe(Effect.exit);
      yield* first.stop;

      const second = yield* orchestrator(sqliteJournal(database).pipe(coordinator));
      const execution = yield* second.execute(request, recording.sink);
      const resumed = yield* second.nextChild;
      yield* resumed.reply("Checked CI.");
      const report = yield* Fiber.join(execution);
      yield* second.stop;

      assert.isFalse(resumed.request.held);
      assert.deepStrictEqual(
        resumed.request.idle,
        idle ? Option.some("Finished work.") : Option.none(),
      );
      assert.deepStrictEqual(
        resumed.request.unread.map(({ message }) => message),
        idle ? ["Also check CI."] : [],
      );
      assert.strictEqual(report.message, "Checked CI.");
      assert.lengthOf(
        trace(recording.outbound()).filter((entry) => entry === "Final"),
        1,
      );
    }).pipe(Effect.scoped),
  );
});
