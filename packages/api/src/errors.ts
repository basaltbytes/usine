import { Permission } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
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
import { MessageCode } from "@usine/core/message";
import {
  AttemptRunning,
  HeadMoved,
  MergeMethodNotAllowed,
  PullRequestNotOpen,
  ReleasePullRequest,
} from "@usine/core/merge";
import { OperationName } from "@usine/core/plugin";
import { BlobSha, CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepOutputName } from "@usine/core/step/output";
import { ExecutorOperation, WorkerCapability, WorkerName } from "@usine/core/worker";
import { type Brand, type Cause, Predicate, Schema } from "effect";
import { RestartBlock } from "./configuration/instance.ts";

/** The wire fields of an API error whose code is `Code` and whose data has `Fields`. */
type ApiErrorStruct<Code extends string, Fields extends Schema.Struct.Fields> = Schema.Struct<{
  readonly code: Schema.Literal<Code>;
  readonly data: Schema.Struct<Fields>;
  readonly message: typeof Schema.String;
}>;

/** An API error class: one code, its HTTP status, and the schema of its data. */
export type ApiErrorClass<
  Self,
  Code extends string,
  Fields extends Schema.Struct.Fields,
> = Schema.Class<Self, ApiErrorStruct<Code, Fields>, Cause.YieldableError> & {
  readonly code: Code;
  readonly status: number;
  readonly data: Schema.Struct<Fields>;
};

/**
 * Returns the class of the API error `code`, answered with `status`, whose data has `fields`. The
 * wire shape is `{ code, data, message }`: `message` is the sentence that the catalog entry of
 * `code` builds from `data` (see `apiError` in `@usine/api/messages`), and `data` holds every value
 * that the sentence names.
 */
export const ApiError =
  <Self>() =>
  <const Code extends string, const Fields extends Schema.Struct.Fields>(
    code: Code,
    status: number,
    fields: Fields,
  ): ApiErrorClass<Self, Code, Fields> => {
    const data = Schema.Struct(fields);
    const base = Schema.Error<Self>(code)(
      {
        code: Schema.Literal(code),
        data,
        message: Schema.String.annotate({
          description:
            "The sentence, as Markdown, that the catalog entry of `code` builds from `data`.",
        }),
      },
      { httpApiStatus: status, title: code },
    );
    // SAFETY: `base` is the class of `Self` with these fields; `Self` is the subclass, so the
    // conditional type of `Schema.Error` can't resolve here.
    // oxlint-disable-next-line usine/no-chained-type-assertions -- the unresolved conditional type has no overlap to narrow through
    return Object.assign(base, { code, status, data }) as unknown as ApiErrorClass<
      Self,
      Code,
      Fields
    >;
  };

// Shared: every operator endpoint can answer these.

/** The credential may not call the operation. */
export class AccessDenied extends ApiError<AccessDenied>()("access.denied", 403, {
  /**
   * `permission` when the member lacks `permission` on the operation's scope, `supervisor_turn`
   * for a supervisor turn's read-only credential, `operator_api_only` for a supervisor credential
   * outside the operator API, `token_ceiling` for a token whose operation ceiling leaves the
   * operation out, `member_required` for a credential without a member, `local` for an operation
   * that only the local admin token calls, `setup_incomplete` for the setup session outside setup,
   * `browser_session_required` for a device token that manages tokens, and `personal_identity`
   * for a member whom the instance's personal identity keeps from signing in.
   */
  reason: Schema.Literals([
    "permission",
    "supervisor_turn",
    "operator_api_only",
    "token_ceiling",
    "member_required",
    "local",
    "setup_incomplete",
    "browser_session_required",
    "personal_identity",
  ]),
  permission: Permission,
  /** The operation ID, such as `operator.approve`. */
  operation: Schema.String,
  /**
   * Where the member lacks `permission`: on the project `project`, on the instance, or `any` when
   * the refusal doesn't name a scope.
   */
  scope: Schema.Literals(["project", "instance", "any"]),
  /** The project of a `project` scope, and `""` for the others. */
  project: Schema.String,
}) {}

/** A part of the request doesn't decode. */
export class RequestInvalid extends ApiError<RequestInvalid>()("request.invalid", 400, {
  part: Schema.Literals(["path", "query", "headers", "body"]),
  /** What the decoder refused, as it reports it. */
  issue: Schema.String,
}) {}

/** The request carries no valid credential. */
export class Unauthenticated extends ApiError<Unauthenticated>()("auth.unauthenticated", 401, {}) {}

/** A browser request from another origin, or a session write without its CSRF token. */
export class CrossSiteRequest extends ApiError<CrossSiteRequest>()("auth.cross_site_request", 403, {
  reason: Schema.Literals(["origin", "method", "headers", "csrf"]),
}) {}

/**
 * The request's `X-Usine-Api-Version` header names another version than the server's. Before v1,
 * a client and its server must be at the same release.
 */
export class VersionMismatch extends ApiError<VersionMismatch>()("api.version_mismatch", 426, {
  /** The server's release, such as `0.14.0`. */
  server: Schema.String,
  /** The version that the request's header names. */
  client: Schema.String,
}) {}

// usine

/** A part of the server that isn't running yet, such as GitHub before setup. */
export class Unavailable extends ApiError<Unavailable>()("usine.unavailable", 503, {
  feature: Schema.Literals([
    "operator_actions",
    "github_access_check",
    "github_identity",
    "pull_request_files",
    "file_contents",
    "configuration_choices",
    "configuration_editing",
    "upgrades",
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

export class LaneNotFound extends ApiError<LaneNotFound>()("usine.lane_not_found", 404, {
  lane: Schema.String,
}) {}

export class LaneReadOnly extends ApiError<LaneReadOnly>()("usine.lane_read_only", 409, {
  lane: Schema.String,
}) {}

/** No loaded loop has the name, or its short name is ambiguous. */
export class LoopNotFound extends ApiError<LoopNotFound>()("usine.loop_not_found", 404, {
  loop: LoopName,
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

/** Another run of the same loop and item, `openRunId`, is open. */
export class RunRetryBlocked extends ApiError<RunRetryBlocked>()("run.retry_blocked", 409, {
  runId: RunId,
  openRunId: RunId,
}) {}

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

/** CI on the recorded head hasn't passed in full; `detail` says what usine found. */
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

// merge: one code per reason usine refuses a merge, which `mergeCheck` gives as `can.merge`.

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

/** A reload refused because `usine.yaml` or a file it depends on couldn't be loaded. */
export class FactoryConfigRefusal extends ApiError<FactoryConfigRefusal>()(
  "configuration.load_failed",
  422,
  { file: InstancePath, stage: FileStage },
) {}

/** The reason a reload kept the running instance. */
export type ReloadRefusal = RestartRequiredRefusal | ReloadPreflightRefusal | FactoryConfigRefusal;

// conversation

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

// operation: the route that calls a declared operation of a plugin or of the core.

/** No loaded plugin declares the operation, and the core doesn't either. */
export class OperationUnknown extends ApiError<OperationUnknown>()("operation.unknown", 404, {
  operation: OperationName,
}) {}

/**
 * The parameters don't decode with the operation's schema, or the repository is missing for an
 * operation whose scope is a repository, given for another operation, or not registered.
 */
export class OperationParametersInvalid extends ApiError<OperationParametersInvalid>()(
  "operation.parameters_invalid",
  400,
  {
    operation: OperationName,
    /** What the decoder or the repository check refused. */
    issues: Schema.String,
  },
) {}

/** A call of the operation with the same parameters and repository is still running. */
export class OperationInProgress extends ApiError<OperationInProgress>()(
  "operation.in_progress",
  409,
  { operation: OperationName },
) {}

/**
 * The operation refused the call: a plugin's refusal, or the error that the typed endpoint of a
 * core operation answers, such as `run.operation_rejected`. Unlike the other API errors, its code,
 * data, and sentence are the operation's own, so its code is any code of the core's catalog or of
 * the plugin's.
 */
export class OperationRefused extends Schema.Error<
  OperationRefused,
  Brand.Brand<"@usine/api/errors/OperationRefused">
>("OperationRefused")(
  {
    code: MessageCode,
    data: Schema.JsonObject,
    message: Schema.String.annotate({
      description:
        "The sentence, as Markdown, that the catalog entry of `code` builds from `data`.",
    }),
  },
  { httpApiStatus: 409, title: "OperationRefused" },
) {}

// plugin

/** The layer of the plugin that declares the operation isn't running. */
export class PluginNotRunning extends ApiError<PluginNotRunning>()("plugin.not_running", 503, {
  operation: OperationName,
  plugin: Schema.String,
}) {}

/**
 * The operation's handler timed out, failed with anything but a refusal, died, or answered a code
 * outside its catalog. usine reports the failure on its plugin.
 */
export class PluginOperationFailed extends ApiError<PluginOperationFailed>()(
  "plugin.operation_failed",
  502,
  { operation: OperationName },
) {}

/**
 * The MCP tool `callOperation` refuses an operation that the calling token doesn't list among its
 * plugin operations, before it calls the operations route. `operation` is the name as the agent
 * passed it.
 */
export class OperationNotListed extends ApiError<OperationNotListed>()(
  "operation.not_listed",
  403,
  { operation: Schema.String },
) {}

// auth: sign-in, sessions, tokens, and members.

/** Operation IDs of a token's ceiling that the published API doesn't have, comma-separated. */
export class UnknownOperations extends ApiError<UnknownOperations>()(
  "auth.unknown_operations",
  400,
  { operations: Schema.String, count: Schema.Int },
) {}

/**
 * Plugin operations of a token's list that no loaded plugin declares, comma-separated. The core's
 * operations are never listed: a token admits one through the ID of its typed endpoint.
 */
export class UnknownPluginOperations extends ApiError<UnknownPluginOperations>()(
  "auth.unknown_plugin_operations",
  400,
  { operations: Schema.String, count: Schema.Int },
) {}

/** Plugin operations of a token's list whose permission the member holds in no scope. */
export class PluginOperationsExceeded extends ApiError<PluginOperationsExceeded>()(
  "auth.plugin_operations_exceeded",
  403,
  { operations: Schema.String, count: Schema.Int },
) {}

/** A GitHub sign-in callback whose state doesn't match the browser's. */
export class SignInUnverified extends ApiError<SignInUnverified>()(
  "auth.sign_in_unverified",
  400,
  {},
) {}

/** The GitHub sign-in, on the web or for a device, expired or was already completed. */
export class SignInExpired extends ApiError<SignInExpired>()("auth.sign_in_expired", 401, {
  flow: Schema.Literals(["web", "device"]),
}) {}

/**
 * A one-time sign-in link that expired or was already used, or whose member was removed since it
 * was issued.
 */
export class SignInLinkInvalid extends ApiError<SignInLinkInvalid>()("auth.link_invalid", 401, {
  reason: Schema.Literals(["expired", "member_removed"]),
}) {}

/** The instance has members, so the first enrollment of setup is over. */
export class SetupCompleted extends ApiError<SetupCompleted>()("auth.setup_completed", 409, {}) {}

/** Too many sign-in requests from the client, or to the instance, in the last minute. */
export class SignInRateLimited extends ApiError<SignInRateLimited>()(
  "auth.rate_limited",
  429,
  {},
) {}

/** A device sign-in polled again before its interval. */
export class PollTooSoon extends ApiError<PollTooSoon>()("auth.poll_too_soon", 429, {}) {}

/** GitHub sign-in is off while the instance acts on GitHub as the personal identity `login`. */
export class GitHubSignInOff extends ApiError<GitHubSignInOff>()("auth.github_sign_in_off", 403, {
  login: Schema.String,
}) {}

/** The instance has no usable GitHub client ID and secret for sign-in. */
export class GitHubSignInUnavailable extends ApiError<GitHubSignInUnavailable>()(
  "auth.github_sign_in_unavailable",
  503,
  {
    reason: Schema.Literals(["invalid_configuration", "unreadable_credentials", "not_configured"]),
  },
) {}

/** A request to GitHub for sign-in, or to look up an account, failed or timed out. */
export class GitHubAuthorizationFailed extends ApiError<GitHubAuthorizationFailed>()(
  "auth.github_failed",
  502,
  {},
) {}

/** GitHub refused the authorization of a web or device sign-in. */
export class GitHubAuthorizationRefused extends ApiError<GitHubAuthorizationRefused>()(
  "auth.github_refused",
  403,
  { flow: Schema.Literals(["web", "device"]) },
) {}

/** The GitHub account isn't a member of the instance. */
export class NotAMember extends ApiError<NotAMember>()("auth.not_a_member", 403, {}) {}

/**
 * The instance acts on GitHub as the personal identity `login`, so only that account can sign in.
 */
export class PersonalIdentityOnly extends ApiError<PersonalIdentityOnly>()(
  "auth.personal_identity_only",
  403,
  { login: Schema.String },
) {}

/** The member or the device token that posted a supervisor message is gone. */
export class PostingCredentialRevoked extends ApiError<PostingCredentialRevoked>()(
  "auth.posting_credential_revoked",
  403,
  { credential: Schema.Literals(["member", "token"]) },
) {}

/** A member with the account's ID or login exists already. */
export class MemberExists extends ApiError<MemberExists>()("auth.member_exists", 409, {
  login: Schema.String,
}) {}

/** Another member has the login. */
export class LoginTaken extends ApiError<LoginTaken>()("auth.login_taken", 409, {
  login: Schema.String,
}) {}

/** The member is the last instance admin. */
export class LastAdmin extends ApiError<LastAdmin>()("auth.last_admin", 409, {}) {}

/**
 * Members can't be added, and the account `login` can't be removed, while the instance acts on
 * GitHub as the personal identity `login`.
 */
export class PersonalIdentityMembers extends ApiError<PersonalIdentityMembers>()(
  "auth.personal_identity_members",
  409,
  { login: Schema.String, action: Schema.Literals(["add", "remove"]) },
) {}

/** The instance has no configuration yet, so it has no role bindings to grant. */
export class ConfigurationMissing extends ApiError<ConfigurationMissing>()(
  "auth.configuration_missing",
  503,
  {},
) {}

/** The token's scopes exceed the caller's permissions. */
export class ScopesExceeded extends ApiError<ScopesExceeded>()("auth.scopes_exceeded", 403, {}) {}

/** The token's operations exceed the operation ceiling of the caller's token. */
export class OperationsExceeded extends ApiError<OperationsExceeded>()(
  "auth.operations_exceeded",
  403,
  {},
) {}

/** The token's expiry isn't in the future. */
export class ExpiryInPast extends ApiError<ExpiryInPast>()("auth.expiry_in_past", 400, {}) {}

/**
 * The token to create, or whose scopes to set, would outlive the caller's device token.
 */
export class ExpiryBeyondCaller extends ApiError<ExpiryBeyondCaller>()(
  "auth.expiry_beyond_caller",
  403,
  { action: Schema.Literals(["create", "set_scopes"]) },
) {}

/** A browser session follows the member's role bindings, so its scopes can't be set. */
export class SessionScopesFixed extends ApiError<SessionScopesFixed>()(
  "auth.session_scopes_fixed",
  400,
  {},
) {}

/** The member has no token with the ID. */
export class TokenNotFound extends ApiError<TokenNotFound>()("auth.token_not_found", 404, {
  token: Schema.String,
}) {}

/** Every member can sign in, so setup opens no session for the account of a personal identity. */
export class NoPersonalIdentity extends ApiError<NoPersonalIdentity>()(
  "auth.no_personal_identity",
  409,
  {},
) {}

// setup

/** The server serves no setup. */
export class SetupUnavailable extends ApiError<SetupUnavailable>()("setup.unavailable", 503, {}) {}

/** A GitHub App creation callback whose state doesn't match the browser's. */
export class AppCreationUnverified extends ApiError<AppCreationUnverified>()(
  "setup.app_creation_unverified",
  400,
  {},
) {}

/** The App creation expired or was already completed. */
export class AppCreationExpired extends ApiError<AppCreationExpired>()(
  "setup.app_creation_expired",
  400,
  {},
) {}

/** GitHub didn't convert the App manifest into an App. */
export class AppCreationFailed extends ApiError<AppCreationFailed>()(
  "setup.app_creation_failed",
  502,
  {},
) {}

/** The instance already has App credentials. */
export class AppExists extends ApiError<AppExists>()("setup.app_exists", 409, {}) {}

/** The App's private key can't sign. */
export class PrivateKeyUnusable extends ApiError<PrivateKeyUnusable>()(
  "setup.private_key_unusable",
  400,
  {},
) {}

/** The text to restore isn't App credentials. */
export class AppCredentialsInvalid extends ApiError<AppCredentialsInvalid>()(
  "setup.app_credentials_invalid",
  400,
  {},
) {}

/** The saved App credentials don't load; `detail` says why. */
export class AppCredentialsUnusable extends ApiError<AppCredentialsUnusable>()(
  "setup.app_credentials_unusable",
  409,
  { detail: Schema.String },
) {}

/** The App credentials couldn't be written; `detail` says why. */
export class AppCredentialsUnwritable extends ApiError<AppCredentialsUnwritable>()(
  "setup.app_credentials_unwritable",
  500,
  { detail: Schema.String },
) {}

/** Setup couldn't read the instance folder's setup files, or the App ID setting. */
export class SetupFilesUnreadable extends ApiError<SetupFilesUnreadable>()(
  "setup.files_unreadable",
  500,
  { part: Schema.Literals(["files", "app_id"]) },
) {}

/** Setup couldn't record that App creation started. */
export class ProgressUnwritable extends ApiError<ProgressUnwritable>()(
  "setup.progress_unwritable",
  500,
  {},
) {}

/** Setup couldn't check the App's installation and access. */
export class AppCheckFailed extends ApiError<AppCheckFailed>()("setup.app_check_failed", 502, {}) {}

/** The runtime runs, so setup can't change the GitHub identity or replace the App. */
export class RuntimeRunning extends ApiError<RuntimeRunning>()("setup.runtime_running", 409, {
  action: Schema.Literals(["identity", "replace_app"]),
}) {}

/** The environment sets the App, with the `count` variables `variables`. */
export class AppInEnvironment extends ApiError<AppInEnvironment>()(
  "setup.app_in_environment",
  409,
  { variables: Schema.String, count: Schema.Int },
) {}

/** The App credentials couldn't be set aside; `detail` says why. */
export class AppSetAsideFailed extends ApiError<AppSetAsideFailed>()(
  "setup.app_set_aside_failed",
  500,
  { detail: Schema.String },
) {}

/** Only the account `login` of the operator's token can choose to act as it. */
export class PersonalIdentityCaller extends ApiError<PersonalIdentityCaller>()(
  "setup.personal_identity_caller",
  403,
  { login: Schema.String },
) {}

/**
 * The configuration doesn't allow a personal identity: the worker `worker` of kind `kind` isn't
 * local, or webhooks are on. `worker` and `kind` are empty for `webhooks`.
 */
export class PersonalIdentityRefused extends ApiError<PersonalIdentityRefused>()(
  "setup.personal_identity_refused",
  409,
  {
    reason: Schema.Literals(["remote_worker", "webhooks"]),
    worker: Schema.String,
    kind: Schema.String,
  },
) {}

/** usine can't use the operator's token; `detail` says why. */
export class PersonalIdentityUnavailable extends ApiError<PersonalIdentityUnavailable>()(
  "setup.personal_identity_unavailable",
  409,
  { detail: Schema.String },
) {}

/** Setup couldn't check the access of the personal identity; `detail` says why. */
export class AccessCheckFailed extends ApiError<AccessCheckFailed>()(
  "setup.access_check_failed",
  502,
  { detail: Schema.String },
) {}

// provider

/** The server serves no provider connections. */
export class ProviderUnavailable extends ApiError<ProviderUnavailable>()(
  "provider.unavailable",
  503,
  {},
) {}

/** A destination refused or failed a provider request; `detail` is what it answered. */
export class ProviderRequestFailed extends ApiError<ProviderRequestFailed>()(
  "provider.request_failed",
  503,
  { detail: Schema.String },
) {}

/** The errors of sign-in, sessions, tokens, and members. */
export const authErrors = [
  UnknownOperations,
  UnknownPluginOperations,
  PluginOperationsExceeded,
  SignInUnverified,
  SignInExpired,
  SignInLinkInvalid,
  SetupCompleted,
  SignInRateLimited,
  PollTooSoon,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  NotAMember,
  PersonalIdentityOnly,
  PostingCredentialRevoked,
  MemberExists,
  LoginTaken,
  LastAdmin,
  PersonalIdentityMembers,
  ConfigurationMissing,
  ScopesExceeded,
  OperationsExceeded,
  ExpiryInPast,
  ExpiryBeyondCaller,
  SessionScopesFixed,
  TokenNotFound,
  NoPersonalIdentity,
] as const;

/** The errors that the operations route answers beside the shared ones. */
export const operationErrors = [
  OperationUnknown,
  OperationParametersInvalid,
  OperationInProgress,
  OperationRefused,
  PluginNotRunning,
  PluginOperationFailed,
] as const;

/** The errors of setup. */
export const setupErrors = [
  SetupUnavailable,
  AppCreationUnverified,
  AppCreationExpired,
  AppCreationFailed,
  AppExists,
  PrivateKeyUnusable,
  AppCredentialsInvalid,
  AppCredentialsUnusable,
  AppCredentialsUnwritable,
  SetupFilesUnreadable,
  ProgressUnwritable,
  AppCheckFailed,
  RuntimeRunning,
  AppInEnvironment,
  AppSetAsideFailed,
  PersonalIdentityCaller,
  PersonalIdentityRefused,
  PersonalIdentityUnavailable,
  AccessCheckFailed,
] as const;

/** The errors of provider connections. */
export const providerErrors = [ProviderUnavailable, ProviderRequestFailed] as const;

/**
 * The errors that the middleware of the operator groups, and of the sign-in, setup, and provider
 * groups, answers for any endpoint.
 */
export const sharedErrors = [
  AccessDenied,
  RequestInvalid,
  Unauthenticated,
  CrossSiteRequest,
  VersionMismatch,
] as const;

/**
 * Every API error class whose code is its own, which is every class but `OperationRefused`. Each
 * code has an entry in the core's catalog.
 */
export const apiErrors = [
  ...sharedErrors,
  Unavailable,
  StoreFailed,
  ProjectNotFound,
  RepositoryNotInProject,
  RepositoryWithoutProject,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  LoopNotFound,
  AgentNotFound,
  LeftoversDiscardRejected,
  WorkerPreflightRejected,
  UpgradeRefused,
  RunNotFound,
  RunOperationRejected,
  RunRetryBlocked,
  RunInterventionRejected,
  OutcomeLabelsRefused,
  CiNotPassed,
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
  ConversationNotFound,
  TurnNotFound,
  ProjectUnknown,
  TurnConflict,
  SupervisorNotReady,
  PermissionRequestNotFound,
  RequestAnswered,
  NotGrantable,
  GrantNotFound,
  OperationUnknown,
  OperationParametersInvalid,
  OperationInProgress,
  PluginNotRunning,
  PluginOperationFailed,
  OperationNotListed,
  ...authErrors,
  ...setupErrors,
  ...providerErrors,
] as const;

type AnyApiError = (typeof apiErrors)[number];

/** The code of an API error. */
export type ApiErrorCode = AnyApiError["code"];

/** The decoded data of the API error `Code`. */
export type ApiErrorData<Code extends ApiErrorCode> = Extract<
  AnyApiError,
  { readonly code: Code }
>["data"]["Type"];

/** An API error as a client holds it: an `Error` whose `message` is the wire sentence. */
export interface ApiErrorValue<Code extends ApiErrorCode = ApiErrorCode> extends Error {
  readonly code: Code;
  readonly data: ApiErrorData<Code>;
}

/**
 * Whether `error` is the API error `code`: a decoded error class, or an `Error` that a client
 * wrapped around one, which keeps its `code` and `data`.
 */
export const isApiError = <Code extends ApiErrorCode>(
  // oxlint-disable-next-line usine/no-unknown-parameters -- a guard over what a request rejected with
  error: unknown,
  code: Code,
): error is ApiErrorValue<Code> =>
  error instanceof Error &&
  Predicate.hasProperty(error, "code") &&
  error.code === code &&
  Predicate.hasProperty(error, "data");
