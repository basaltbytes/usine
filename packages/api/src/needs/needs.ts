import { ConversationId } from "@usine/core/conversation";
import { CallTarget, PermissionRequestId } from "@usine/core/permission-request";
import { WorkflowRunId } from "@usine/core/ci";
import { EffectFailureState, EffectMoment, EffectName } from "@usine/core/effect";
import { ConfigFileError } from "@usine/core/configuration";
import { UpgradeWait } from "@usine/core/upgrade";
import { BrainSpec } from "@usine/core/agent/brain";
import { BillingPool } from "@usine/core/agent/pool";
import { AgentSessionId, BackgroundWork, PoolLogin } from "@usine/core/agent/session";
import { SessionTarget } from "@usine/core/attempt/channel";
import { ItemKey, ItemRef } from "@usine/core/item";
import { AttemptId, AttemptNumber, CapacityGroup, OutOfMemoryKills } from "@usine/core/attempt";
import { CheckRunName } from "@usine/core/check-run";
import { GitHubLabelName } from "@usine/core/label";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { PluginName, SourceFailure } from "@usine/core/plugin";
import { CycleBudgetAsk } from "@usine/core/cycle-budget";
import { EventId } from "@usine/core/event";
import { RepositoryName } from "@usine/core/repository";
import { RunId, CiFixRun } from "@usine/core/run";
import { WorkerName, WriterLogin } from "@usine/core/worker";
import { AccessProblem } from "../github/records.ts";
import { type Brand, Effect, Schema } from "effect";
import { AttentionKey } from "@usine/core/attention";
import { Notice } from "@usine/core/display";
import { ProjectId } from "@usine/core/project";
import { PullRequestSize } from "@usine/core/pull-request";
import { RunView } from "../run/view.ts";
import { Can } from "@usine/core/can";
import { FailureView } from "../run/attempt.ts";
import { BoardItemLink, BoardProjectionError } from "../board.ts";
import { openUnion } from "../open-union.ts";

/**
 * The fields that the server adds to every need, so that a client draws and counts it without a
 * rule of its own.
 */
const completion = {
  /** What a dismissal of the need records: its ID and the revision of its content. */
  attention: AttentionKey,
  /**
   * The projects that the need affects, among those the reader can read: the projects of the
   * repositories it names, or every project for a GitHub token or access problem that names no
   * repository.
   */
  projects: Schema.Array(ProjectId),
  /** The need's title, sentence, severity, and the buttons that open its fix. */
  notice: Notice,
  /** Whether this member may dismiss the need, or undo its dismissal, now. */
  can: Schema.Struct({ dismissNeed: Can, undoDismissNeed: Can }),
};

/** The entries of a need's dismissal, which every need's `can` has. */
const dismissal = completion.can.fields;

/** The agent and the attempt of a need that names a run or a loop, which a client shows with it. */
const agentAtWork = {
  /**
   * The harness, model, and effort of the run's newest attempt, or else of its saved agent. For a
   * used budget, those of the agent of `ask.loop`. Null if the agent no longer exists.
   */
  brain: Schema.NullOr(BrainSpec).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The worker of the run's newest attempt. Null before the first attempt and for a budget. */
  worker: Schema.NullOr(WorkerName).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /**
   * When the run's newest attempt started, as an ISO 8601 timestamp. Null before the first attempt
   * and for a budget.
   */
  startedAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
};

/**
 * The fields of a need that say who works on it. They aren't part of its attention revision, so a
 * dismissed need stays dismissed when its agent's model changes.
 */
export const agentAtWorkKeys = ["brain", "worker", "startedAt"] as const;

/** The names of the fields that the server adds to every need. */
export const needCompletionKeys = ["attention", "projects", "notice", "can"] as const;

/**
 * A reason that the GitHub App can't work, or can't reach registry repositories, from the latest
 * access check. It has no check time, so a dismissal holds until the problem changes.
 */
export class GitHubAccessNeed extends Schema.TaggedClass<
  GitHubAccessNeed,
  Brand.Brand<"@usine/api/needs/GitHubAccessNeed">
>("@usine/orchestrator/GitHubAccessNeed")("GitHubAccessNeed", {
  /** `github-access:` and the problem's key, such as `github-access:app-owner:humans-connexion`. */
  id: Schema.String,
  /** The problem, with what it names and the pages that fix it. */
  problem: AccessProblem,
  ...completion,
}) {}

/**
 * Three or more GitHub access checks in a row that ended without a report, so the GitHub access
 * entries may be out of date.
 */
export class GitHubAccessCheckFailedNeed extends Schema.TaggedClass<
  GitHubAccessCheckFailedNeed,
  Brand.Brand<"@usine/api/needs/GitHubAccessCheckFailedNeed">
>("@usine/orchestrator/GitHubAccessCheckFailedNeed")("GitHubAccessCheckFailedNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The tag of the latest failure, or `Defect` for an unexpected error. */
  errorTag: Schema.NonEmptyString,
  /** Why the latest check failed. */
  message: Schema.String,
  /** When the first of these checks failed, as an ISO 8601 timestamp. */
  since: Schema.String,
  /** The checks that failed in a row. */
  failures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  ...completion,
}) {}

/**
 * The personal identity's GitHub token can't be read, or GitHub refuses it, so polling fails for
 * every repository. A member who sees it doesn't see those poll failures.
 */
export class GitHubTokenNeed extends Schema.TaggedClass<
  GitHubTokenNeed,
  Brand.Brand<"@usine/api/needs/GitHubTokenNeed">
>("@usine/orchestrator/GitHubTokenNeed")("GitHubTokenNeed", {
  /** Always `github-token`: the instance has one token. */
  id: Schema.String,
  /** Why the token can't be used and how to fix it, from the newest poll that failed. */
  message: Schema.String,
  /** When polling first failed for it, as an ISO 8601 timestamp. */
  since: Schema.String,
  ...completion,
}) {}

/** A Run that needs operator approval before it can proceed. */
export class ApprovalNeed extends Schema.TaggedClass<
  ApprovalNeed,
  Brand.Brand<"@usine/api/needs/ApprovalNeed">
>("@usine/orchestrator/ApprovalNeed")("ApprovalNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The run waiting for operator approval. */
  runId: RunId,
  /** What decided that the run needs an approval, or null for older events. */
  approvalDecision: RunView.fields.approvalDecision,
  ...agentAtWork,
  /** The project-qualified loop name. */
  loop: LoopName,
  /**
   * The run's item, read from its board card or the item store. Null if no readable item is
   * available, such as for a schedule run.
   */
  item: Schema.NullOr(BoardItemLink),
  /**
   * The run's item as its stream names it, when `item` is null. Null if the stream can't name it,
   * such as after its plugin is removed, and for a schedule run. It isn't part of the attention
   * revision, so a dismissed approval stays dismissed when the item gets another name.
   */
  source: Schema.NullOr(ItemRef).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  ...completion,
  /** The need's dismissal, and whether this member may approve or cancel its run now. */
  can: Schema.Struct({ ...dismissal, approve: Can, cancel: Can }),
}) {}

/** A label change that the Run's Loop declares and GitHub refused for the failed Attempt. */
export class LabelChangeFailureView extends Schema.Class<
  LabelChangeFailureView,
  Brand.Brand<"@usine/api/needs/LabelChangeFailureView">
>("@usine/orchestrator/LabelChangeFailureView")({
  /** When usine applied the change: at the start of the attempt, or on its question or blocker. */
  moment: EffectMoment,
  /** The labels that the change adds. */
  added: Schema.Array(GitHubLabelName),
  /** The labels that the change removes. */
  removed: Schema.Array(GitHubLabelName),
  /** Why GitHub refused the change. */
  message: Schema.NonEmptyString,
}) {}

/** The failed Attempt whose outcome the operator can pick, and the outcomes to pick from. */
export class OutcomePickView extends Schema.Class<
  OutcomePickView,
  Brand.Brand<"@usine/api/needs/OutcomePickView">
>("@usine/orchestrator/OutcomePickView")({
  /** The failed Attempt whose report the picked outcome closes the Run with. */
  attemptId: AttemptId,
  /** The Loop's outcomes, in declaration order. */
  outcomes: Schema.NonEmptyArray(OutcomeName),
}) {}

/**
 * A failed Run that needs an operator decision. After a `QuestionFailure` or `BlockedFailure`, the
 * Item's next state opens no Run of the Loop.
 */
export class EffectFailureView extends Schema.Class<
  EffectFailureView,
  Brand.Brand<"EffectFailureView">
>("EffectFailureView")({
  effect: EffectName,
  moment: EffectMoment,
  outcome: Schema.NullOr(OutcomeName),
  message: Schema.String,
}) {}
export class EffectFailureNeed extends Schema.TaggedClass<
  EffectFailureNeed,
  Brand.Brand<"EffectFailureNeed">
>()("EffectFailureNeed", {
  id: Schema.String,
  runId: RunId,
  repository: RepositoryName,
  loop: LoopName,
  applicationId: Schema.Int,
  state: EffectFailureState,
  failure: EffectFailureView,
  labelChangeFailure: Schema.optionalKey(LabelChangeFailureView),
  retryable: Schema.Boolean,
  ...completion,
  can: Schema.Struct({ ...dismissal, retryEffect: Can }),
}) {}

/** The worker could not prepare any of the effects for this moment. */
export class EffectExpansionFailureNeed extends Schema.TaggedClass<
  EffectExpansionFailureNeed,
  Brand.Brand<"EffectExpansionFailureNeed">
>()("EffectExpansionFailureNeed", {
  id: Schema.String,
  runId: RunId,
  attemptId: AttemptId,
  repository: RepositoryName,
  loop: LoopName,
  moment: EffectMoment,
  message: Schema.NonEmptyString,
  ...completion,
}) {}

export class RunFailureNeed extends Schema.TaggedClass<
  RunFailureNeed,
  Brand.Brand<"@usine/api/needs/RunFailureNeed">
>("@usine/orchestrator/RunFailureNeed")("RunFailureNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The run associated with this entry. */
  runId: RunId,
  /** The project-qualified loop name. */
  loop: LoopName,
  /**
   * The run's item as its stream names it, when the item has no card on the project's board. Null
   * for an item with a card, for one that its stream can't name, and for a schedule run. It isn't
   * part of the attention revision, so a dismissed failure stays dismissed when the item gets
   * another name.
   */
  source: Schema.NullOr(ItemRef).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The unresolved failure from the latest failed attempt. */
  failure: FailureView,
  /** The processes that the kernel killed for memory in that attempt, or null if it killed none. */
  outOfMemory: Schema.NullOr(OutOfMemoryKills).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  ...agentAtWork,
  /**
   * The newest CI fix Run admitted for this Run's failed head, with its state, or null. It isn't
   * part of the attention revision, so a dismissed failure stays dismissed when its fix opens.
   */
  fixRun: Schema.NullOr(CiFixRun).pipe(Schema.withConstructorDefault(Effect.succeed(null))),
  /**
   * The failed Attempt whose CI wait ended because CI on its head didn't finish. Once CI on that
   * head passes, applying the wait's completion labels names it. Absent for other failures.
   */
  unfinishedCiAttemptId: Schema.optionalKey(AttemptId),
  /** GitHub Actions runs that did not finish in full on this attempt's head. */
  incompleteWorkflowRunIds: WorkflowRunId.pipe(Schema.Array, Schema.optionalKey),
  /**
   * The newest label change of the failed Attempt that GitHub refused, such as the change of its
   * question or blocker. Absent when every change applied.
   */
  labelChangeFailure: Schema.optionalKey(LabelChangeFailureView),
  /** Refusals of other inline effects on the unresolved attempt, in application order. */
  effectFailures: EffectFailureView.pipe(Schema.NonEmptyArray, Schema.optionalKey),
  /**
   * The failed Attempt that reported success without an outcome that usine could apply, and the
   * Loop's outcomes that the operator can pick to close the Run as succeeded. Absent for other
   * failures.
   */
  outcomePick: Schema.optionalKey(OutcomePickView),
  ...completion,
  /** The need's dismissal, and what this member may do with its run's failure now. */
  can: Schema.Struct({
    ...dismissal,
    retry: Can,
    resolveFailure: Can,
    applyCiLabels: Can,
    rerunWorkflow: Can,
    pickOutcome: Can,
  }),
}) {}

/**
 * A current failure of a plugin's source, or one that the core reported about a plugin, with the
 * title and sentence that the server built from the catalog of its code. The core's own failures
 * have the source `usine`.
 */
export class SourceFailureNeed extends Schema.TaggedClass<
  SourceFailureNeed,
  Brand.Brand<"@usine/api/needs/SourceFailureNeed">
>("@usine/orchestrator/SourceFailureNeed")("SourceFailureNeed", {
  /** `source-failure:<plugin>:<key>`, such as `source-failure:github:poll:acme/api:…`. */
  id: Schema.String,
  /** The plugin that reported the failure, or that the core reported it about. */
  source: PluginName,
  /** The failure, with its severity, its repairs, and what explains it. */
  failure: SourceFailure,
  ...completion,
}) {}

/** An Item that couldn't be shown on its Board. */
export class BoardProjectionNeed extends Schema.TaggedClass<
  BoardProjectionNeed,
  Brand.Brand<"@usine/api/needs/BoardProjectionNeed">
>("@usine/orchestrator/BoardProjectionNeed")("BoardProjectionNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The malformed stored item excluded from the board. */
  failure: BoardProjectionError,
  ...completion,
}) {}

/**
 * An authored file that failed to load at startup and was left out: a quarantined Loop opens no
 * Runs, and an invalid Agent isn't in the roster. A fix takes effect at the next `usine up`.
 */
export class ConfigFileNeed extends Schema.TaggedClass<
  ConfigFileNeed,
  Brand.Brand<"@usine/api/needs/ConfigFileNeed">
>("@usine/orchestrator/ConfigFileNeed")("ConfigFileNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** Whether the invalid file defines a loop or an agent. */
  kind: Schema.Literals(["loop", "agent"]),
  /** The file path, parse stage, and validation diagnostic. */
  error: ConfigFileError,
  ...completion,
}) {}

/**
 * Attempts recorded on a Worker that `usine.yaml` no longer declares, which startup doesn't
 * reconcile. Discarding their leftovers fails while `running` is above 0.
 *
 * @property _tag - The discriminator for attempts on a worker absent from configuration.
 * @property id - The attention entry identity for this removed worker.
 * @property worker - The worker no longer declared by the instance.
 * @property attempts - The number of recorded attempts that startup would otherwise reconcile.
 * @property running - The number of those attempts with no recorded outcome; at most `attempts`.
 */
export class UnconfiguredWorkerNeed extends Schema.TaggedClass<
  UnconfiguredWorkerNeed,
  Brand.Brand<"@usine/api/needs/UnconfiguredWorkerNeed">
>("@usine/orchestrator/UnconfiguredWorkerNeed")(
  "UnconfiguredWorkerNeed",
  Schema.Struct({
    /** The attention entry identity used to distinguish this condition from other entries. */
    id: Schema.String,
    /** The worker name no longer declared by the instance. */
    worker: WorkerName,
    /** The number of Attempts recorded on the Worker that startup would otherwise reconcile. */
    attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    /** The number of `attempts` with no recorded outcome yet. */
    running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    ...completion,
    /** The need's dismissal, and whether this member may discard the worker's leftovers now. */
    can: Schema.Struct({ ...dismissal, discardLeftovers: Can }),
  }).check(
    Schema.makeFilter(({ attempts, running }) => running <= attempts, {
      message: "Expected no more open attempts than attempts",
    }),
  ),
) {}

/**
 * A closed Attempt whose parent task couldn't be confirmed stopped. It is still ending on `worker`
 * and takes one of its slots until a retried stop succeeds (#475).
 */
export class UnconfirmedStopNeed extends Schema.TaggedClass<
  UnconfirmedStopNeed,
  Brand.Brand<"@usine/api/needs/UnconfirmedStopNeed">
>("@usine/orchestrator/UnconfirmedStopNeed")("UnconfirmedStopNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The run associated with this entry. */
  runId: RunId,
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The one-based attempt number within the run. */
  attemptNumber: AttemptNumber,
  /** The configured worker name. */
  worker: WorkerName,
  ...completion,
}) {}

/** A worker with running attempts that has stopped answering liveness checks. */
export class UnresponsiveWorkerNeed extends Schema.TaggedClass<
  UnresponsiveWorkerNeed,
  Brand.Brand<"@usine/api/needs/UnresponsiveWorkerNeed">
>("@usine/orchestrator/UnresponsiveWorkerNeed")("UnresponsiveWorkerNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The configured worker name. */
  worker: WorkerName,
  /** The last successful worker response time as an ISO 8601 timestamp. */
  lastAnsweredAt: Schema.String,
  /**
   * The running attempts affected by the unresponsive worker, with their run and loop identities.
   */
  attempts: Schema.Array(
    Schema.Struct({
      attemptId: AttemptId,
      attemptNumber: AttemptNumber,
      runId: RunId,
      repository: RepositoryName,
      loop: LoopName,
    }),
  ).check(Schema.isMinLength(1)),
  ...completion,
}) {}

/** A running session whose answer has waited at least 15 minutes for background work. */
export class BackgroundWaitNeed extends Schema.TaggedClass<
  BackgroundWaitNeed,
  Brand.Brand<"@usine/api/needs/BackgroundWaitNeed">
>()("BackgroundWaitNeed", {
  id: Schema.String,
  repository: RepositoryName,
  runId: RunId,
  loop: LoopName,
  itemKey: ItemKey,
  attemptId: AttemptId,
  sessionId: AgentSessionId,
  target: SessionTarget,
  since: Schema.DateTimeUtcFromString,
  work: Schema.NonEmptyArray(BackgroundWork),
  ...agentAtWork,
  ...completion,
  can: Schema.Struct({ ...dismissal, intervene: Can }),
}) {}

/** The size of a pull request at the first run of its cycle, and its size now. */
export class PullRequestGrowth extends Schema.Class<
  PullRequestGrowth,
  Brand.Brand<"@usine/api/needs/PullRequestGrowth">
>("PullRequestGrowth")({
  /** The size when the first run of the current cycle opened. */
  first: PullRequestSize,
  /** The size in the source's latest observation. */
  current: PullRequestSize,
  /**
   * `current.additions` divided by `first.additions`, rounded to one decimal, when the added lines
   * grew by more than half. Null for less growth and for a first size without added lines.
   */
  factor: Schema.NullOr(Schema.Finite),
}) {
  /** Compares two sizes of one pull request. */
  static between(first: PullRequestSize, current: PullRequestSize): PullRequestGrowth {
    const grew = first.additions > 0 && current.additions * 2 > first.additions * 3;
    return PullRequestGrowth.make({
      first,
      current,
      factor: grew ? Math.round((current.additions / first.additions) * 10) / 10 : null,
    });
  }
}

/**
 * The fields of a used budget that follow its pull request. They aren't part of its attention
 * revision, so a dismissed need stays dismissed when only these fields change.
 */
export const pullRequestProgressKeys = ["growth", "latestReviewUrl"] as const;

/** An Item that stopped opening Runs until the operator resets its cycle budget. */
export class CycleBudgetNeed extends Schema.TaggedClass<
  CycleBudgetNeed,
  Brand.Brand<"@usine/api/needs/CycleBudgetNeed">
>()("CycleBudgetNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The unanswered cycle-budget ask that prevents another run. */
  ask: CycleBudgetAsk,
  /** The source's label, or the raw item key if the source is unavailable. */
  itemLabel: Schema.String,
  /** The source's item URL, or null for an item without a link. */
  itemUrl: Schema.NullOr(Schema.String),
  /**
   * How much the pull request grew in the current cycle. Null for an item that isn't a pull
   * request, for a source that reports no size, and when the first run of the cycle recorded none.
   */
  growth: Schema.NullOr(PullRequestGrowth).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  /** The page of the pull request's newest review on its source, or null without one. */
  latestReviewUrl: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
    Schema.withConstructorDefault(Effect.succeed(null)),
  ),
  ...agentAtWork,
  ...completion,
  /** The need's dismissal, and whether this member may reset the cycle budget now. */
  can: Schema.Struct({ ...dismissal, resetCycleBudget: Can }),
}) {}

/** The outcome of a cycle-budget reset. */
export class CycleBudgetResetView extends Schema.Class<
  CycleBudgetResetView,
  Brand.Brand<"@usine/api/needs/CycleBudgetResetView">
>("@usine/orchestrator/CycleBudgetResetView")({
  /** The blocked CI fix events that the reset replayed; empty when there was nothing to replay. */
  replayedCiFixEventIds: Schema.Array(EventId),
}) {}

/** A worker excluded from scheduling after its startup preflight failed. */
export class WorkerPreflightNeed extends Schema.TaggedClass<
  WorkerPreflightNeed,
  Brand.Brand<"@usine/api/needs/WorkerPreflightNeed">
>("@usine/orchestrator/WorkerPreflightNeed")("WorkerPreflightNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The configured worker name. */
  worker: WorkerName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
  ...completion,
}) {}

/** A cloud quota refusal that requires a worker configuration or provider account change. */
export class WorkerQuotaNeed extends Schema.TaggedClass<
  WorkerQuotaNeed,
  Brand.Brand<"@usine/api/needs/WorkerQuotaNeed">
>("@usine/orchestrator/WorkerQuotaNeed")("WorkerQuotaNeed", {
  /** The attention entry identity. */
  id: Schema.String,
  /** The worker whose provider refused machine creation. */
  worker: WorkerName,
  /** The provider's quota refusal. */
  message: Schema.String,
  ...completion,
}) {}

/**
 * A worker whose gateway is older than the orchestrator. Attempts on it keep running, with what
 * the gateway serves, until the operator upgrades the gateway.
 */
export class WorkerGatewayNeed extends Schema.TaggedClass<
  WorkerGatewayNeed,
  Brand.Brand<"@usine/api/needs/WorkerGatewayNeed">
>("@usine/orchestrator/WorkerGatewayNeed")("WorkerGatewayNeed", {
  /** The attention entry identity. */
  id: Schema.String,
  /** The worker behind the gateway. */
  worker: WorkerName,
  /** What the gateway lacks, from the worker's last preflight. */
  message: Schema.String,
  ...completion,
}) {}

/** A worker that `usine.yaml` pauses, so it takes no new attempts while its running ones finish. */
export class WorkerPausedNeed extends Schema.TaggedClass<
  WorkerPausedNeed,
  Brand.Brand<"@usine/api/needs/WorkerPausedNeed">
>("@usine/orchestrator/WorkerPausedNeed")("WorkerPausedNeed", {
  /** The attention entry identity. */
  id: Schema.String,
  /** The paused worker. */
  worker: WorkerName,
  ...completion,
}) {}

export const POOL_LIMIT_WARNING_PERCENT = 80;

/**
 * A billing pool usage window at or above 80 percent of its allowance, with its next reset time.
 */
export class PoolLimitNeed extends Schema.TaggedClass<
  PoolLimitNeed,
  Brand.Brand<"@usine/api/needs/PoolLimitNeed">
>("@usine/orchestrator/PoolLimitNeed")("PoolLimitNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The billing source for this usage. */
  pool: BillingPool,
  /** The pool's catalog label, or its ID for a pool that the catalog doesn't declare. */
  label: Schema.NonEmptyString,
  /** The provider account login, or `None` if unavailable; encoded as null. */
  login: Schema.OptionFromNullOr(PoolLogin),
  /** The provider usage window approaching or at its limit. */
  window: Schema.Literals(["primary", "secondary"]),
  /** The used share of the window allowance, as a percentage. */
  usedPercent: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(POOL_LIMIT_WARNING_PERCENT)),
  /** The UTC time when the provider usage window resets. */
  resetsAt: Schema.DateTimeUtcFromString,
  ...completion,
}) {}

/**
 * A Loop that names a check run that usine can't post. Its Runs succeed, and usine posts no check
 * run for them.
 */
export class CheckRunsWithheldNeed extends Schema.TaggedClass<
  CheckRunsWithheldNeed,
  Brand.Brand<"@usine/api/needs/CheckRunsWithheldNeed">
>("@usine/orchestrator/CheckRunsWithheldNeed")("CheckRunsWithheldNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The Loop that names the check run. */
  loop: LoopName,
  /** The check run name that the Loop sets. */
  check: CheckRunName,
  /**
   * `withheld` when the GitHub App installation withholds `checks: write`; `personal-identity`
   * when usine acts on GitHub as the operator's account, since GitHub lets only Apps create check
   * runs.
   */
  reason: Schema.Literals(["withheld", "personal-identity"]),
  /** The account that usine acts as on GitHub: the App's bot account, or the operator's. */
  login: WriterLogin,
  ...completion,
}) {}

/** A supervisor call waiting for an answer from a member who can make it. */
export class PermissionRequestNeed extends Schema.TaggedClass<
  PermissionRequestNeed,
  Brand.Brand<"@usine/api/needs/PermissionRequestNeed">
>()("PermissionRequestNeed", {
  id: Schema.String,
  conversation: ConversationId,
  request: PermissionRequestId,
  summary: Schema.NonEmptyString,
  target: CallTarget,
  since: Schema.DateTimeUtcFromString,
  ...completion,
}) {}

/** An upgrade has deferred runs for at least ten minutes. */
export class UpgradeDrainNeed extends Schema.TaggedClass<
  UpgradeDrainNeed,
  Brand.Brand<"@usine/api/needs/UpgradeDrainNeed">
>("@usine/orchestrator/UpgradeDrainNeed")("UpgradeDrainNeed", {
  id: Schema.String,
  wait: UpgradeWait,
  deferredRuns: Schema.Int.check(Schema.isGreaterThan(0)),
  ...completion,
}) {}

/**
 * A capacity group whose provider refuses requests. Runs that need it wait without an Attempt, and
 * one Attempt at a time tests it at `nextTryAt`; none of them fails.
 */
export class ProviderCapacityNeed extends Schema.TaggedClass<
  ProviderCapacityNeed,
  Brand.Brand<"@usine/api/needs/ProviderCapacityNeed">
>("@usine/orchestrator/ProviderCapacityNeed")("ProviderCapacityNeed", {
  /** The attention entry identity used to distinguish this condition from other entries. */
  id: Schema.String,
  /** The harness, model, and Worker whose provider refuses requests. */
  group: CapacityGroup,
  /** The provider's latest refusal. */
  message: Schema.NonEmptyString,
  /** When the group started refusing, as an ISO 8601 timestamp. */
  since: Schema.String,
  /**
   * The earliest time that the next Attempt tests the group, as an ISO 8601 timestamp. It can be past
   * while an Attempt tests the group or while the waiting Runs have no Worker slot.
   */
  nextTryAt: Schema.String,
  /** The Runs that wait for the group, including the one testing it. */
  waitingRuns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ...completion,
}) {}

/**
 * One reason the overview asks for operator attention, of a kind that this revision of the
 * contract defines. The server builds and serves only these.
 */
export const KnownNeedView = Schema.Union([
  GitHubAccessNeed,
  GitHubAccessCheckFailedNeed,
  GitHubTokenNeed,
  PermissionRequestNeed,
  UpgradeDrainNeed,
  ProviderCapacityNeed,
  CheckRunsWithheldNeed,
  CycleBudgetNeed,
  BackgroundWaitNeed,
  ApprovalNeed,
  BoardProjectionNeed,
  RunFailureNeed,
  EffectFailureNeed,
  EffectExpansionFailureNeed,
  SourceFailureNeed,
  ConfigFileNeed,
  UnconfiguredWorkerNeed,
  UnconfirmedStopNeed,
  UnresponsiveWorkerNeed,
  WorkerPreflightNeed,
  WorkerQuotaNeed,
  WorkerGatewayNeed,
  WorkerPausedNeed,
  PoolLimitNeed,
]);
/**
 * One reason the overview asks for operator attention, of a kind that this revision of the
 * contract defines.
 */
export type KnownNeedView = typeof KnownNeedView.Type;

/**
 * One reason the overview asks for operator attention. A need of a kind that a later revision or a
 * plugin adds decodes to `{ _tag: "Unknown", tag, ...}` with the fields that every need has: its
 * `id`, `attention`, `projects`, `notice`, and the dismissal entries of its `can`. A client draws
 * it from its notice.
 */
export const NeedView = openUnion(KnownNeedView.members, {
  id: Schema.String,
  attention: completion.attention,
  projects: completion.projects,
  notice: completion.notice,
  can: Schema.Struct(dismissal),
});
/** One reason the overview asks for operator attention, or a need of a kind it doesn't know. */
export type NeedView = typeof NeedView.Type;

export { LabelPreflightFinding } from "./label-preflight.ts";
export { RepositoryPollFailure } from "./polling.ts";
