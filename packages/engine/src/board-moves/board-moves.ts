import { ChangeBus } from "@usine/core/changes";
import type { ItemKey } from "@usine/core/item";
import { and, asc, eq, gte, isNull } from "drizzle-orm";
import { Context, type DateTime, Effect, Layer, Option, Schema } from "effect";
import { memberActor } from "../activity/model.ts";
import { activityWrites } from "../activity/queries.ts";
import { RunDatabase } from "../database/database.ts";
import { boardMoves } from "../database/schema.ts";
import { type EnginePersistenceError, persistence } from "../engine/error.ts";
import { changeTransaction } from "../store/changes.ts";
import { encodeDateTime } from "../store/codec.ts";
import { BoardMoveAnswer, BoardMoveId, BoardMoveRecord, BoardMoveWriter } from "./model.ts";

const BoardMoveRow = Schema.Struct({
  ...BoardMoveRecord.fields,
  at: Schema.DateTimeUtcFromString,
});
const selection = {
  repository: boardMoves.repository,
  itemKey: boardMoves.itemKey,
  at: boardMoves.movedAt,
  fromLane: boardMoves.fromLane,
  toLane: boardMoves.toLane,
  added: boardMoves.addedJson,
  removed: boardMoves.removedJson,
  movedBy: boardMoves.movedBy,
  writer: boardMoves.writerJson,
  answer: boardMoves.answerJson,
};
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(BoardMoveRow));
const storedMoves = (rows: ReadonlyArray<unknown>) =>
  decodeRows(rows, { onExcessProperty: "error" }).pipe(
    Effect.map((moves) => moves.map((move) => BoardMoveRecord.make(move))),
  );

const encodeAdded = Schema.encodeEffect(BoardMoveRecord.fields.added);
const encodeRemoved = Schema.encodeEffect(BoardMoveRecord.fields.removed);
const encodeWriter = Schema.encodeEffect(Schema.OptionFromNullOr(BoardMoveWriter));
const encodeAnswer = Schema.encodeEffect(BoardMoveAnswer);
const decodeIds = Schema.decodeUnknownEffect(
  Schema.NonEmptyArray(Schema.Struct({ moveId: BoardMoveId })),
);

const makeBoardMoves = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  return {
    record: Effect.fn("BoardMoves.record")(function* (move: BoardMoveRecord) {
      yield* Effect.annotateCurrentSpan({ repository: move.repository, itemKey: move.itemKey });
      const addedJson = yield* encodeAdded(move.added);
      const removedJson = yield* encodeRemoved(move.removed);
      const writerJson = yield* encodeWriter(move.writer);
      const stored = yield* database
        .insert(boardMoves)
        .values({
          repository: move.repository,
          itemKey: move.itemKey,
          movedAt: encodeDateTime(move.at),
          fromLane: move.fromLane,
          toLane: move.toLane,
          addedJson: addedJson,
          removedJson: removedJson,
          movedBy: Option.getOrNull(move.movedBy),
          writerJson,
        })
        .returning({ moveId: boardMoves.moveId })
        .execute();
      const [{ moveId }] = yield* decodeIds(stored);
      yield* Effect.logDebug("Recorded a Board move before writing its labels", {
        repository: move.repository,
        itemKey: move.itemKey,
        at: encodeDateTime(move.at),
        fromLane: move.fromLane,
        toLane: move.toLane,
      });
      return moveId;
    }, persistence("record board move")),
    answer: Effect.fn("BoardMoves.answer")(function* (
      moveId: BoardMoveId,
      answer: BoardMoveAnswer,
    ) {
      const { accepted } = answer;
      yield* Effect.annotateCurrentSpan({ moveId, accepted });
      const answerJson = yield* encodeAnswer(answer);
      yield* changeTransaction(
        database,
        bus,
      )((transaction, record) =>
        Effect.gen(function* () {
          const rows = yield* transaction
            .update(boardMoves)
            .set({ answerJson })
            .where(and(eq(boardMoves.moveId, moveId), isNull(boardMoves.answerJson)))
            .returning(selection)
            .execute();
          const [move] = yield* storedMoves(rows);
          if (move === undefined) {
            yield* Effect.logInfo("Answer to a Board move skipped; the move has one", {
              moveId,
              accepted,
            });
            return;
          }
          const { itemKey, fromLane, toLane } = move;
          if (!accepted) {
            yield* Effect.logInfo(
              "Board move left out of the activity log; usine doesn't know that GitHub accepted it",
              { moveId, itemKey },
            );
            return;
          }
          yield* activityWrites(transaction, record).append({
            event: { type: "item.moved", details: { fromLane, toLane } },
            at: move.at,
            actor: memberActor(move.movedBy),
            repository: Option.some(move.repository),
            itemKey: Option.some(itemKey),
            run: Option.none(),
            loop: Option.none(),
            onceKey: Option.none(),
          });
          yield* Effect.logInfo("Board move added to the activity log; GitHub accepted it", {
            moveId,
            itemKey,
          });
        }),
      );
    }, persistence("store the answer to a board move")),
    onItem: Effect.fn("BoardMoves.onItem")(function* (itemKey: ItemKey, since: DateTime.Utc) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const rows = yield* database
        .select(selection)
        .from(boardMoves)
        .where(and(eq(boardMoves.itemKey, itemKey), gte(boardMoves.movedAt, encodeDateTime(since))))
        .orderBy(asc(boardMoves.movedAt), asc(boardMoves.moveId))
        .execute();
      return yield* storedMoves(rows);
    }, persistence("read board moves")),
  } as const;
});

/**
 * The service that records the operator's Board moves, so their label changes aren't attributed
 * to an Agent. Each move is recorded before its labels are sent.
 */
export class BoardMoves extends Context.Service<
  BoardMoves,
  {
    /**
     * Records a move before it's sent to GitHub, without its `answer`. If recording fails, nothing
     * was sent.
     */
    readonly record: (move: BoardMoveRecord) => Effect.Effect<BoardMoveId, EnginePersistenceError>;
    /**
     * Stores how the label requests of a recorded move ended and, for an accepted move, adds its
     * `item.moved` entry to the activity log in the same transaction. Skips a move that has an
     * answer.
     */
    readonly answer: (
      moveId: BoardMoveId,
      answer: BoardMoveAnswer,
    ) => Effect.Effect<void, EnginePersistenceError>;
    /** Returns the Item's moves at or after `since`, oldest first. */
    readonly onItem: (
      itemKey: ItemKey,
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<BoardMoveRecord>, EnginePersistenceError>;
  }
>()("@usine/engine/board-moves/board-moves/BoardMoves") {
  /** Stores board moves in the supplied runtime database for attribution of label changes. */
  static readonly layer = Layer.effect(BoardMoves, makeBoardMoves);
}

export { BoardMoveAnswer, BoardMoveId, BoardMoveRecord, BoardMoveWriter } from "./model.ts";
