import { ObservedCheckName } from "./check-run.ts";
import { closedStruct } from "./closed-struct.ts";
import { EventId } from "./event.ts";
import { ItemKey } from "./item.ts";
import { LoopName, OutcomeName } from "./loop.ts";
import { CommitSha, RepositoryName } from "./repository.ts";
import { type Brand, Effect, Schema } from "effect";

/** The loop declares that this successful outcome costs no cycle. */
export class OutcomeRefund extends Schema.Class<
  OutcomeRefund,
  Brand.Brand<"@usine/core/cycle-budget/OutcomeRefund">
>(
  // Stryker disable next-line StringLiteral: The identifier only names the schema. The fields validate the refund.
  "OutcomeRefund",
)(closedStruct({ _tag: Schema.tag("OutcomeRefund"), outcome: OutcomeName })) {}

/** Every check that triggered the fix also failed on the base head. */
export class BaseBranchFailsRefund extends Schema.Class<
  BaseBranchFailsRefund,
  Brand.Brand<"@usine/core/cycle-budget/BaseBranchFailsRefund">
>(
  // Stryker disable next-line StringLiteral: The identifier only names the schema. The fields validate the refund.
  "BaseBranchFailsRefund",
)(
  closedStruct({
    _tag: Schema.tag("BaseBranchFailsRefund"),
    base: CommitSha,
    checks: Schema.NonEmptyArray(ObservedCheckName),
  }),
) {}

/** The run added only merges of the base branch to the pull request that started it. */
export class BaseMergeRefund extends Schema.Class<
  BaseMergeRefund,
  Brand.Brand<"@usine/core/cycle-budget/BaseMergeRefund">
>(
  // Stryker disable next-line StringLiteral: The identifier only names the schema. The fields validate the refund.
  "BaseMergeRefund",
)(
  closedStruct({
    _tag: Schema.tag("BaseMergeRefund"),
    /** The newest base branch head that the run merged. */
    base: CommitSha,
  }),
) {}

/** Why a reservation is excluded from the cycle budget. */
export const CycleRefund = Schema.Union([OutcomeRefund, BaseBranchFailsRefund, BaseMergeRefund]);
export type CycleRefund = typeof CycleRefund.Type;

/** The maximum number of Runs one Loop can open for an Item between operator resets. */
export const CycleLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("CycleLimit"),
);
export type CycleLimit = typeof CycleLimit.Type;

/** The ID of the period between two operator resets of an Item's cycle budget. */
export const CycleGeneration = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("CycleGeneration"),
);
export type CycleGeneration = typeof CycleGeneration.Type;

/** The default limit of three runs per loop and item between operator resets. */
export const DEFAULT_CYCLE_LIMIT = CycleLimit.make(3);

/** The number of admitted or completed Runs of one Loop on an Item. */
export const CycleCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
  Schema.brand("CycleCount"),
);
export type CycleCount = typeof CycleCount.Type;

/** The admitted and completed Runs of one Loop in the current cycle generation. */
export class LoopCycleCount extends Schema.Class<
  LoopCycleCount,
  Brand.Brand<"@usine/core/cycle-budget/LoopCycleCount">
>("LoopCycleCount")(
  closedStruct({
    /** The loop whose runs are counted in this cycle generation. */
    loop: LoopName,
    /** The charged runs opened for this loop and item since the last reset. */
    admitted: CycleCount,
    /** The admitted runs that have completed; never greater than `admitted`. */
    completed: CycleCount,
    /** Reservations excluded from both charged counts. */
    refunded: CycleCount.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(CycleCount.make(0))),
      Schema.withConstructorDefault(Effect.succeed(CycleCount.make(0))),
    ),
  }).check(
    Schema.makeFilter(({ admitted, completed }) => completed <= admitted, {
      message: "Completed runs can't exceed admitted runs",
    }),
  ),
) {}

/** The ID of the Event and cycle generation that first exhausted an Item's budget. */
export const CycleBudgetAskId = EventId.pipe(Schema.brand("CycleBudgetAskId"));
export type CycleBudgetAskId = typeof CycleBudgetAskId.Type;

/** The latest event refused by an item's exhausted budget for one loop. */
export class CycleBudgetBlock extends Schema.Class<
  CycleBudgetBlock,
  Brand.Brand<"@usine/core/cycle-budget/CycleBudgetBlock">
>("CycleBudgetBlock")(
  closedStruct({
    loop: LoopName,
    eventId: EventId,
  }),
) {}

/** An Ask for the operator to reset an Item's cycle budget; no Runs open until the reset. */
export class CycleBudgetAsk extends Schema.Class<
  CycleBudgetAsk,
  Brand.Brand<"@usine/core/cycle-budget/CycleBudgetAsk">
>("CycleBudgetAsk")(
  closedStruct({
    /** The event-derived identity of the ask in this cycle generation. */
    id: CycleBudgetAskId,
    /** The item whose budget prevents further runs. */
    itemKey: ItemKey,
    /** The managed repo containing the item. */
    repository: RepositoryName,
    /** The loop whose admitted runs reached its limit. */
    loop: LoopName,
    /** The maximum runs allowed for the exhausted loop before an operator reset. */
    limit: CycleLimit,
    /** The distinct participating loops and their counts, including the exhausted loop. */
    counts: Schema.NonEmptyArray(LoopCycleCount),
    /** The latest refused event per loop, ordered by when each block changed. */
    blocks: Schema.Array(CycleBudgetBlock)
      .check(
        Schema.makeFilter(
          (blocks) => new Set(blocks.map(({ loop }) => loop)).size === blocks.length,
          {
            message: "Expected one blocked event per loop",
          },
        ),
      )
      .pipe(
        Schema.withDecodingDefaultKey(Effect.succeed([])),
        Schema.withConstructorDefault(Effect.succeed([])),
      ),
  }).check(
    Schema.makeFilter(
      ({ loop, limit, counts }) =>
        new Set(counts.map((count) => count.loop)).size === counts.length &&
        counts.some((count) => count.loop === loop && count.admitted >= limit),
      {
        message: "Expected unique participating loops, including the exhausted loop at its limit",
      },
    ),
  ),
) {
  /** The loop most recently blocked, or the exhausted loop for older asks. */
  get blockedLoop(): LoopName {
    return this.blocks.at(-1)?.loop ?? this.loop;
  }

  /** Records a changed block; repeated sightings of the same event preserve the ask. */
  recordBlock(loop: LoopName, eventId: EventId): CycleBudgetAsk {
    if (this.blocks.some((block) => block.loop === loop && block.eventId === eventId)) return this;
    return CycleBudgetAsk.make({
      ...this,
      blocks: [
        ...this.blocks.filter((block) => block.loop !== loop),
        CycleBudgetBlock.make({ loop, eventId }),
      ],
    });
  }

  /** The highest `completed` count across Loops; each Loop runs at most once per round. */
  get completedCycles(): CycleCount {
    return CycleCount.make(Math.max(...this.counts.map(({ completed }) => completed)));
  }
}
