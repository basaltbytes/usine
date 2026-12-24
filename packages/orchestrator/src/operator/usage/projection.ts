import {
  BillingPool,
  declaredPool,
  type PoolDescriptor,
  type UndeclaredPool,
} from "@usine/core/agent/pool";
import { TokenCount, UsdAmount } from "@usine/core/agent/session";
import type { RunId } from "@usine/core/run";
import { type ItemRunHistory, type RunSummary, RunUsageSource } from "@usine/engine/run-reader";
import { Array as Arr, Option, Order } from "effect";
import type { AttemptView, SessionUsageView } from "@usine/api/run";
import { UsageCostView, RunUsageView, TaskPoolUsageView, TaskUsageView } from "@usine/api/run";
import { CostSummaryView, PoolTokensView, UsageSummaryView } from "@usine/api/statistics";
import { sum } from "../statistics/window.ts";

/** The members of one billing pool, with the pool as `declaredPool` resolves it. */
interface PoolGroup<A> {
  readonly pool: PoolDescriptor | UndeclaredPool;
  readonly members: Arr.NonEmptyReadonlyArray<A>;
}

/**
 * Groups `members` by billing pool: the pools that `pools` declares in its order, then the
 * undeclared pools, such as those of a removed harness, by ID.
 */
export const poolGroups = <A extends { readonly pool: BillingPool }>(
  pools: ReadonlyArray<PoolDescriptor>,
  members: ReadonlyArray<A>,
): ReadonlyArray<PoolGroup<A>> => {
  const position = (pool: BillingPool) => {
    const index = pools.findIndex(({ id }) => id === pool);
    return index === -1 ? pools.length : index;
  };
  const order = Order.combine(
    Order.mapInput(Order.Number, ({ pool }: PoolGroup<A>) => position(pool.id)),
    Order.mapInput(Order.String, ({ pool }: PoolGroup<A>) => pool.id),
  );
  return Arr.sort(
    Object.values(Arr.groupBy(members, ({ pool }) => pool)).map((group) => ({
      pool: declaredPool(pools, group[0].pool),
      members: group,
    })),
    order,
  );
};

/** Prices usage in `pool`; a price in a pool that isn't metered is an estimate. */
export const priced = (
  pool: PoolDescriptor | UndeclaredPool,
  usd: Option.Option<UsdAmount>,
): UsageCostView | null =>
  Option.match(usd, {
    onNone: () => null,
    onSome: (value) => UsageCostView.make({ usd: value, estimate: pool.billing !== "metered" }),
  });

/**
 * Sums the tokens and prices of `units`, each the sessions of one Run or Attempt, and the tokens
 * per pool of `pools`. A unit is priced if it has a session and each of its sessions has a price.
 */
export const usageSummary = (
  pools: ReadonlyArray<PoolDescriptor>,
  units: ReadonlyArray<ReadonlyArray<SessionUsageView>>,
): UsageSummaryView => {
  const sessions = units.flat();
  const tokens = sum(sessions.map((session) => session.tokens));
  const pricedUnits = units.filter(
    (unit) => unit.length > 0 && unit.every(({ cost }) => cost !== null),
  );
  const usd = sum(
    pricedUnits.flatMap((unit) => unit.flatMap(({ cost }) => (cost === null ? [] : [cost.usd]))),
  );
  return UsageSummaryView.make({
    measured: units.length,
    tokens: TokenCount.make(tokens),
    meanTokens: units.length === 0 ? null : TokenCount.make(Math.round(tokens / units.length)),
    pools: poolGroups(pools, sessions).map(({ pool, members }) =>
      PoolTokensView.make({
        pool: pool.id,
        label: pool.label,
        tokens: TokenCount.make(sum(members.map((session) => session.tokens))),
      }),
    ),
    cost:
      pricedUnits.length === 0
        ? null
        : CostSummaryView.make({
            usd: UsdAmount.make(usd),
            meanUsd: UsdAmount.make(usd / pricedUnits.length),
            estimate: pricedUnits.some((unit) => unit.some(({ cost }) => cost?.estimate === true)),
            priced: pricedUnits.length,
          }),
  });
};

/**
 * Sums the Attempt time, tokens, and cost of a Task's `runs` per pool of `pools`. Pools sum sessions
 * rather than Run pools, so priced sessions count even when another session is unpriced, which
 * sets `unpriced`.
 */
export const taskUsage = (
  pools: ReadonlyArray<PoolDescriptor>,
  runs: ReadonlyArray<{
    readonly id: RunId;
    readonly attempts: ReadonlyArray<Pick<AttemptView, "startedAt" | "endedAt" | "outcome">>;
  }>,
  usage: ReadonlyMap<RunId, RunUsageView>,
): TaskUsageView => {
  let durationMillis = 0;
  let unmeasured = 0;
  const runningSince: Array<string> = [];
  for (const { attempts } of runs) {
    for (const { startedAt, endedAt, outcome } of attempts) {
      if (outcome === null) runningSince.push(startedAt);
      else if (endedAt === null) unmeasured += 1;
      else durationMillis += Math.max(0, Date.parse(endedAt) - Date.parse(startedAt));
    }
  }
  return taskUsageTotals(
    pools,
    runs.map(({ id }) => id),
    { durationMillis, unmeasured, runningSince },
    usage,
  );
};

const taskUsageTotals = (
  pools: ReadonlyArray<PoolDescriptor>,
  runIds: ReadonlyArray<RunId>,
  timing: Pick<TaskUsageView, "durationMillis" | "unmeasured" | "runningSince">,
  usage: ReadonlyMap<RunId, RunUsageView>,
): TaskUsageView => {
  const sessions = runIds.flatMap((id) => usage.get(id)?.sessions ?? []);
  const poolUsage = poolGroups(pools, sessions).map(({ pool, members }) => {
    const costs = members.flatMap(({ cost }) => (cost === null ? [] : [cost.usd]));
    return TaskPoolUsageView.make({
      pool: pool.id,
      label: pool.label,
      tokens: TokenCount.make(members.reduce((sum, { tokens }) => sum + tokens, 0)),
      cost: priced(
        pool,
        costs.length === 0
          ? Option.none()
          : Option.some(UsdAmount.make(costs.reduce((sum, usd) => sum + usd, 0))),
      ),
      unpriced: costs.length < members.length,
    });
  });
  const costs = poolUsage.flatMap(({ cost }) => (cost === null ? [] : [cost]));
  return TaskUsageView.make({
    ...timing,
    durationMillis: Math.round(timing.durationMillis),
    tokens: TokenCount.make(sessions.reduce((sum, { tokens }) => sum + tokens, 0)),
    pools: poolUsage,
    cost:
      costs.length === 0
        ? null
        : UsageCostView.make({
            usd: UsdAmount.make(costs.reduce((sum, { usd }) => sum + usd, 0)),
            estimate: costs.some(({ estimate }) => estimate),
          }),
  });
};

/** Combines SQL history totals with session usage per pool of `pools` for the task's items. */
export const taskHistoryUsage = (
  pools: ReadonlyArray<PoolDescriptor>,
  items: ReadonlyArray<ItemRunHistory>,
  usage: ReadonlyMap<RunId, RunUsageView>,
): TaskUsageView =>
  taskUsageTotals(
    pools,
    items.flatMap(({ usageSources }) => usageSources.map(({ run }) => run.id)),
    {
      durationMillis: items.reduce((sum, item) => sum + item.durationMillis, 0),
      unmeasured: items.reduce((sum, item) => sum + item.unmeasured, 0),
      runningSince: items.flatMap(({ runningSince }) => runningSince),
    },
    usage,
  );

/** Selects the attempt identities and terminal status needed for token reports. */
export const runUsageSource = (source: {
  readonly run: Pick<RunSummary["run"], "id">;
  readonly attempts: ReadonlyArray<Pick<RunSummary["attempts"][number], "id" | "outcome">>;
}): RunUsageSource =>
  RunUsageSource.make({
    run: { id: source.run.id },
    attempts: source.attempts.map(({ id, outcome }) => ({ id, ended: Option.isSome(outcome) })),
  });
