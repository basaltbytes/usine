import { BillingPool } from "@usine/core/agent/pool";
import { AgentSession, TokenCount, UsdAmount } from "@usine/core/agent/session";
import { AttemptId } from "@usine/core/attempt";
import { type Brand, Schema } from "effect";

/**
 * A dollar cost from a harness or from usine's OpenAI price table. `estimate` is true in a pool that
 * isn't metered: a plan pool, which doesn't bill per token, or an undeclared pool, whose billing
 * usine can't tell.
 */
export class UsageCostView extends Schema.Class<
  UsageCostView,
  Brand.Brand<"@usine/orchestrator/operator/usage/UsageCostView">
>("@usine/orchestrator/UsageCostView")({
  /** The priced usage in US dollars. */
  usd: UsdAmount,
  /**
   * Whether the amount estimates usage in a pool that isn't metered rather than per-token billing.
   */
  estimate: Schema.Boolean,
}) {}

/** One Attempt session's usage from its highest token report, and its billing pool. */
export class SessionUsageView extends Schema.Class<
  SessionUsageView,
  Brand.Brand<"@usine/orchestrator/operator/usage/SessionUsageView">
>("@usine/orchestrator/SessionUsageView")({
  /** The attempt associated with this entry. */
  attemptId: AttemptId,
  /** The parent or child session whose highest token report supplies this usage. */
  session: AgentSession,
  /** The billing source for this usage. */
  pool: BillingPool,
  /** The total reported tokens, summed once per session. */
  tokens: TokenCount,
  /** Null if neither the harness nor the OpenAI price table priced the session. */
  cost: Schema.NullOr(UsageCostView),
}) {}

/** A Run's usage in one billing pool. */
export class PoolUsageView extends Schema.Class<
  PoolUsageView,
  Brand.Brand<"@usine/orchestrator/operator/usage/PoolUsageView">
>("@usine/orchestrator/PoolUsageView")({
  /** The billing source for this usage. */
  pool: BillingPool,
  /** The pool's catalog label, or its ID for a pool that the catalog doesn't declare. */
  label: Schema.NonEmptyString,
  /** The total reported tokens, summed once per session. */
  tokens: TokenCount,
  /** Null if any session in the pool has no price. */
  cost: Schema.NullOr(UsageCostView),
}) {}

/** The tokens a Run's Attempts used, per pool and session, with their prices. */
export class RunUsageView extends Schema.Class<
  RunUsageView,
  Brand.Brand<"@usine/orchestrator/operator/usage/RunUsageView">
>("@usine/orchestrator/RunUsageView")({
  /** The total reported tokens, summed once per session. */
  tokens: TokenCount,
  /** In catalog order, then undeclared pools by ID; unused pools are absent. */
  pools: Schema.Array(PoolUsageView),
  /** In order of Attempt start, then first report. */
  sessions: Schema.Array(SessionUsageView),
}) {}

/** A Task's usage in one billing pool, summed over every session of every Run. */
export class TaskPoolUsageView extends Schema.Class<
  TaskPoolUsageView,
  Brand.Brand<"@usine/orchestrator/operator/usage/TaskPoolUsageView">
>("@usine/orchestrator/TaskPoolUsageView")({
  /** The billing source for this usage. */
  pool: BillingPool,
  /** The pool's catalog label, or its ID for a pool that the catalog doesn't declare. */
  label: Schema.NonEmptyString,
  /** The total reported tokens, summed once per session. */
  tokens: TokenCount,
  /** The cost of the priced sessions, or null if no session in the pool has a price yet. */
  cost: Schema.NullOr(UsageCostView),
  /** Whether a session in the pool has no price yet, so `cost` is a lower bound. */
  unpriced: Schema.Boolean,
}) {}

/**
 * A Task's usage over every Run on its Items: Attempt wall time, and tokens and cost per billing
 * pool.
 */
export class TaskUsageView extends Schema.Class<
  TaskUsageView,
  Brand.Brand<"@usine/orchestrator/operator/usage/TaskUsageView">
>("@usine/orchestrator/TaskUsageView")({
  /** The summed wall time of ended Attempts, each from start to recorded end. */
  durationMillis: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The start times of running Attempts; add the time since each to `durationMillis`. */
  runningSince: Schema.Array(Schema.String),
  /** The number of ended Attempts with no recorded end, excluded from `durationMillis`. */
  unmeasured: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The total reported tokens, summed once per session. */
  tokens: TokenCount,
  /**
   * Each pool summed over the Runs, in catalog order, then undeclared pools by ID; unused pools
   * are absent.
   */
  pools: Schema.Array(TaskPoolUsageView),
  /**
   * The summed cost of the priced pools, or null if no pool has a price. It's an estimate if it
   * includes a pool that isn't metered, and a lower bound if a pool is `unpriced`.
   */
  cost: Schema.NullOr(UsageCostView),
}) {}
