import { AgentName } from "@usine/core/agent";
import { WorkflowRerunRefusedError } from "@usine/core/ci";
import { AttemptId } from "@usine/core/attempt";
import {
  ConfigProblem,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  FileStage,
  InstancePath,
} from "@usine/core/configuration";
import { CycleBudgetAskId } from "@usine/core/cycle-budget";
import { LoopName, OutcomeName } from "@usine/core/loop";
import { PluginName } from "@usine/core/plugin";
import {
  AttemptRunning,
  HeadMoved,
  MergeMethodNotAllowed,
  MethodChanged,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { BlobSha, CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { ExecutorOperation, WorkerCapability, WorkerName } from "@usine/core/worker";
import { Schema } from "effect";
import { BoardLaneReference } from "../board.ts";
import { RestartBlock } from "../configuration/instance.ts";
import { ApiError } from "./api-error.ts";

// usine

/** A part of the server that isn't running yet, such as GitHub before setup. */
export class Unavailable extends ApiError<Unavailable>()("usine.unavailable", 503, {
  feature: Schema.Literals([
    "operator_actions",
    "github_access_check",
    "github_identity",
    "pull_request_files",
    "file_contents",
    "commit_checks",
    "configuration_choices",
    "configuration_editing",
    "upgrades",
    "plugins",
  ]),
}) {}

/** A store of the instance failed; the server log has the cause. */
export class StoreFailed extends ApiError<StoreFailed>()("usine.store_failed", 500, {
  store: Schema.Literals([
    "configuration",
    "runtime",
    "conversation",
    "permission",
    "review",
    "member",
    "computer",
  ]),
  /** What usine tried to do, as its log names it. */
  operation: Schema.String,
}) {}

export class ProjectNotFound extends ApiError<ProjectNotFound>()("usine.project_not_found", 404, {
  project: Schema.String,
}) {}

export class RepositoryNotInProject extends ApiError<RepositoryNotInProject>()(
  "usine.repository_not_in_project",
  404,
  { project: Schema.String, repository: RepositoryName },
) {}

/** No project of the instance holds the repository. */
export class RepositoryWithoutProject extends ApiError<RepositoryWithoutProject>()(
  "usine.repository_without_project",
  404,
  { repository: RepositoryName },
) {}

export class ItemNotFound extends ApiError<ItemNotFound>()("usine.item_not_found", 404, {
  repository: RepositoryName,
  item: Schema.Int,
}) {}

const laneDestination = {
  lane: BoardLaneReference,
  writableLanes: Schema.String,
  writableCount: Schema.Int,
};

export class LaneNotFound extends ApiError<LaneNotFound>()("usine.lane_not_found", 404, {
  ...laneDestination,
  reason: Schema.Literals(["missing", "ambiguous"]),
}) {}

export class LaneReadOnly extends ApiError<LaneReadOnly>()(
  "usine.lane_read_only",
  409,
  laneDestination,
) {}

/** No loaded loop has the name, or its short name is ambiguous. */
export class LoopNotFound extends ApiError<LoopNotFound>()("usine.loop_not_found", 404, {
  loop: LoopName,
}) {}

/** No plugin of the instance has the name: the server didn't load, refuse, or fail one by it. */
export class PluginNotFound extends ApiError<PluginNotFound>()("plugin.not_found", 404, {
  plugin: PluginName,
}) {}

export class AgentNotFound extends ApiError<AgentNotFound>()("usine.agent_not_found", 404, {
  agent: AgentName,
}) {}

/** The worker is in `usine.yaml` or still runs attempts; `running` counts them. */
export class LeftoversDiscardRejected extends ApiError<LeftoversDiscardRejected>()(
  "usine.leftovers_discard_rejected",
  409,
  { worker: WorkerName, running: Schema.Int },
) {}

export class WorkerPreflightRejected extends ApiError<WorkerPreflightRejected>()(
  "usine.worker_preflight_rejected",
  409,
  {
    worker: WorkerName,
    reason: Schema.Literals([
      "not_configured",
      "attempt_running",
      "preflight_running",
      "unavailable",
    ]),
  },
) {}

/** The upgrade can't be requested or canceled now; `detail` says why. */
export class UpgradeRefused extends ApiError<UpgradeRefused>()("usine.upgrade_refused", 409, {
  detail: Schema.String,
}) {}

// run

export class RunNotFound extends ApiError<RunNotFound>()("run.not_found", 404, {
  runId: RunId,
}) {}

/** The run's state doesn't allow the action. `state` is the run state's tag, such as `Running`. */
export class RunOperationRejected extends ApiError<RunOperationRejected>()(
  "run.operation_rejected",
  409,
  {
    runId: RunId,
    operation: Schema.Literals([
      "approve",
      "retry",
      "resolveFailure",
      "applyCiLabels",
      "pickOutcome",
      "runAgain",
      "cancel",
    ]),
    state: Schema.String,
  },
) {}

/** A run on this item prevents retry or run again. */
export class RunRetryBlocked extends ApiError<RunRetryBlocked>()("run.retry_blocked", 409, {
  runId: RunId,
  openRunId: RunId,
  openLoop: LoopName,
}) {}

/**
 * A retry would use another agent than the one that the run opened with, and one of the two
 * targets workers.
 */
export class RunRetryAgentLimited extends ApiError<RunRetryAgentLimited>()(
  "run.retry_agent_limited",
  409,
  { runId: RunId, openedWith: AgentName, agent: AgentName },
) {}

/**
 * A run again names an agent that is limited to other workers than the loop, so no worker could take
 * the new run.
 */
export class RunAgentWorkersDisjoint extends ApiError<RunAgentWorkersDisjoint>()(
  "run.agent_workers_disjoint",
  409,
  {
    runId: RunId,
    loop: LoopName,
    /** The loop's workers, separated by commas. */
    loopWorkers: Schema.String,
    agent: AgentName,
    /** The agent's workers, separated by commas. */
    agentWorkers: Schema.String,
  },
) {}

/** The attempt no longer runs, or its channel refused the input; `detail` says why. */
export class RunInterventionRejected extends ApiError<RunInterventionRejected>()(
  "run.intervention_rejected",
  409,
  { runId: RunId, attemptId: AttemptId, detail: Schema.String },
) {}

/** GitHub refused the labels of the picked outcome; `detail` is GitHub's answer. */
export class OutcomeLabelsRefused extends ApiError<OutcomeLabelsRefused>()(
  "run.outcome_labels_refused",
  502,
  { runId: RunId, outcome: OutcomeName, detail: Schema.String },
) {}

export class EffectDeliveryFailed extends ApiError<EffectDeliveryFailed>()(
  "effect.delivery_failed",
  409,
  { detail: Schema.NonEmptyString },
) {}

export class EffectNotRetryable extends ApiError<EffectNotRetryable>()(
  "effect.not_retryable",
  409,
  { applicationId: Schema.Int, state: Schema.String },
) {}

export class WorkflowRerunRefused extends ApiError<WorkflowRerunRefused>()(
  "workflow.rerun_refused",
  409,
  {
    workflowRunId: WorkflowRerunRefusedError.fields.workflowRunId,
    head: CommitSha,
    reason: WorkflowRerunRefusedError.fields.reason,
  },
) {}

export class CiNotPassed extends ApiError<CiNotPassed>()("run.ci_not_passed", 409, {
  runId: RunId,
  head: CommitSha,
  detail: Schema.String,
}) {}

export class AttemptNotFound extends ApiError<AttemptNotFound>()("run.attempt_not_found", 404, {
  runId: RunId,
  attemptId: AttemptId,
}) {}

export class OutputNotFound extends ApiError<OutputNotFound>()("run.output_not_found", 404, {
  runId: RunId,
  output: StepOutputName,
}) {}

/** Retention deleted the output's content; `prunedAt` is an ISO 8601 timestamp. */
export class OutputPruned extends ApiError<OutputPruned>()("run.output_pruned", 410, {
  output: StepOutputName,
  prunedAt: Schema.String,
}) {}

/** The run is canceled, and the stop of its attempt isn't confirmed. */
export class CancellationUnconfirmed extends ApiError<CancellationUnconfirmed>()(
  "run.cancellation_unconfirmed",
  500,
  { attemptId: AttemptId },
) {}

export class CycleBudgetResetRejected extends ApiError<CycleBudgetResetRejected>()(
  "run.cycle_budget_reset_rejected",
  409,
  { askId: CycleBudgetAskId },
) {}

/**
 * Review marks for another commit than the walkthrough's. `pinned` is false when the output's
 * content names no commit, and `commit` is then null.
 */
export class WalkthroughStampMismatch extends ApiError<WalkthroughStampMismatch>()(
  "run.walkthrough_stamp_mismatch",
  409,
  {
    runId: RunId,
    output: StepOutputName,
    stamp: Schema.String,
    pinned: Schema.Boolean,
    commit: Schema.NullOr(Schema.String),
  },
) {}

// merge: one code per reason usine refuses a merge, which `mergeCheck` gives as `can.merge`, except
// `merge.method_changed`, since a check confirms no method.

export class MergeHeadMoved extends ApiError<MergeHeadMoved>()("merge.head_moved", 409, {
  expected: HeadMoved.fields.expected,
  actual: HeadMoved.fields.actual,
}) {}

export class MergePullRequestNotOpen extends ApiError<MergePullRequestNotOpen>()(
  "merge.pull_request_not_open",
  409,
  { state: PullRequestNotOpen.fields.state },
) {}

export class MergeDraftPullRequest extends ApiError<MergeDraftPullRequest>()(
  "merge.draft_pull_request",
  409,
  {},
) {}

export class MergeReleasePullRequest extends ApiError<MergeReleasePullRequest>()(
  "merge.release_pull_request",
  409,
  { branch: ReleasePullRequest.fields.branch, pattern: ReleasePullRequest.fields.pattern },
) {}

export class MergeConflict extends ApiError<MergeConflict>()("merge.merge_conflict", 409, {}) {}

export class MergeabilityUnknown extends ApiError<MergeabilityUnknown>()(
  "merge.mergeability_unknown",
  409,
  {},
) {}

export class MergeChecksMissing extends ApiError<MergeChecksMissing>()(
  "merge.checks_missing",
  409,
  {},
) {}

export class MergeChecksPending extends ApiError<MergeChecksPending>()(
  "merge.checks_pending",
  409,
  {},
) {}

export class MergeChecksFailed extends ApiError<MergeChecksFailed>()(
  "merge.checks_failed",
  409,
  {},
) {}

export class MergeAttemptRunning extends ApiError<MergeAttemptRunning>()(
  "merge.attempt_running",
  409,
  { runId: AttemptRunning.fields.runId, state: AttemptRunning.fields.state },
) {}

export class MergeMethodNotAllowedRefusal extends ApiError<MergeMethodNotAllowedRefusal>()(
  "merge.merge_method_not_allowed",
  409,
  { method: MergeMethodNotAllowed.fields.method },
) {}

export class MergeNoMethod extends ApiError<MergeNoMethod>()("merge.no_method", 409, {}) {}

export class MergeMethodChanged extends ApiError<MergeMethodChanged>()(
  "merge.method_changed",
  409,
  { expected: MethodChanged.fields.expected, actual: MethodChanged.fields.actual },
) {}

/** GitHub refused the merge; `detail` is GitHub's answer. */
export class MergeRefusedByGitHub extends ApiError<MergeRefusedByGitHub>()(
  "merge.github_refused",
  409,
  { status: Schema.Int, detail: Schema.String },
) {}

/** The refusals of `mergePullRequest`, one per `merge.*` code. */
export const mergeRefusals = [
  MergeHeadMoved,
  MergePullRequestNotOpen,
  MergeDraftPullRequest,
  MergeReleasePullRequest,
  MergeConflict,
  MergeabilityUnknown,
  MergeChecksMissing,
  MergeChecksPending,
  MergeChecksFailed,
  MergeAttemptRunning,
  MergeMethodNotAllowedRefusal,
  MergeNoMethod,
  MergeMethodChanged,
  MergeRefusedByGitHub,
] as const;

// code_host: the instance's GitHub identity.

/** A GitHub request failed; `detail` is what GitHub or the network answered. */
export class CodeHostRequestFailed extends ApiError<CodeHostRequestFailed>()(
  "code_host.request_failed",
  502,
  { operation: Schema.String, status: Schema.NullOr(Schema.Int), detail: Schema.String },
) {}

/** GitHub answered with a body that breaks its API contract. */
export class CodeHostResponseInvalid extends ApiError<CodeHostResponseInvalid>()(
  "code_host.response_invalid",
  502,
  { operation: Schema.String, detail: Schema.String },
) {}

/** GitHub limits usine's requests until `retryAt`, an ISO 8601 timestamp. */
export class CodeHostRateLimited extends ApiError<CodeHostRateLimited>()(
  "code_host.rate_limited",
  503,
  { operation: Schema.String, retryAt: Schema.String },
) {}

/** The GitHub App has no single active installation. */
export class InstallationUnusable extends ApiError<InstallationUnusable>()(
  "code_host.installation_unusable",
  503,
  { reason: Schema.Literals(["missing", "multiple", "suspended"]), detail: Schema.String },
) {}

/** The GitHub App lacks permissions; `permissions` lists them, such as `contents:write`. */
export class PermissionMissing extends ApiError<PermissionMissing>()(
  "code_host.permission_missing",
  503,
  { permissions: Schema.String },
) {}

/** The personal identity has no token that it can use; `detail` says why. */
export class TokenUnreadable extends ApiError<TokenUnreadable>()(
  "code_host.token_unreadable",
  503,
  {
    source: Schema.Literals(["gh", "environment"]),
    reason: Schema.String,
    detail: Schema.String,
  },
) {}

/** The identity can't use a registry repository; `reason` is why, such as `not_installed`. */
export class RepositoryUnreachable extends ApiError<RepositoryUnreachable>()(
  "code_host.repository_unreachable",
  503,
  { repository: RepositoryName, reason: Schema.String, detail: Schema.String },
) {}

export class CodeHostItemNotFound extends ApiError<CodeHostItemNotFound>()(
  "code_host.item_not_found",
  404,
  { item: Schema.Int },
) {}

/** GitHub has no pull request commits or commit comparison for the selection. */
export class ChangesNotFound extends ApiError<ChangesNotFound>()(
  "code_host.changes_not_found",
  404,
  { scope: Schema.Literals(["pull_request", "commit_range"]) },
) {}

/** The pull request's base or head changed while usine read its files. */
export class PullRequestFilesChanged extends ApiError<PullRequestFilesChanged>()(
  "code_host.pull_request_files_changed",
  409,
  {},
) {}

/** usine couldn't read how it acts on GitHub; `detail` is the failure. */
export class IdentityUnreadable extends ApiError<IdentityUnreadable>()(
  "code_host.identity_unreadable",
  503,
  { detail: Schema.String },
) {}

export class BlobNotFound extends ApiError<BlobNotFound>()("code_host.blob_not_found", 404, {
  repository: RepositoryName,
  sha: BlobSha,
}) {}

export class BlobTooLarge extends ApiError<BlobTooLarge>()("code_host.blob_too_large", 413, {
  repository: RepositoryName,
  sha: BlobSha,
}) {}

export class BlobNotText extends ApiError<BlobNotText>()("code_host.blob_not_text", 415, {
  repository: RepositoryName,
  sha: BlobSha,
}) {}

// configuration

/** The configuration has no such kind, entity, revision, or loop; `detail` names it. */
export class ConfigurationNotFound extends ApiError<ConfigurationNotFound>()(
  "configuration.not_found",
  404,
  { detail: Schema.String },
) {}

/** A configuration write based on revision `expected`, while the stored one is `current`. */
export class StaleRevisionRefusal extends ApiError<StaleRevisionRefusal>()(
  "configuration.stale_revision",
  409,
  { expected: ConfigurationRevisionNumber, current: ConfigurationRevisionNumber },
) {}

/** The proposed configuration's problems, by entity and field path. */
export class ConfigurationInvalidRefusal extends ApiError<ConfigurationInvalidRefusal>()(
  "configuration.invalid",
  422,
  {
    problems: Schema.NonEmptyArray(
      Schema.Struct({ entity: ConfigurationEntityKey, ...ConfigProblem.fields }),
    ),
  },
) {}

/** Later revisions changed `entities`, which the revert would overwrite. */
export class ConfigurationRevertRefusal extends ApiError<ConfigurationRevertRefusal>()(
  "configuration.revert_blocked",
  409,
  { entities: Schema.NonEmptyArray(ConfigurationEntityKey) },
) {}

/**
 * A reload refused because `usine.yaml` changed in a way that needs a restart of `usine up`.
 * `fields` are paths into `usine.yaml`, such as `tracing` or `workers.build-1.kind`.
 */
export class RestartRequiredRefusal extends ApiError<RestartRequiredRefusal>()(
  "configuration.restart_required",
  409,
  {
    blocks: Schema.NonEmptyArray(RestartBlock),
    fields: Schema.NonEmptyArray(Schema.NonEmptyString),
  },
) {}

/**
 * The worker preflight failure behind a refused reload. The check's observation isn't sent to the
 * client.
 */
export const ReloadPreflightFailure = Schema.Union([
  Schema.TaggedStruct("WorkerCapabilityError", {
    worker: WorkerName,
    capability: WorkerCapability,
    message: Schema.String,
  }),
  Schema.TaggedStruct("ExecutorOperationError", {
    operation: ExecutorOperation,
    message: Schema.String,
  }),
  Schema.TaggedStruct("CredentialUnavailableError", {
    repository: RepositoryName,
    message: Schema.String,
  }),
]);
export type ReloadPreflightFailure = typeof ReloadPreflightFailure.Type;

/**
 * A reload refused because worker preflight failed for the agents and workers it adds or gives
 * more slots.
 */
export class ReloadPreflightRefusal extends ApiError<ReloadPreflightRefusal>()(
  "configuration.reload_preflight_failed",
  409,
  {
    agents: Schema.Array(AgentName),
    workers: Schema.Array(WorkerName),
    cause: ReloadPreflightFailure,
  },
) {}

/**
 * A reload refused because `usine.yaml` or a file it depends on couldn't be loaded; `detail` is
 * the loader's diagnostic.
 */
export class FactoryConfigRefusal extends ApiError<FactoryConfigRefusal>()(
  "configuration.load_failed",
  422,
  { file: InstancePath, stage: FileStage, detail: Schema.String },
) {}

/** The reason a reload kept the running instance. */
export type ReloadRefusal = RestartRequiredRefusal | ReloadPreflightRefusal | FactoryConfigRefusal;

// conversation

export class InvalidAttachment extends ApiError<InvalidAttachment>()(
  "conversation.invalid_attachment",
  422,
  { detail: Schema.String },
) {}

export class ConversationNotFound extends ApiError<ConversationNotFound>()(
  "conversation.not_found",
  404,
  { conversation: Schema.String },
) {}

export class TurnNotFound extends ApiError<TurnNotFound>()("conversation.turn_not_found", 404, {
  conversation: Schema.String,
  turn: Schema.String,
}) {}

/** The conversation names a project that doesn't exist; `detail` names it. */
export class ProjectUnknown extends ApiError<ProjectUnknown>()(
  "conversation.project_unknown",
  404,
  { detail: Schema.String },
) {}

/** The turn changed while it was being canceled. */
export class TurnConflict extends ApiError<TurnConflict>()("conversation.turn_conflict", 409, {
  turn: Schema.String,
}) {}

/** Only a turn that waits for a computer can move to the instance. */
export class TurnNotWaiting extends ApiError<TurnNotWaiting>()(
  "conversation.turn_not_waiting",
  409,
  { turn: Schema.String },
) {}

/** The calling member has no computer with this ID. */
export class ComputerNotFound extends ApiError<ComputerNotFound>()(
  "conversation.computer_not_found",
  404,
  { computer: Schema.String },
) {}

export class ComputerNotConnected extends ApiError<ComputerNotConnected>()(
  "conversation.computer_not_connected",
  409,
  { computer: Schema.String },
) {}

/** The supervisor can't take the request; `detail` says why, as its status does. */
export class SupervisorNotReady extends ApiError<SupervisorNotReady>()(
  "conversation.supervisor_not_ready",
  409,
  { detail: Schema.String },
) {}

export class PermissionRequestNotFound extends ApiError<PermissionRequestNotFound>()(
  "conversation.request_not_found",
  404,
  { request: Schema.String },
) {}

export class RequestAnswered extends ApiError<RequestAnswered>()(
  "conversation.request_answered",
  409,
  { request: Schema.String },
) {}

/** `always` for an operation outside a project, which no standing grant can cover. */
export class NotGrantable extends ApiError<NotGrantable>()("conversation.not_grantable", 400, {
  request: Schema.String,
}) {}

export class GrantNotFound extends ApiError<GrantNotFound>()("conversation.grant_not_found", 404, {
  grant: Schema.String,
}) {}

/** The errors of the operator group's endpoints, beside the shared ones. */
export const operatorErrors = [
  Unavailable,
  StoreFailed,
  ProjectNotFound,
  RepositoryNotInProject,
  RepositoryWithoutProject,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  LoopNotFound,
  PluginNotFound,
  AgentNotFound,
  LeftoversDiscardRejected,
  WorkerPreflightRejected,
  UpgradeRefused,
  RunNotFound,
  RunOperationRejected,
  RunRetryBlocked,
  RunRetryAgentLimited,
  RunAgentWorkersDisjoint,
  RunInterventionRejected,
  OutcomeLabelsRefused,
  CiNotPassed,
  WorkflowRerunRefused,
  EffectNotRetryable,
  EffectDeliveryFailed,
  AttemptNotFound,
  OutputNotFound,
  OutputPruned,
  CancellationUnconfirmed,
  CycleBudgetResetRejected,
  WalkthroughStampMismatch,
  ...mergeRefusals,
  CodeHostRequestFailed,
  CodeHostResponseInvalid,
  CodeHostRateLimited,
  InstallationUnusable,
  PermissionMissing,
  TokenUnreadable,
  RepositoryUnreachable,
  CodeHostItemNotFound,
  ChangesNotFound,
  PullRequestFilesChanged,
  IdentityUnreadable,
  BlobNotFound,
  BlobTooLarge,
  BlobNotText,
  ConfigurationNotFound,
  StaleRevisionRefusal,
  ConfigurationInvalidRefusal,
  ConfigurationRevertRefusal,
  RestartRequiredRefusal,
  ReloadPreflightRefusal,
  FactoryConfigRefusal,
  InvalidAttachment,
  ConversationNotFound,
  TurnNotFound,
  ProjectUnknown,
  TurnConflict,
  TurnNotWaiting,
  ComputerNotFound,
  ComputerNotConnected,
  SupervisorNotReady,
  PermissionRequestNotFound,
  RequestAnswered,
  NotGrantable,
  GrantNotFound,
] as const;
