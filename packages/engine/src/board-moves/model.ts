import { ActivityActor } from "@usine/core/activity";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { OperatorActor } from "@usine/core/operator";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { type Brand, Effect, Schema } from "effect";

const LabelNames = Schema.Array(Schema.NonEmptyString);

/** The account that a move's label requests act as, as GitHub names it in a label's history. */
export const BoardMoveWriter = Schema.Struct({
  type: Schema.Literals(["Bot", "User"]),
  /** An App's slug or a user's login, or `None` when usine couldn't read its own account. */
  login: Schema.OptionFromNullOr(Schema.NonEmptyString),
});
export type BoardMoveWriter = typeof BoardMoveWriter.Type;

/** How the label requests of a move ended. */
export const BoardMoveAnswer = Schema.Struct({
  /**
   * Whether usine knows that GitHub accepted every request. When it's `false`, GitHub can still have
   * changed some of the labels.
   */
  accepted: Schema.Boolean,
  /** The UTC time after the last request. */
  at: Schema.DateTimeUtcFromString,
});
export type BoardMoveAnswer = typeof BoardMoveAnswer.Type;

/** Identifies a recorded move. */
export const BoardMoveId = Schema.Int.pipe(Schema.brand("BoardMoveId"));
export type BoardMoveId = typeof BoardMoveId.Type;

/**
 * Label changes that one read of an item saw and that board moves can have made. The `item.moved`
 * entry of an accepted move tells them. If GitHub accepted none of the moves, the log gets a
 * `labels.changed` entry with the other fields instead.
 */
export const BoardMoveLabels = Schema.Struct({
  /** The moves that name the labels: the one that made the changes, or each that has no answer. */
  moves: Schema.NonEmptyArray(BoardMoveId),
  added: LabelNames,
  removed: LabelNames,
  at: Schema.DateTimeUtcFromString,
  actor: Schema.OptionFromNullOr(ActivityActor),
  run: Schema.OptionFromNullOr(RunId),
  loop: Schema.OptionFromNullOr(LoopName),
});
export type BoardMoveLabels = typeof BoardMoveLabels.Type;

/**
 * An operator Board move and the lane labels sent to GitHub for it, including labels that were
 * already in the requested state. `at` is taken before the first label is sent, so GitHub's
 * change times are at or after it, within clock skew.
 */
export class BoardMoveRecord extends Schema.Class<
  BoardMoveRecord,
  Brand.Brand<"@usine/engine/board-moves/model/BoardMoveRecord">
>("@usine/engine/BoardMoveRecord")({
  /** The managed repo whose item labels the move changes. */
  repository: RepositoryName,
  /** The current item of the task moved on the board. */
  itemKey: ItemKey,
  /**
   * The UTC time before the first label request, used to distinguish operator changes from
   * attempt writes.
   */
  at: Schema.DateTimeUtc,
  /** The source lane's name on the Board at the time. */
  fromLane: Schema.NonEmptyString,
  /** The target lane's name on the Board at the time. */
  toLane: Schema.NonEmptyString,
  /**
   * The nonempty list of target lane labels requested on GitHub, including labels already
   * present.
   */
  added: LabelNames.check(Schema.isNonEmpty()),
  /** The labels requested for removal, including labels already absent. */
  removed: LabelNames,
  /** The member who moved the task, or `None` for a move that an earlier version recorded. */
  movedBy: Schema.OptionFromNullOr(OperatorActor).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The account of the label requests, or `None` for a move that an earlier version recorded. */
  writer: Schema.OptionFromNullOr(BoardMoveWriter).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /**
   * `None` until the label requests end. When usine stops before that, its next start stores that
   * it doesn't know of an acceptance.
   */
  answer: Schema.OptionFromNullOr(BoardMoveAnswer).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
}) {}
