import { canonicalLabelName } from "@usine/core/label";
import type { ItemKey } from "@usine/core/item";
import { and, asc, eq, gte, inArray, isNull } from "drizzle-orm";
import { DateTime, Effect, Option, Schema } from "effect";
import { memberActor } from "../activity/model.ts";
import { activityWrites } from "../activity/queries.ts";
import type { RunDatabaseClient } from "../database/database.ts";
import { boardMoves } from "../database/schema.ts";
import type { RecordChange } from "../store/changes.ts";
import { encodeDateTime } from "../store/codec.ts";
import { BoardMoveAnswer, BoardMoveId, BoardMoveLabels, BoardMoveRecord } from "./model.ts";

const SeenLabels = Schema.Array(BoardMoveLabels);
const BoardMoveRow = Schema.Struct({
  ...BoardMoveRecord.fields,
  at: Schema.DateTimeUtcFromString,
  id: BoardMoveId,
  seen: Schema.NullOr(SeenLabels),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(BoardMoveRow));
const decodeAnswers = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ answer: BoardMoveRecord.fields.answer })),
);
const decodeIds = Schema.decodeEffect(Schema.Array(Schema.Struct({ id: BoardMoveId })));
const encodeAnswer = Schema.encodeEffect(BoardMoveAnswer);
const encodeSeen = Schema.encodeEffect(SeenLabels);

const selection = {
  id: boardMoves.moveId,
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
  seen: boardMoves.seenJson,
};

const storedMoves = (rows: ReadonlyArray<unknown>) =>
  decodeRows(rows, { onExcessProperty: "error" }).pipe(
    Effect.map((decoded) =>
      decoded.map(({ id, seen, ...move }) => ({
        id,
        move: BoardMoveRecord.make(move),
        seen: seen ?? [],
      })),
    ),
  );

/** Returns the item's moves at or after `since`, oldest first, with the labels that reads saw. */
export const movesOnItem = Effect.fn("BoardMoves.movesOnItem")(function* (
  database: RunDatabaseClient,
  itemKey: ItemKey,
  since: DateTime.Utc,
) {
  const rows = yield* database
    .select(selection)
    .from(boardMoves)
    .where(and(eq(boardMoves.itemKey, itemKey), gte(boardMoves.movedAt, encodeDateTime(since))))
    .orderBy(asc(boardMoves.movedAt), asc(boardMoves.moveId))
    .execute();
  return yield* storedMoves(rows);
});

/**
 * Returns the labels of the move that no read has seen it change yet. A move changes a label once,
 * so a later change of a label that a read saw isn't the move's.
 */
export const unseenLabels = ({
  move,
  seen,
}: {
  readonly move: BoardMoveRecord;
  readonly seen: ReadonlyArray<BoardMoveLabels>;
}) => {
  const unseen = (direction: "added" | "removed") => {
    const names = new Set(seen.flatMap((labels) => labels[direction].map(canonicalLabelName)));
    return move[direction].filter((label) => !names.has(canonicalLabelName(label)));
  };
  return { added: unseen("added"), removed: unseen("removed") };
};

/** Returns the writes of board moves that run on the caller's transaction. */
export const boardMoveWrites = (transaction: RunDatabaseClient, record: RecordChange) => {
  const { append } = activityWrites(transaction, record);

  /** Keeps the label changes that a read saw with each of the moves that can have made them. */
  const see = Effect.fn("BoardMoves.see")(function* (labels: BoardMoveLabels) {
    yield* Effect.annotateCurrentSpan({ moveIds: labels.moves });
    const rows = yield* transaction
      .select(selection)
      .from(boardMoves)
      .where(inArray(boardMoves.moveId, [...labels.moves]))
      .execute();
    for (const { id, seen } of yield* storedMoves(rows))
      yield* transaction
        .update(boardMoves)
        .set({ seenJson: yield* encodeSeen([...seen, labels]) })
        .where(eq(boardMoves.moveId, id))
        .execute();
  });

  /** Whether each of `ids` has an answer that isn't an acceptance. */
  const allRefused = Effect.fn("BoardMoves.allRefused")(function* (
    ids: ReadonlyArray<BoardMoveId>,
  ) {
    yield* Effect.annotateCurrentSpan({ moveIds: ids });
    const rows = yield* transaction
      .select({ answer: boardMoves.answerJson })
      .from(boardMoves)
      .where(inArray(boardMoves.moveId, [...ids]))
      .execute();
    return (yield* decodeAnswers(rows)).every(({ answer }) =>
      Option.exists(answer, ({ accepted }) => !accepted),
    );
  });

  /**
   * Stores the answer to a move with the entries that it decides: the move if GitHub accepted it,
   * or else the label changes that waited for the answer.
   */
  const settle = Effect.fn("BoardMoves.settle")(function* (
    moveId: BoardMoveId,
    answer: BoardMoveAnswer,
  ) {
    const { accepted } = answer;
    yield* Effect.annotateCurrentSpan({ moveId, accepted });
    const rows = yield* transaction
      .update(boardMoves)
      .set({ answerJson: yield* encodeAnswer(answer) })
      .where(and(eq(boardMoves.moveId, moveId), isNull(boardMoves.answerJson)))
      .returning(selection)
      .execute();
    const [stored] = yield* storedMoves(rows);
    if (stored === undefined) {
      yield* Effect.logInfo("Answer to a Board move skipped; the move has one", {
        moveId,
        accepted,
      });
      return;
    }
    const { move, seen } = stored;
    const subject = {
      repository: Option.some(move.repository),
      itemKey: Option.some(move.itemKey),
    };
    if (accepted) {
      yield* append({
        ...subject,
        event: { type: "item.moved", details: { fromLane: move.fromLane, toLane: move.toLane } },
        at: move.at,
        actor: memberActor(move.movedBy),
        run: Option.none(),
        loop: Option.none(),
        onceKey: Option.none(),
      });
      yield* Effect.logInfo("Board move added to the activity log; GitHub accepted it", {
        moveId,
        itemKey: move.itemKey,
      });
      return;
    }
    let released = 0;
    for (const { moves, added, removed, at, actor, run, loop } of seen) {
      // Another move can have made the change. If it has no answer yet, that answer decides.
      if (!(yield* allRefused(moves))) continue;
      released += 1;
      yield* append({
        ...subject,
        event: { type: "labels.changed", details: { added, removed } },
        at,
        actor,
        run,
        loop,
        onceKey: Option.none(),
      });
    }
    yield* Effect.logInfo(
      "Board move left out of the activity log; usine doesn't know that GitHub accepted it",
      { moveId, itemKey: move.itemKey, seen: seen.length, released },
    );
  });

  return { see, settle } as const;
};

/** Returns the moves without an answer, oldest first. */
export const unansweredMoves = Effect.fn("BoardMoves.unansweredMoves")(function* (
  database: RunDatabaseClient,
) {
  const rows = yield* database
    .select({ id: boardMoves.moveId })
    .from(boardMoves)
    .where(isNull(boardMoves.answerJson))
    .orderBy(asc(boardMoves.moveId))
    .execute();
  return yield* decodeIds(rows);
});
