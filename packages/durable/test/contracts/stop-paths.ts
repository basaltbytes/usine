import { assert, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Option } from "effect";
import { AttemptJournal } from "../../src/coordinator/journal.ts";
import { sqliteAttemptJournalLayer } from "../../src/coordinator/sqlite/store.ts";
import { coordinated, coordinator, orchestrator, sessionsStarted } from "../coordinator-support.ts";
import { recordingSink, trace } from "../support.ts";
import type { JournalAdapter } from "./adapter.ts";
import type { SqliteFixture } from "./sqlite.ts";

export const stopPaths = (adapter: JournalAdapter<SqliteFixture>) => {
  const exercise = (n?: number) =>
    Effect.gen(function* () {
      const { point, open } = yield* adapter.fixture;
      const request = coordinated("stop-path");
      const { attemptId } = request.spec;
      const recording = recordingSink();
      const start = (database: typeof point.layer) =>
        orchestrator(
          sqliteAttemptJournalLayer.pipe(Layer.provide(database), Layer.orDie, coordinator),
        );
      const snapshot = Effect.gen(function* () {
        const journal = yield* AttemptJournal;
        const found = yield* journal.load(attemptId);
        assert(Option.isSome(found));
        return found.value;
      }).pipe(Effect.provide(open));

      const first = yield* start(point.layer);
      yield* Effect.addFinalizer(() => first.stop);
      yield* first.execute(request, recording.sink);
      const child = yield* first.nextChild;
      yield* sessionsStarted(recording, 1);
      const before = yield* snapshot;
      assert.strictEqual(before.status._tag, "Open");
      assert.isEmpty(before.outbox);
      if (n !== undefined) yield* point.failAfterWrites(n);
      const cancel = first.attempts.cancel(attemptId);
      const writes = yield* point.countWrites(n === undefined ? cancel : Effect.exit(cancel));
      const crashed = yield* point.crashed;
      assert.strictEqual(crashed, n !== undefined);
      yield* first.stop;
      const keptForResume = yield* child.closed;

      const second = yield* start(point.reopen);
      yield* Effect.addFinalizer(() => second.stop);
      const live = yield* second.attempts.isLive(attemptId);
      if (live) {
        // Only a crash before cancellation commits can leave an open journal.
        assert.strictEqual(n, 1);
        assert.isTrue(keptForResume);
        assert.notInclude(trace(recording.outbound()), "Interrupted");
        yield* second.attempts.cancel(attemptId);
      } else {
        assert.isFalse(keptForResume);
      }
      const recovered = yield* second.attempts.isLive(attemptId);
      assert.isFalse(recovered);
      const pending = yield* snapshot;
      const interrupted = pending.outbox.some(({ payload }) => payload._tag === "Interrupted");
      const replay = yield* second.execute(request, recording.sink);
      const ended = yield* Fiber.await(replay);
      assert(Exit.isFailure(ended));
      assert.strictEqual((yield* Effect.flip(ended))._tag, "AgentFailure");
      yield* second.attempts.settle(attemptId);
      const after = yield* snapshot;
      assert.strictEqual(after.status._tag, "Settled");
      assert.strictEqual(after.revision, before.revision + 1);
      assert.isEmpty(after.outbox);
      const terminal = trace(recording.outbound()).filter((tag) =>
        ["Final", "Failed", "Interrupted"].includes(tag),
      );
      assert.isAtMost(terminal.length, 1);
      if (n === undefined || interrupted || terminal.length > 0)
        assert.deepStrictEqual(terminal, ["Interrupted"]);
      return writes;
    }).pipe(Effect.scoped);

  it.live(`${adapter.name} stops a canceled child across a crash at each journal write`, () =>
    Effect.gen(function* () {
      const writes = yield* exercise();
      assert.isAbove(writes, 0);
      for (let n = 1; n <= writes; n++) yield* exercise(n);
    }),
  );
};
