import { assert, describe, it } from "@effect/vitest";
import { AttemptId } from "@usine/core/attempt";
import * as AttemptChannel from "@usine/core/attempt/channel";
import { WorkerName } from "@usine/core/worker";
import { Context, DateTime, Effect, Fiber, Layer, Option } from "effect";
import { AttemptRuntime } from "../src/attempt-runtime.ts";
import { AttemptJournal } from "../src/coordinator/journal.ts";
import { layer, StubChildren } from "../src/testing.ts";
import { coordinated } from "./coordinator-support.ts";
import { recordingSink, sqliteJournal, temporaryDatabase, trace } from "./support.ts";

/**
 * An Attempt that an earlier version started with a Pi parent has no attempt journal row. The
 * engine then reads it as an Attempt whose parent task is gone: startup salvages its checkout, and
 * the Run starts its next Attempt.
 */
describe("event-driven coordinator for an Attempt without a journal", () => {
  /** Runs `use` on the coordinator over a SQLite journal, and returns the journal's row after. */
  const withoutJournal = <A, E>(
    attemptId: string,
    use: (
      attempts: AttemptRuntime["Service"],
      attemptId: AttemptId,
    ) => Effect.Effect<A, E, StubChildren>,
  ) =>
    Effect.gen(function* () {
      const database = yield* temporaryDatabase;
      const id = AttemptId.make(attemptId);
      const result = yield* Effect.flatMap(Effect.service(AttemptRuntime), (attempts) =>
        use(attempts, id),
      ).pipe(Effect.provide(layer({ journal: sqliteJournal(database) })));
      const stored = yield* Effect.flatMap(Effect.service(AttemptJournal), (journal) =>
        journal.load(id),
      ).pipe(Effect.provide(sqliteJournal(database)));
      return { result, stored };
    });

  it.live("reads the Attempt as not live, unfinished, and without a stored request", () =>
    Effect.gen(function* () {
      const { result } = yield* withoutJournal("unknown/reads", (attempts, attemptId) =>
        Effect.all({
          live: attempts.isLive(attemptId),
          finished: attempts.finished(attemptId),
          request: attempts.request(attemptId),
          unsupervised: attempts.unsupervised(attemptId),
        }),
      );

      assert.isFalse(result.live);
      assert.isTrue(Option.isNone(result.finished));
      assert.isTrue(Option.isNone(result.request));
      assert.isTrue(Option.isNone(result.unsupervised));
    }).pipe(Effect.scoped),
  );

  it.live("cancels and settles the Attempt without a change", () =>
    Effect.gen(function* () {
      const { result, stored } = yield* withoutJournal("unknown/stops", (attempts, attemptId) =>
        Effect.gen(function* () {
          yield* attempts.cancel(attemptId);
          yield* attempts.settle(attemptId);
          return yield* Effect.all({
            live: attempts.isLive(attemptId),
            finished: attempts.finished(attemptId),
          });
        }),
      );

      assert.isFalse(result.live);
      assert.isTrue(Option.isNone(result.finished));
      assert.isTrue(Option.isNone(stored), "a cancel or settle opens no journal");
    }).pipe(Effect.scoped),
  );

  it.live("refuses operator input because the Attempt has no live channel", () =>
    Effect.gen(function* () {
      const { result, stored } = yield* withoutJournal("unknown/input", (attempts, attemptId) =>
        attempts
          .intervene(
            attemptId,
            AttemptChannel.Intervention.make({
              operator: "octocat",
              target: AttemptChannel.ParentTarget.make(),
              action: AttemptChannel.Steer.make({ message: "Keep going." }),
            }),
          )
          .pipe(Effect.flip),
      );

      assert.strictEqual(result._tag, "AgentFailure");
      assert.strictEqual(result.message, "This attempt has no live channel");
      assert.isTrue(Option.isNone(stored));
    }).pipe(Effect.scoped),
  );

  it.live("keeps a Worker notice until the Attempt's execute call, which it waits for", () =>
    Effect.gen(function* () {
      const request = coordinated("unknown/notice");
      const attemptId = request.spec.attemptId;
      const recording = recordingSink();
      const context = yield* Layer.build(layer());
      const attempts = Context.get(context, AttemptRuntime);
      const attached = yield* Effect.forkChild(attempts.attached(attemptId));
      yield* attempts.notify(
        attemptId,
        AttemptChannel.WorkerUnresponsive.make({
          worker: WorkerName.make("local"),
          lastAnsweredAt: DateTime.makeUnsafe("2026-11-11T08:59:00Z"),
          reason: "probe timed out",
        }),
      );
      const beforeExecute = yield* Fiber.join(attached).pipe(Effect.timeoutOption("50 millis"));
      const execution = yield* Effect.forkChild(attempts.execute(request, recording.sink));
      const child = yield* Context.get(context, StubChildren).next;
      const afterExecute = yield* Fiber.join(attached).pipe(Effect.timeoutOption("1 second"));
      yield* child.reply("Done.");
      yield* Fiber.join(execution);

      assert.isTrue(Option.isNone(beforeExecute), "attached waits for the execute call");
      assert.isTrue(Option.isSome(afterExecute));
      assert.deepStrictEqual(trace(recording.outbound()).slice(0, 2), [
        "Started",
        "WorkerUnresponsive",
      ]);
    }).pipe(Effect.scoped),
  );
});
