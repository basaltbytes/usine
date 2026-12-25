import { ChangeBus } from "@usine/core/changes";
import type { ItemKey } from "@usine/core/item";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import { boardMoves } from "../database/schema.ts";
import { type EnginePersistenceError, persistence } from "../engine/error.ts";
import { changeTransaction } from "../store/changes.ts";
import { encodeDateTime } from "../store/codec.ts";
import { type BoardMoveAnswer, BoardMoveId, BoardMoveRecord, BoardMoveWriter } from "./model.ts";
import { boardMoveWrites, movesOnItem, unansweredMoves } from "./queries.ts";

const encodeAdded = Schema.encodeEffect(BoardMoveRecord.fields.added);
const encodeRemoved = Schema.encodeEffect(BoardMoveRecord.fields.removed);
const encodeWriter = Schema.encodeEffect(Schema.OptionFromNullOr(BoardMoveWriter));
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
      yield* Effect.annotateCurrentSpan({ moveId, accepted: answer.accepted });
      yield* changeTransaction(
        database,
        bus,
      )((transaction, record) => boardMoveWrites(transaction, record).settle(moveId, answer));
    }, persistence("store the answer to a board move")),
    onItem: Effect.fn("BoardMoves.onItem")(function* (itemKey: ItemKey, since: DateTime.Utc) {
      yield* Effect.annotateCurrentSpan({ itemKey });
      return (yield* movesOnItem(database, itemKey, since)).map(({ move }) => move);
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
     * Stores how the label requests of a recorded move ended, and in the same transaction the
     * activity entries that depend on it: `item.moved` for an accepted move, and for a refused one
     * the label changes that a read already saw. Skips a move that has an answer.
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

/**
 * Settles, when the engine starts, the moves whose answer usine stopped before it could store. usine
 * doesn't know whether GitHub accepted them, so the activity log gets their label changes and no
 * `item.moved`. Build it before a new move can be recorded.
 */
export const boardMoveRecoveryLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const database = yield* RunDatabase;
    const moves = yield* BoardMoves;
    const at = yield* DateTime.now;
    const interrupted = yield* unansweredMoves(database);
    for (const { id } of interrupted)
      yield* moves.answer(id, { accepted: false, at }).pipe(
        Effect.andThen(
          Effect.logInfo("Settled a Board move that usine stopped during", { moveId: id }),
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            "Could not settle a Board move that usine stopped during; the next start tries again",
            { moveId: id, operation: error.operation },
          ),
        ),
      );
  }).pipe(
    Effect.withSpan("BoardMoves.recover"),
    Effect.catch((error) =>
      Effect.logWarning(
        "Could not read the Board moves that usine stopped during; the next start tries again",
        { errorTag: error._tag },
      ),
    ),
  ),
);

export {
  BoardMoveAnswer,
  BoardMoveId,
  BoardMoveLabels,
  BoardMoveRecord,
  BoardMoveWriter,
} from "./model.ts";
