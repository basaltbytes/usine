import { CycleBudgetAsk, CycleBudgetAskId, CycleGeneration } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { PluginName } from "@usine/core/plugin";
import { PullRequestSize } from "@usine/core/pull-request";
import { RunId } from "@usine/core/run";
import { type Brand, Context, Option, Schema } from "effect";
import { ItemProjection } from "../item-projection/model.ts";

/** A reset whose Item still needs fresh trigger evaluation; acknowledgment is per generation. */
export class CycleBudgetReset extends Schema.Class<
  CycleBudgetReset,
  Brand.Brand<"@usine/engine/cycle-budget/model/CycleBudgetReset">
>("CycleBudgetReset")({
  /** The item whose budget reset requires a fresh trigger evaluation. */
  itemKey: ItemKey,
  /** The plugin that must refresh the item. */
  source: PluginName,
  /** The generation created by this reset; acknowledging it must not clear a later reset. */
  generation: CycleGeneration,
  /**
   * Whether a CI reconcile admitted the CI fixes that the reset replayed; polling acknowledges the
   * reset only after one has. Only the reads of pending resets set it.
   */
  ciSeen: Schema.Boolean,
}) {}

/** An error for an Ask that is absent, answered differently, or no longer current. */
export class CycleBudgetResetRejectedError extends Schema.TaggedError<
  CycleBudgetResetRejectedError,
  Brand.Brand<"@usine/engine/cycle-budget/model/CycleBudgetResetRejectedError">
>()("CycleBudgetResetRejectedError", {
  /** The ask that cannot accept this reset answer. */
  askId: CycleBudgetAskId,
}) {}

/** The reasons a cycle-budget Ask closes without a reset. `ItemClosed`: the Item was closed or merged. */
export const CYCLE_BUDGET_ASK_CLOSE_REASONS = ["ItemClosed"] as const;
/**
 * A reason to close an ask without resetting its budget. `ItemClosed` includes closed, merged, or
 * missing items.
 */
export const CycleBudgetAskCloseReason = Schema.Literals(CYCLE_BUDGET_ASK_CLOSE_REASONS);
export type CycleBudgetAskCloseReason = typeof CycleBudgetAskCloseReason.Type;

export const BudgetRow = Schema.Struct({
  ...CycleBudgetReset.fields,
  ask: Schema.OptionFromNullOr(CycleBudgetAsk),
  resetPending: Schema.Boolean,
});
export type BudgetRow = typeof BudgetRow.Type;

/** A started Run of an Item's current cycle, with the size that its pull request had. */
export const CycleRunSize = Schema.Struct({
  runId: RunId,
  /**
   * The size when the Run opened. `None` for an Item that isn't a pull request, a source that
   * reports no size, and older Runs.
   */
  size: Schema.OptionFromNullOr(PullRequestSize),
});
export type CycleRunSize = typeof CycleRunSize.Type;

/** The part of an Item's stored observation that tells the size of its pull request. */
export const ObservedItem = Schema.Struct({
  source: ItemProjection.fields.source,
  stream: ItemProjection.fields.stream,
  payload: ItemProjection.fields.payload,
});
export type ObservedItem = typeof ObservedItem.Type;

/**
 * Reads the size of a pull request from its stored observation. The source's plugin knows its
 * payloads and the engine doesn't, so without an implementation no Run has a size. `read` runs in
 * the transaction that opens a Run: it must not throw.
 */
export const PullRequestSizes = Context.Reference<{
  readonly read: (item: ObservedItem) => Option.Option<PullRequestSize>;
}>("@usine/engine/PullRequestSizes", {
  defaultValue: () => ({ read: () => Option.none() }),
});
