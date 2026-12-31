import { UpgradeWait } from "@usine/core/upgrade";
import { AgentName } from "@usine/core/agent";
import { ProviderRetries, TokenCount } from "@usine/core/agent/session";
import { CycleBudgetAsk } from "@usine/core/cycle-budget";
import { ItemRef } from "@usine/core/item";
import { RunId } from "@usine/core/run";
import { LoopName, PriorityValue } from "@usine/core/loop";
import { RepositoryName } from "@usine/core/repository";
import { WorkerName } from "@usine/core/worker";
import { type Brand, Effect, Schema } from "effect";
import { allowed, Can } from "@usine/core/can";
import { Action } from "@usine/core/display";
import { MachineView, ProvisioningPauseView } from "./workers.ts";
import { AttemptSummaryView } from "./run/attempt.ts";
import { BoardItemLink } from "./board.ts";
import { PreflightCheckView, WorkerSlotsView } from "./configuration/view.ts";
import { RunSummaryView, UnconfirmedStopView } from "./run/view.ts";
import { UsageSummaryView } from "./statistics.ts";

/** A tool call as the harness reports it. */
export class ToolCallView extends Schema.Class<
  ToolCallView,
  Brand.Brand<"@usine/api/desk/ToolCallView">
>("@usine/orchestrator/ToolCallView")({
  /** The tool name reported by the harness. */
  tool: Schema.NonEmptyString,
  /** The JSON arguments supplied to the tool. */
  input: Schema.Json,
}) {}

/** The Attempt's Worker hasn't answered the executor's probe since `lastAnsweredAt`. */
export class WorkerSilentView extends Schema.TaggedClass<
  WorkerSilentView,
  Brand.Brand<"@usine/api/desk/WorkerSilentView">
>("@usine/orchestrator/WorkerSilentView")("WorkerSilent", {
  /** The configured worker name. */
  worker: WorkerName,
  /** The last successful worker response time as an ISO 8601 timestamp. */
  lastAnsweredAt: Schema.String,
}) {}

/**
 * A session's harness is retrying its model provider: the retries in this turn, the latest report,
 * and when the first unanswered retry was recorded.
 */
export class ProviderRetryingView extends Schema.TaggedClass<
  ProviderRetryingView,
  Brand.Brand<"@usine/api/desk/ProviderRetryingView">
>("@usine/orchestrator/ProviderRetryingView")("ProviderRetrying", {
  /** The referenced agent name. */
  agent: AgentName,
  /** The diagnostic text to show to the operator. */
  message: Schema.NonEmptyString,
  /** The number of provider retries reported in the current session turn. */
  retries: ProviderRetries,
  /** The start of the provider retry period as an ISO 8601 timestamp. */
  since: Schema.String,
}) {}

/**
 * An open connectivity problem in an Attempt's transcript. It's a warning and never stops the
 * Attempt.
 */
export const ConnectivityWarningView = Schema.Union([WorkerSilentView, ProviderRetryingView]);
/**
 * An open connectivity problem in an attempt's transcript. It's a warning and never stops the
 * attempt.
 */
export type ConnectivityWarningView = typeof ConnectivityWarningView.Type;

/** A running Attempt with its Run, Item, and recent transcript activity. */
export class RunningAttemptView extends Schema.Class<
  RunningAttemptView,
  Brand.Brand<"@usine/api/desk/RunningAttemptView">
>("@usine/orchestrator/RunningAttemptView")({
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
  /** The open attempt currently running on a worker. */
  attempt: AttemptSummaryView,
  /**
   * The Run's Item as its Board card links it, or null for a schedule Run or an Item the desk
   * didn't read.
   */
  item: Schema.NullOr(BoardItemLink),
  /**
   * The Run's Item as its stream names it, when `item` is null. Null for a schedule Run, and for an
   * Item that its stream can't name, such as after its plugin is removed.
   */
  source: Schema.NullOr(ItemRef).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * When the Attempt's sessions last showed work, excluding Worker notices, pool meters, and
   * provider retries. Null if the newest rows show none.
   */
  lastActivityAt: Schema.NullOr(Schema.String),
  /**
   * The newest tool call without a result, of the session that worked last, or null if none. Every
   * string in `input` has at most 200 characters.
   */
  currentCall: Schema.NullOr(ToolCallView).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The connectivity problems still open after the newest rows. */
  warnings: Schema.Array(ConnectivityWarningView),
}) {}

/**
 * An Agent's question or blocker that suppresses the Item for the Loop until the operator answers
 * or resolves `run`, or the Item changes.
 */
export class SuppressedForOperatorView extends Schema.TaggedClass<
  SuppressedForOperatorView,
  Brand.Brand<"@usine/api/desk/SuppressedForOperatorView">
>("@usine/orchestrator/SuppressedForOperatorView")("SuppressedForOperator", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
}) {}

/**
 * `run`, the Loop's newest Run on the Item, failed on its Agent's configuration. The Loop opens no
 * Run of the same Agent definition for the Item until the operator retries or resolves `run`, or
 * the Agent changes. Dismissing its Needs attention entry doesn't end the hold.
 */
export class ConfigurationHeldView extends Schema.TaggedClass<
  ConfigurationHeldView,
  Brand.Brand<"@usine/api/desk/ConfigurationHeldView">
>("@usine/orchestrator/ConfigurationHeldView")("ConfigurationHeld", {
  /** The failed run that holds the Item. */
  run: RunSummaryView,
}) {}

/**
 * `run` succeeded or was canceled on the Item's current state, so the Loop opens no other Run until
 * the state changes.
 */
export class ClosedUnchangedView extends Schema.TaggedClass<
  ClosedUnchangedView,
  Brand.Brand<"@usine/api/desk/ClosedUnchangedView">
>("@usine/orchestrator/ClosedUnchangedView")("ClosedUnchanged", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
}) {}

/** `run` failed on the Item's current state and waits for the operator to retry it. */
export class RunFailedView extends Schema.TaggedClass<
  RunFailedView,
  Brand.Brand<"@usine/api/desk/RunFailedView">
>("@usine/orchestrator/RunFailedView")("RunFailed", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
  /**
   * Whether `run` failed on its configuration and its Agent's loaded definition differs from the
   * run's, so that Retry with current agent can fix it.
   */
  agentChangedSinceConfigurationFailure: Schema.Boolean,
}) {}

/** The Loop is paused, so its trigger opens no Run. */
export class LoopPausedView extends Schema.TaggedClass<
  LoopPausedView,
  Brand.Brand<"@usine/api/desk/LoopPausedView">
>("@usine/orchestrator/LoopPausedView")("LoopPaused", {
  /** Whether this member may resume the loop now. */
  can: Schema.Struct({ unpause: Can }).pipe(
    Schema.withConstructorDefault(Effect.succeed({ unpause: allowed })),
  ),
}) {}

/** The Item used up its cycle budget; `ask` waits for the operator to reset it. */
export class CycleBudgetUsedUpView extends Schema.TaggedClass<
  CycleBudgetUsedUpView,
  Brand.Brand<"@usine/api/desk/CycleBudgetUsedUpView">
>("@usine/orchestrator/CycleBudgetUsedUpView")("CycleBudgetUsedUp", {
  /** The unanswered cycle-budget ask preventing another run. */
  ask: CycleBudgetAsk,
  /** Whether this member may reset the cycle budget now. */
  can: Schema.Struct({ resetCycleBudget: Can }).pipe(
    Schema.withConstructorDefault(Effect.succeed({ resetCycleBudget: allowed })),
  ),
}) {}

/** `run` waits for the operator's approval. */
export class AwaitingApprovalView extends Schema.TaggedClass<
  AwaitingApprovalView,
  Brand.Brand<"@usine/api/desk/AwaitingApprovalView">
>("@usine/orchestrator/AwaitingApprovalView")("AwaitingApproval", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
}) {}

/** `run` waits for a free Worker slot. */
export class QueuedForWorkerView extends Schema.TaggedClass<
  QueuedForWorkerView,
  Brand.Brand<"@usine/api/desk/QueuedForWorkerView">
>("@usine/orchestrator/QueuedForWorkerView")("QueuedForWorker", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
  /**
   * The fewest Runs that take a Worker slot before `run`, or null if the scheduler doesn't
   * queue `run`: it hasn't asked for a slot yet, or this process runs no Attempts.
   */
  ahead: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** The evaluated queue priority, or null before the scheduler reserves a slot. */
  priority: Schema.NullOr(PriorityValue).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
  /**
   * The machine that a provisioned Worker creates for `run`'s next Attempt, or null if none is
   * being created.
   */
  creating: Schema.NullOr(MachineView).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
}) {}

/**
 * `run` starts no Attempt until the parent task of the Attempt in `stop`, on the same Loop and
 * Item, is confirmed stopped (#523).
 */
export class WaitingForStopView extends Schema.TaggedClass<
  WaitingForStopView,
  Brand.Brand<"@usine/api/desk/WaitingForStopView">
>("@usine/orchestrator/WaitingForStopView")("WaitingForStop", {
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
  /** The unconfirmed worker stop that prevents another attempt. */
  stop: UnconfirmedStopView,
}) {}

/** The idle upgrade defers this run without reserving worker capacity. */
export class WaitingForUpgradeView extends Schema.TaggedClass<
  WaitingForUpgradeView,
  Brand.Brand<"@usine/api/desk/WaitingForUpgradeView">
>("@usine/orchestrator/WaitingForUpgradeView")("WaitingForUpgrade", {
  run: RunSummaryView,
  wait: UpgradeWait,
}) {}

/** The queued event waits for another loop to release the item. */
export class BehindRunView extends Schema.TaggedClass<
  BehindRunView,
  Brand.Brand<"@usine/api/desk/BehindRunView">
>("@usine/orchestrator/BehindRunView")("BehindRun", {
  /** The run that holds the item. */
  runId: RunId,
  /** The loop of the blocking run. */
  loop: LoopName,
}) {}

/** No Event of the Loop has a Run for the Item's current state yet. The next poll acts on it. */
export class AwaitingPollView extends Schema.TaggedClass<
  AwaitingPollView,
  Brand.Brand<"@usine/api/desk/AwaitingPollView">
>("@usine/orchestrator/AwaitingPollView")("AwaitingPoll", {}) {}

/** The reason a matched Item has no running Attempt. */
export const StallReasonView = Schema.Union([
  WaitingForUpgradeView,
  AwaitingApprovalView,
  SuppressedForOperatorView,
  ConfigurationHeldView,
  CycleBudgetUsedUpView,
  RunFailedView,
  ClosedUnchangedView,
  LoopPausedView,
  WaitingForStopView,
  BehindRunView,
  QueuedForWorkerView,
  AwaitingPollView,
]);
/** The reason a matched item has no running attempt. */
export type StallReasonView = typeof StallReasonView.Type;

/** An Item that a Loop's trigger matches with no running Attempt, and the reason. */
export class StalledItemView extends Schema.Class<
  StalledItemView,
  Brand.Brand<"@usine/api/desk/StalledItemView">
>("@usine/orchestrator/StalledItemView")({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The matched GitHub item that is not advancing. */
  item: BoardItemLink,
  /** The lifecycle, approval, capacity, or configuration condition preventing progress. */
  reason: StallReasonView,
  /**
   * The action that unblocks the item, such as the retry of its failed run, with whether the
   * member who read it may take it now; null when the item waits on the factory, not on a person.
   */
  action: Schema.NullOr(Action).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
}) {}

/** A closed Run with its Item and close time. */
export class ClosedRunView extends Schema.Class<
  ClosedRunView,
  Brand.Brand<"@usine/api/desk/ClosedRunView">
>("@usine/orchestrator/ClosedRunView")({
  /** The run whose lifecycle state explains this entry. */
  run: RunSummaryView,
  /**
   * The Run's Item as its Board card links it, or null for a schedule Run or an Item the desk
   * didn't read.
   */
  item: Schema.NullOr(BoardItemLink),
  /** The Run's `closedAt`, set even for a Run canceled before any Attempt. */
  closedAt: Schema.String,
}) {}

/** One Worker on the desk's Workers line, with its slots and last preflight. */
export class WorkerView extends Schema.Class<WorkerView, Brand.Brand<"@usine/api/desk/WorkerView">>(
  "@usine/orchestrator/WorkerView",
)({
  /** The configured worker identity. */
  name: WorkerName,
  /**
   * The slots as the scheduler leases them. If the scheduler runs no Attempts (as in setup mode),
   * the declared `max_concurrent_attempts` with none leased.
   */
  slots: WorkerSlotsView,
  /** Whether `usine.yaml` pauses the Worker, so it takes no new Attempts. */
  paused: Schema.Boolean.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
  /** New attempts cannot use free slots while this upgrade waits. */
  upgradeWait: Schema.NullOr(UpgradeWait).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * The newest failed check among the Worker's prerequisites and harnesses, or else its degraded
   * prerequisites, or else the newest passed or deferred check. Null before the first preflight.
   */
  preflight: Schema.NullOr(PreflightCheckView),
  /** A provisioned Worker's machines in flight, oldest first. */
  machines: Schema.Array(MachineView).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** A provisioned Worker's last failed machine creation, or null after a success. */
  provisioning: Schema.NullOr(ProvisioningPauseView).pipe(
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
}) {}

/**
 * When the factory last finished polling a managed repository, or null before the first poll ends.
 */
export class RepositoryPollView extends Schema.Class<
  RepositoryPollView,
  Brand.Brand<"@usine/api/desk/RepositoryPollView">
>("@usine/orchestrator/RepositoryPollView")({
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The last completed poll time as an ISO 8601 timestamp, or null before the first poll. */
  polledAt: Schema.NullOr(Schema.String),
}) {}

const deskFields = {
  /** The attempts currently running, with run and item context. */
  running: Schema.Array(RunningAttemptView),
  /** Matched items whose loops cannot advance, with the reason for each. */
  notMoving: Schema.Array(StalledItemView),
  /** Recently closed runs with their item and close time. */
  lastOutcomes: Schema.Array(ClosedRunView),
  /** The configured workers with slot usage and preflight results. */
  workers: Schema.Array(WorkerView),
  /** The last completed poll time for each managed repository. */
  polls: Schema.Array(RepositoryPollView),
  /**
   * The tokens and cost so far of the runs with a running attempt, over every attempt of each run.
   * It covers each such run that the reader can see, also the ones that a page leaves out.
   */
  usage: UsageSummaryView.pipe(
    Schema.withConstructorDefault(
      Effect.sync(() =>
        UsageSummaryView.make({
          measured: 0,
          tokens: TokenCount.make(0),
          meanTokens: null,
          pools: [],
          cost: null,
        }),
      ),
    ),
  ),
};

/**
 * The operator's desk: running Attempts and their Runs' usage, stalled matched Items, recently closed
 * Runs, Worker slots, and poll times. Needs you comes from the overview.
 */
export class DeskView extends Schema.Class<DeskView, Brand.Brand<"@usine/api/desk/DeskView">>(
  "@usine/orchestrator/DeskView",
)(deskFields) {}

/**
 * The desk in one page: the running attempts, then the items not moving, then the last outcomes,
 * as many as fit 20 KB of JSON, and the number of entries of each list that it leaves out.
 */
export class DeskPage extends Schema.Class<DeskPage, Brand.Brand<"@usine/api/desk/DeskPage">>(
  "@usine/api/DeskPage",
)({
  ...deskFields,
  /** The entries of each list that the page leaves out. */
  omitted: Schema.Struct({ running: Schema.Int, notMoving: Schema.Int, lastOutcomes: Schema.Int }),
}) {}
