import { assert, describe, it } from "@effect/vitest";
import { ItemKey } from "@usine/core/item";
import { DateTime, Effect, Option } from "effect";

import { ActivityLog } from "../../src/activity/activity.ts";
import { BoardMoveRecord, BoardMoves } from "../../src/board-moves/board-moves.ts";
import { RunReader } from "../../src/run-reader/run-reader.ts";
import { lifecycleSubmission } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence, WriteFailures } from "./adapter.ts";

export const boardMovesContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} BoardMoves contract`, () => {
    it.effect("orders moves by time and insertion, filters items and includes the cutoff", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const moves = yield* BoardMoves;
          const reader = yield* RunReader;
          const revision = yield* reader.revision;
          const first = BoardMoveRecord.make({
            repository: lifecycleSubmission.repository,
            itemKey: lifecycleSubmission.itemKey,
            at: lifecycleSubmission.event.receivedAt,
            fromLane: "Ready",
            toLane: "Review",
            added: ["review"],
            removed: ["ready"],
          });
          const second = BoardMoveRecord.make({
            ...first,
            fromLane: "Review",
            toLane: "Done",
            added: ["done"],
            removed: ["review"],
            writer: Option.some({ type: "Bot", login: Option.none() }),
          });
          const earlier = BoardMoveRecord.make({
            ...first,
            at: DateTime.subtract(first.at, { seconds: 1 }),
          });
          const firstId = yield* moves.record(first);
          yield* moves.record(second);
          yield* moves.record(earlier);
          yield* moves.record(
            BoardMoveRecord.make({ ...first, itemKey: ItemKey.make("other-item") }),
          );
          const currentMoves = yield* moves.onItem(first.itemKey, first.at);
          assert.deepStrictEqual(currentMoves, [first, second]);
          const nextMoves = yield* moves.onItem(first.itemKey, earlier.at);
          assert.deepStrictEqual(nextMoves, [earlier, first, second]);
          // Both moves are of the same item and time, and only the first has an answer.
          const answer = { accepted: true, at: DateTime.add(first.at, { seconds: 1 }) };
          yield* moves.answer(firstId, answer);
          const answered = yield* moves.onItem(first.itemKey, first.at);
          assert.deepStrictEqual(answered, [
            BoardMoveRecord.make({ ...first, answer: Option.some(answer) }),
            second,
          ]);
          const currentRevision = yield* reader.revision;
          assert.deepStrictEqual(currentRevision, revision);
        }),
      ),
    );

    it.effect("stores an acceptance and the entry of its move together, and only once", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const moves = yield* BoardMoves;
          const log = yield* ActivityLog;
          const failures = yield* WriteFailures;
          const move = BoardMoveRecord.make({
            repository: lifecycleSubmission.repository,
            itemKey: lifecycleSubmission.itemKey,
            at: lifecycleSubmission.event.receivedAt,
            fromLane: "Ready",
            toLane: "Review",
            added: ["review"],
            removed: ["ready"],
          });
          const id = yield* moves.record(move);
          const answer = { accepted: true, at: move.at };
          const allow = yield* failures.rejectActivityInsert;
          yield* moves.answer(id, answer).pipe(Effect.flip);
          const unanswered = yield* moves.onItem(move.itemKey, move.at);
          assert.deepStrictEqual(unanswered, [move]);
          yield* allow;
          yield* moves.answer(id, answer);
          yield* moves.answer(id, answer);
          const { entries } = yield* log.page({
            cursor: { _tag: "Latest" },
            limit: 10,
            scope: { _tag: "Instance" },
            categories: Option.none(),
            project: Option.none(),
            itemKey: Option.none(),
            run: Option.none(),
            failed: Option.none(),
          });
          assert.deepStrictEqual(
            entries.map(({ event, at }) => ({ event, at })),
            [
              {
                event: { type: "item.moved", details: { fromLane: "Ready", toLane: "Review" } },
                at: move.at,
              },
            ],
          );
        }),
      ),
    );
  });
};
