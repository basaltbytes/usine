// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { Effect, Fiber, Option } from "effect";
import { coordinated, coordinator, orchestrator, stored, toParent } from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase } from "./support.ts";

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
      const report = yield* Fiber.join(execution).pipe(Effect.timeoutOption("2 seconds"));
      yield* process.stop;

      assert(Option.isSome(report), "the marked answer is the report");
      assert.strictEqual(report.value.message, "[usine:outcome passed]\nReviewed.");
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
});
