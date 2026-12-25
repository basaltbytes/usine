import type { ItemKey } from "@usine/core/item";
import { and, asc, eq, gte } from "drizzle-orm";
import { Context, type DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { boardMoves } from "../database/schema.ts";
import { type EnginePersistenceError, persistence } from "../engine/error.ts";
import { encodeDateTime } from "../store/codec.ts";
import { BoardMoveAnswer, BoardMoveId, BoardMoveRecord, BoardMoveWriter } from "./model.ts";

const BoardMoveRow = Schema.Struct({
  repository: BoardMoveRecord.fields.repository,
  itemKey: BoardMoveRecord.fields.itemKey,
  at: Schema.DateTimeUtcFromString,
  fromLane: BoardMoveRecord.fields.fromLane,
  toLane: BoardMoveRecord.fields.toLane,
  added: BoardMoveRecord.fields.added,
  removed: BoardMoveRecord.fields.removed,
  movedBy: BoardMoveRecord.fields.movedBy,
  writer: BoardMoveRecord.fields.writer,
  answer: BoardMoveRecord.fields.answer,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(BoardMoveRow));
const encodeAdded = Schema.encodeEffect(BoardMoveRecord.fields.added);
const encodeRemoved = Schema.encodeEffect(BoardMoveRecord.fields.removed);
const encodeWriter = Schema.encodeEffect(Schema.OptionFromNullOr(BoardMoveWriter));
const encodeAnswer = Schema.encodeEffect(BoardMoveAnswer);
const decodeIds = Schema.decodeUnknownEffect(
  Schema.NonEmptyArray(Schema.Struct({ moveId: BoardMoveId })),
);

const makeBoardMoves = Effect.gen(function* () {
  const database = yield* RunDatabase;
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
      yield* Effect.annotateCurrentSpan({ moveId, accepted: answer.accepted });
      const answerJson = yield* encodeAnswer(answer);
      yield* database
        .update(boardMoves)
        .set({ answerJson })
        .where(eq(boardMoves.moveId, moveId))
        .execute();
      yield* Effect.logDebug("Stored GitHub's answer to a Board move", {
        moveId,
        accepted: answer.accepted,
      });
    }, persistence("store the answer to a board move")),
    onItem: Effect.fn("BoardMoves.onItem")(function* (itemKey: ItemKey, since: DateTime.Utc) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      const rows = yield* database
        .select({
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
        })
        .from(boardMoves)
        .where(and(eq(boardMoves.itemKey, itemKey), gte(boardMoves.movedAt, encodeDateTime(since))))
        .orderBy(asc(boardMoves.movedAt), asc(boardMoves.moveId))
        .execute();

      return (yield* decodeRows(rows, { onExcessProperty: "error" })).map((row) =>
        BoardMoveRecord.make(row),
      );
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
    /** Stores how the label requests of a recorded move ended. */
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
