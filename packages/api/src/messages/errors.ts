import type { MessageEntry } from "@usine/core/message";
import {
  AccessDenied,
  AgentNotFound,
  type ApiErrorCode,
  type ApiErrorData,
  AttemptNotFound,
  BlobNotFound,
  BlobNotText,
  BlobTooLarge,
  CancellationUnconfirmed,
  ChangesNotFound,
  CiNotPassed,
  CodeHostItemNotFound,
  CodeHostRateLimited,
  CodeHostRequestFailed,
  CodeHostResponseInvalid,
  ConfigurationInvalidRefusal,
  ConfigurationNotFound,
  ConfigurationRevertRefusal,
  ConversationNotFound,
  CrossSiteRequest,
  CycleBudgetResetRejected,
  FactoryConfigRefusal,
  GrantNotFound,
  IdentityUnreadable,
  InstallationUnusable,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  LeftoversDiscardRejected,
  LoopNotFound,
  MergeAttemptRunning,
  MergeChecksFailed,
  MergeChecksMissing,
  MergeChecksPending,
  MergeConflict,
  MergeDraftPullRequest,
  MergeHeadMoved,
  MergeMethodNotAllowedRefusal,
  MergeNoMethod,
  MergePullRequestNotOpen,
  MergeRefusedByGitHub,
  MergeReleasePullRequest,
  MergeabilityUnknown,
  NotGrantable,
  OutcomeLabelsRefused,
  OutputNotFound,
  OutputPruned,
  PermissionMissing,
  PermissionRequestNotFound,
  ProjectNotFound,
  ProjectUnknown,
  PullRequestFilesChanged,
  ReloadPreflightRefusal,
  RepositoryNotInProject,
  RepositoryUnreachable,
  RepositoryWithoutProject,
  RequestAnswered,
  RequestInvalid,
  RestartRequiredRefusal,
  RunInterventionRejected,
  RunNotFound,
  RunOperationRejected,
  RunRetryBlocked,
  StaleRevisionRefusal,
  StoreFailed,
  SupervisorNotReady,
  TokenUnreadable,
  TurnConflict,
  TurnNotFound,
  Unauthenticated,
  Unavailable,
  UpgradeRefused,
  WalkthroughStampMismatch,
  WorkerPreflightRejected,
} from "../errors.ts";
import { entry, runStateWords } from "./entry.ts";

const error = <Code extends ApiErrorCode, Data>(
  type: {
    readonly code: Code;
    readonly data: Parameters<typeof entry<Data>>[1];
  },
  template: string,
): MessageEntry<Data> => entry(type.code, type.data, template);

/** The catalog entries of the API errors, one per code. */
export const errorEntries = {
  "access.denied": error(
    AccessDenied,
    "{reason, select, supervisor_turn {A supervisor turn can only read, so it can't call {operation}.} token_ceiling {This token can't call {operation}.} member_required {Sign in as a member to call {operation}.} other {You need the {permission} permission{scope, select, project { on {project}} instance { on the instance} other {}} to call {operation}.}}",
  ),
  "request.invalid": error(
    RequestInvalid,
    'The {part, select, path {path} query {query} headers {headers} other {body}} of the request isn\'t valid: "{issue}"',
  ),
  "auth.unauthenticated": error(Unauthenticated, "Sign in to continue."),
  "auth.cross_site_request": error(
    CrossSiteRequest,
    "{reason, select, csrf {The session couldn't verify this request. Refresh the page and try again.} other {Cross-site requests aren't allowed.}}",
  ),
  "usine.unavailable": error(
    Unavailable,
    "{feature, select, operator_actions {GitHub isn't connected. Finish setup to use operator actions.} github_access_check {usine acts on GitHub without a GitHub App, so there is no App access to check.} github_identity {The GitHub identity is unavailable until setup connects GitHub.} pull_request_files {Pull request changes are unavailable. Check the GitHub App credentials.} file_contents {File contents are unavailable. Check the GitHub App credentials.} configuration_choices {GitHub configuration choices are unavailable. Check the GitHub credentials.} configuration_editing {Configuration editing is unavailable.} upgrades {Upgrades are unavailable until the factory is running.} other {This part of usine is unavailable.}}",
  ),
  "usine.store_failed": error(
    StoreFailed,
    "usine couldn't use its {store, select, configuration {configuration} runtime {runtime} conversation {conversation} permission {permission} other {review}} store. Try again; the server log has the cause.",
  ),
  "usine.project_not_found": error(ProjectNotFound, "Project {project} was not found."),
  "usine.repository_not_in_project": error(
    RepositoryNotInProject,
    "Repository {repository} doesn't belong to project {project}.",
  ),
  "usine.repository_without_project": error(
    RepositoryWithoutProject,
    "No project holds the repository {repository}.",
  ),
  "usine.item_not_found": error(ItemNotFound, "Item {repository}#{item} isn't on the board."),
  "usine.lane_not_found": error(LaneNotFound, "Lane {lane} was not found on the board."),
  "usine.lane_read_only": error(
    LaneReadOnly,
    "Lane {lane} is read-only. To move items, configure label-backed lanes in usine.yaml.",
  ),
  "usine.loop_not_found": error(
    LoopNotFound,
    "No loaded loop is named {loop}, or the short name is ambiguous. Use project/loop.",
  ),
  "usine.agent_not_found": error(AgentNotFound, "Agent {agent} isn't in the roster."),
  "usine.leftovers_discard_rejected": error(
    LeftoversDiscardRejected,
    "{running, plural, =0 {Could not discard the leftovers on worker {worker}: it is in usine.yaml, or an attempt on it is ending.} one {# attempt is still running on worker {worker}. Discard its leftovers after it ends.} other {# attempts are still running on worker {worker}. Discard its leftovers after they end.}}",
  ),
  "usine.worker_preflight_rejected": error(
    WorkerPreflightRejected,
    "{reason, select, not_configured {Worker {worker} isn't configured.} attempt_running {An attempt is running on worker {worker}. Run preflight after all attempts end.} preflight_running {Preflight is already running on worker {worker}.} other {Preflight is unavailable until the GitHub App is set up.}}",
  ),
  "usine.upgrade_refused": error(UpgradeRefused, 'usine refused the upgrade request: "{detail}"'),
  "run.not_found": error(RunNotFound, "Run {runId} was not found."),
  "run.operation_rejected": error(
    RunOperationRejected,
    `{operation, select, resolveFailure {This failure is no longer the current one. Refresh the run, then mark it resolved.} applyCiLabels {This failure is no longer the current CI failure. Refresh the run before you apply the CI labels.} pickOutcome {This failure no longer offers that outcome. Refresh the run before you pick an outcome.} runAgain {Run {runId} is ${runStateWords("state")}. Only a succeeded or canceled run can run again.} other {Run {runId} can't be {operation, select, approve {approved} retry {retried} cancel {canceled} other {changed}} while it is ${runStateWords("state")}.}}`,
  ),
  "run.retry_blocked": error(
    RunRetryBlocked,
    "Run {runId} can't run again while run {openRunId} of its loop is open on the same item. Cancel run {openRunId}, or try again after it closes.",
  ),
  "run.intervention_rejected": error(
    RunInterventionRejected,
    'The attempt didn\'t take the input: "{detail}"',
  ),
  "run.outcome_labels_refused": error(
    OutcomeLabelsRefused,
    'usine couldn\'t apply the labels of outcome {outcome}: "{detail}"',
  ),
  "run.ci_not_passed": error(
    CiNotPassed,
    'CI on head {head} hasn\'t passed in full, so usine applied no completion labels: "{detail}"',
  ),
  "run.attempt_not_found": error(
    AttemptNotFound,
    "Attempt {attemptId} doesn't belong to run {runId}.",
  ),
  "run.output_not_found": error(OutputNotFound, "Run {runId} has no output named {output}."),
  "run.output_pruned": error(
    OutputPruned,
    "The content of output {output} was removed after its item closed, by settings.output_retention_days.",
  ),
  "run.cancellation_unconfirmed": error(
    CancellationUnconfirmed,
    "The run is canceled, and usine couldn't confirm that attempt {attemptId} stopped.",
  ),
  "run.cycle_budget_reset_rejected": error(
    CycleBudgetResetRejected,
    "Cycle budget ask {askId} is no longer open.",
  ),
  "run.walkthrough_stamp_mismatch": error(
    WalkthroughStampMismatch,
    "{pinned, select, true {These review marks are for commit {stamp}, but the walkthrough in output {output} of run {runId} is pinned to another commit.} other {The content of output {output} of run {runId} names no commit, so review marks can't be saved on it.}}",
  ),
  "merge.head_moved": error(
    MergeHeadMoved,
    "The head moved from {expected} to {actual}. Read the new commits before you merge.",
  ),
  "merge.pull_request_not_open": error(MergePullRequestNotOpen, "The pull request is {state}."),
  "merge.draft_pull_request": error(MergeDraftPullRequest, "The pull request is a draft."),
  "merge.release_pull_request": error(
    MergeReleasePullRequest,
    "The branch {branch} matches the release branch pattern {pattern}, which usine never merges.",
  ),
  "merge.merge_conflict": error(MergeConflict, "The pull request conflicts with its base."),
  "merge.mergeability_unknown": error(
    MergeabilityUnknown,
    "GitHub is still checking whether the pull request can merge. Try again in a moment.",
  ),
  "merge.checks_missing": error(MergeChecksMissing, "No check has reported on the head yet."),
  "merge.checks_pending": error(MergeChecksPending, "Checks on the head are still running."),
  "merge.checks_failed": error(MergeChecksFailed, "A check on the head failed."),
  "merge.attempt_running": error(
    MergeAttemptRunning,
    "{state, select, Queued {An attempt is about to start on the task, in run {runId}.} other {An attempt is running on the task, in run {runId}.}}",
  ),
  "merge.merge_method_not_allowed": error(
    MergeMethodNotAllowedRefusal,
    "The repository setting names the {method} method, which the repository doesn't allow.",
  ),
  "merge.no_method": error(
    MergeNoMethod,
    "The repository allows no merge method that usine can use.",
  ),
  "merge.github_refused": error(MergeRefusedByGitHub, 'GitHub refused the merge: "{detail}"'),
  "code_host.request_failed": error(
    CodeHostRequestFailed,
    'A GitHub request ({operation}) failed: "{detail}"',
  ),
  "code_host.response_invalid": error(
    CodeHostResponseInvalid,
    'GitHub answered a request ({operation}) with a response that usine can\'t read: "{detail}"',
  ),
  "code_host.rate_limited": error(
    CodeHostRateLimited,
    "GitHub limits usine's requests for now. Try again later.",
  ),
  "code_host.installation_unusable": error(
    InstallationUnusable,
    "{reason, select, missing {The GitHub App isn't installed.} multiple {The GitHub App is installed on more than one account.} other {The GitHub App's installation is suspended.}} \"{detail}\"",
  ),
  "code_host.permission_missing": error(
    PermissionMissing,
    "The GitHub App lacks permissions that usine needs: {permissions}.",
  ),
  "code_host.token_unreadable": error(
    TokenUnreadable,
    'usine has no GitHub token that it can use: "{detail}"',
  ),
  "code_host.repository_unreachable": error(
    RepositoryUnreachable,
    '{reason, select, not_installed {The GitHub App has lost access to {repository}. Grant the App installation access to the repository, then retry.} other {usine can\'t use {repository} on GitHub: "{detail}"}}',
  ),
  "code_host.item_not_found": error(
    CodeHostItemNotFound,
    "Item #{item} was not found on GitHub. It was deleted or transferred, or usine can no longer read it.",
  ),
  "code_host.changes_not_found": error(
    ChangesNotFound,
    "{scope, select, pull_request {The pull request or its selected commits are unavailable on GitHub. Refresh the task to load the latest selection.} other {The selected commit comparison is unavailable on GitHub. A commit may be unknown or no longer retained after a force push.}}",
  ),
  "code_host.pull_request_files_changed": error(
    PullRequestFilesChanged,
    "The pull request changed while usine read its files. Refresh the task to load the latest changes.",
  ),
  "code_host.identity_unreadable": error(
    IdentityUnreadable,
    'Could not read the GitHub identity: "{detail}"',
  ),
  "code_host.blob_not_found": error(BlobNotFound, "GitHub has no file {sha} in {repository}."),
  "code_host.blob_too_large": error(
    BlobTooLarge,
    "File {sha} of {repository} is too large to show.",
  ),
  "code_host.blob_not_text": error(BlobNotText, "File {sha} of {repository} isn't text."),
  "configuration.not_found": error(ConfigurationNotFound, 'Not found: "{detail}"'),
  "configuration.stale_revision": error(
    StaleRevisionRefusal,
    "The configuration changed. Read it again before saving.",
  ),
  "configuration.invalid": error(ConfigurationInvalidRefusal, "The configuration is invalid."),
  "configuration.revert_blocked": error(
    ConfigurationRevertRefusal,
    "Later revisions changed these entities.",
  ),
  "configuration.restart_required": error(
    RestartRequiredRefusal,
    "This change to usine.yaml takes effect after usine up restarts.",
  ),
  "configuration.reload_preflight_failed": error(
    ReloadPreflightRefusal,
    "Worker preflight failed for the agents and workers that this change adds.",
  ),
  "configuration.load_failed": error(
    FactoryConfigRefusal,
    "usine couldn't load {file}: the {stage} check failed.",
  ),
  "conversation.not_found": error(
    ConversationNotFound,
    "Conversation {conversation} was not found.",
  ),
  "conversation.turn_not_found": error(
    TurnNotFound,
    "Turn {turn} was not found in this conversation.",
  ),
  "conversation.project_unknown": error(ProjectUnknown, 'The project is unknown: "{detail}"'),
  "conversation.turn_conflict": error(
    TurnConflict,
    "Turn {turn} changed while it was being canceled. Read the conversation again.",
  ),
  "conversation.supervisor_not_ready": error(
    SupervisorNotReady,
    'The supervisor isn\'t ready: "{detail}"',
  ),
  "conversation.request_not_found": error(
    PermissionRequestNotFound,
    "Permission request {request} was not found in this conversation.",
  ),
  "conversation.request_answered": error(
    RequestAnswered,
    "Permission request {request} has an answer already. Nothing changed.",
  ),
  "conversation.not_grantable": error(
    NotGrantable,
    "This operation is outside a project, so a standing grant can't cover it. Allow it once or deny it.",
  ),
  "conversation.grant_not_found": error(GrantNotFound, "Standing grant {grant} was not found."),
} satisfies { readonly [Code in ApiErrorCode]: MessageEntry<ApiErrorData<Code>> };
