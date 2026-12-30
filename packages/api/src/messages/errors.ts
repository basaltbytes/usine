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
  WorkflowRerunRefused,
  EffectNotRetryable,
  EffectDeliveryFailed,
  CodeHostItemNotFound,
  CodeHostRateLimited,
  CodeHostRequestFailed,
  CodeHostResponseInvalid,
  ConfigurationInvalidRefusal,
  ConfigurationNotFound,
  ConfigurationRevertRefusal,
  InvalidAttachment,
  ComputerNotConnected,
  ComputerNotFound,
  ConversationNotFound,
  CrossSiteRequest,
  CycleBudgetResetRejected,
  FactoryConfigRefusal,
  GrantNotFound,
  OperationInProgress,
  OperationParametersInvalid,
  OperationUnknown,
  PluginNotRunning,
  PluginOperationFailed,
  OperationNotListed,
  UnknownPluginOperations,
  PluginOperationsExceeded,
  IdentityUnreadable,
  InstallationUnusable,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  LeftoversDiscardRejected,
  LoopNotFound,
  PluginNotFound,
  MergeAttemptRunning,
  MergeChecksFailed,
  MergeChecksMissing,
  MergeChecksPending,
  MergeConflict,
  MergeDraftPullRequest,
  MergeHeadMoved,
  MergeMethodChanged,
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
  RunAgentWorkersDisjoint,
  RunInterventionRejected,
  RunNotFound,
  RunOperationRejected,
  RunRetryAgentLimited,
  RunRetryBlocked,
  StaleRevisionRefusal,
  StoreFailed,
  SupervisorNotReady,
  TokenUnreadable,
  TurnConflict,
  TurnNotFound,
  TurnNotWaiting,
  Unauthenticated,
  VersionMismatch,
  Unavailable,
  UpgradeRefused,
  WalkthroughStampMismatch,
  WorkerPreflightRejected,
  UnknownOperations,
  AppRequestUnknown,
  AppReturnRefused,
  AppCodeRefused,
  AppRequestLimit,
  DeviceRequestLimit,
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
  ProviderUnavailable,
  ProviderRequestFailed,
} from "../errors/errors.ts";
import { entry, runStateWords } from "./entry.ts";

const error = <Code extends ApiErrorCode, Data>(
  type: {
    readonly code: Code;
    readonly data: Parameters<typeof entry<Data>>[1];
  },
  template: string,
): MessageEntry<Data> => entry(type.code, type.data, template);

const laneAdvice =
  "{writableCount, plural, =0 {This board has no writable lanes. Configure a lane with a label source.} =1 {Use the writable lane ID {writableLanes}.} other {The writable lane IDs are {writableLanes}.}}";

/** The catalog entries of the API errors, one per code. */
export const errorEntries = {
  "access.denied": error(
    AccessDenied,
    "{reason, select, supervisor_turn {A supervisor turn can only read, so it can't call {operation}.} operator_api_only {A supervisor turn can call only the operator API, so it can't call {operation}.} token_ceiling {This token can't call {operation}.} member_required {Sign in as a member to call {operation}.} local {Only the local admin token can call {operation}. Run usine sign-in-link on the instance machine.} setup_incomplete {Complete setup before you call {operation}.} browser_session_required {Sign in with a browser session to call {operation}.} full_access_required {This token has less access than you, so it can't use your computers. Use a browser session or a token with all of your access.} personal_identity {This instance acts on GitHub as the account of its personal identity, and only that account can sign in. You can read your session and sign out.} other {You need the {permission} permission{scope, select, project { on {project}} instance { on the instance} other {}} to call {operation}.}}",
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
  "api.version_mismatch": error(
    VersionMismatch,
    "This instance (usine {server}) doesn't support the requested API version ({client}).",
  ),
  "usine.unavailable": error(
    Unavailable,
    "{feature, select, operator_actions {GitHub isn't connected. Finish setup to use operator actions.} github_access_check {usine acts on GitHub without a GitHub App, so there is no App access to check.} github_identity {The GitHub identity is unavailable until setup connects GitHub.} pull_request_files {Pull request changes are unavailable. Check the GitHub App credentials.} file_contents {File contents are unavailable. Check the GitHub App credentials.} commit_checks {Commit checks are unavailable. Check the GitHub App credentials.} configuration_choices {GitHub configuration choices are unavailable. Check the GitHub credentials.} configuration_editing {Configuration editing is unavailable.} upgrades {Upgrades are unavailable until the factory is running.} plugins {No plugin runs until the server's runtime starts.} other {This part of usine is unavailable.}}",
  ),
  "usine.store_failed": error(
    StoreFailed,
    "usine couldn't use its {store, select, configuration {configuration} runtime {runtime} conversation {conversation} permission {permission} member {member} computer {computer} other {review}} store. Try again; the server log has the cause.",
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
  "usine.lane_not_found": error(
    LaneNotFound,
    `{reason, select, ambiguous {More than one lane is named {lane}.} other {Lane {lane} was not found on the board.}} ${laneAdvice}`,
  ),
  "usine.lane_read_only": error(LaneReadOnly, `Lane {lane} is read-only. ${laneAdvice}`),
  "usine.loop_not_found": error(
    LoopNotFound,
    "No loaded loop is named {loop}, or the short name is ambiguous. Use project/loop.",
  ),
  "plugin.not_found": error(PluginNotFound, "No plugin of this instance is named {plugin}."),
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
    "Run {runId} can't run again while run {openRunId} of loop {openLoop} is open on the same item. Cancel run {openRunId}, or try again after it closes.",
  ),
  "run.retry_agent_limited": error(
    RunRetryAgentLimited,
    "This run opened with agent {openedWith}, and its retry can't use agent {agent}, because one of them is limited to some workers. Retry with agent {openedWith}, or make {agent} the loop's agent for new runs.",
  ),
  "run.agent_workers_disjoint": error(
    RunAgentWorkersDisjoint,
    "Agent {agent} can't run loop {loop}, because they have no worker in common. The agent is limited to {agentWorkers}, and the loop to {loopWorkers}. Choose an agent that can use a worker of the loop, or change the workers of the agent or the loop.",
  ),
  "run.intervention_rejected": error(
    RunInterventionRejected,
    'The attempt didn\'t take the input: "{detail}"',
  ),
  "run.outcome_labels_refused": error(
    OutcomeLabelsRefused,
    'usine couldn\'t apply the labels of outcome {outcome}: "{detail}"',
  ),
  "effect.delivery_failed": error(EffectDeliveryFailed, "The effect failed again. {detail}"),
  "effect.not_retryable": error(
    EffectNotRetryable,
    "Effect application {applicationId} cannot be retried in state {state}.",
  ),
  "workflow.rerun_refused": error(
    WorkflowRerunRefused,
    "{reason, select, mismatch {Workflow run {workflowRunId} doesn't match the requested run and repository.} out_of_scope {Only workflow runs for a pull request or the default branch can rerun.} unfinished {Wait until GitHub finishes workflow run {workflowRunId} before rerunning it.} other {Workflow run {workflowRunId} has reached its limit of two reruns on {head}.}}",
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
  "merge.method_changed": error(
    MergeMethodChanged,
    "The merge method changed from {expected} to {actual}. Check the merge again before you confirm it.",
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
    "This change wasn't saved: it changes usine.yaml fields that take effect only when usine up starts. The running configuration is unchanged. Make the change with usine config edit, then run usine restart.",
  ),
  "configuration.reload_preflight_failed": error(
    ReloadPreflightRefusal,
    "Worker preflight failed for the agents and workers that this change adds.",
  ),
  "configuration.load_failed": error(
    FactoryConfigRefusal,
    'usine couldn\'t load {file}. The {stage} check failed: "{detail}"',
  ),
  "conversation.invalid_attachment": error(
    InvalidAttachment,
    "Cannot use the attachment. {detail}",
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
  "conversation.turn_not_waiting": error(
    TurnNotWaiting,
    "Turn {turn} doesn't wait for a computer, so it can't move to the instance.",
  ),
  "conversation.computer_not_found": error(
    ComputerNotFound,
    "This computer isn't on the instance anymore. Choose another place to run the conversation.",
  ),
  "conversation.computer_not_connected": error(
    ComputerNotConnected,
    "The computer isn't connected. Open usine on it, then try again.",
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
  "operation.unknown": error(
    OperationUnknown,
    "Neither usine nor a loaded plugin declares the operation {operation}.",
  ),
  "operation.parameters_invalid": error(
    OperationParametersInvalid,
    "The parameters of {operation} aren't valid: {issues}",
  ),
  "operation.in_progress": error(
    OperationInProgress,
    "{operation} is already running with these parameters. Wait for its answer.",
  ),
  "plugin.not_running": error(
    PluginNotRunning,
    "The {plugin} plugin isn't running, so {operation} can't run. Try again once it runs.",
  ),
  "plugin.operation_failed": error(
    PluginOperationFailed,
    "The operation {operation} failed. usine shows the failure on its plugin.",
  ),
  "operation.not_listed": error(
    OperationNotListed,
    "This token doesn't list the operation {operation}, so an agent can't call it. A member adds it to the token's plugin operations on the tokens page.",
  ),
  "auth.unknown_plugin_operations": error(
    UnknownPluginOperations,
    "{count, plural, one {No loaded plugin declares the operation {operations}.} other {No loaded plugin declares these operations: {operations}.}}",
  ),
  "auth.plugin_operations_exceeded": error(
    PluginOperationsExceeded,
    "{count, plural, one {You don't hold the permission that the operation {operations} needs.} other {You don't hold the permissions that these operations need: {operations}.}}",
  ),
  "auth.unknown_operations": error(
    UnknownOperations,
    "{count, plural, one {The operation {operations} doesn't exist.} other {These operations don't exist: {operations}.}}",
  ),
  "auth.app_request_unknown": error(
    AppRequestUnknown,
    "This request expired. Start again from the app.",
  ),
  "auth.app_return_refused": error(
    AppReturnRefused,
    "Use the desktop app return address or an HTTP loopback address with a port.",
  ),
  "auth.app_code_refused": error(
    AppCodeRefused,
    "The authorization code or verifier is invalid. Start again from the app.",
  ),
  "auth.device_request_limit": error(
    DeviceRequestLimit,
    "Too many pending device sign-ins. Try again later.",
  ),
  "auth.app_request_limit": error(AppRequestLimit, "Too many sign-in requests. Try again later."),
  "auth.sign_in_unverified": error(
    SignInUnverified,
    "GitHub sign-in could not be verified. Start sign-in again.",
  ),
  "auth.sign_in_expired": error(
    SignInExpired,
    "{flow, select, device {Device sign-in expired. Start sign-in again.} other {The GitHub sign-in expired. Start sign-in again.}}",
  ),
  "auth.link_invalid": error(
    SignInLinkInvalid,
    "{reason, select, member_removed {This sign-in link is no longer valid.} other {This sign-in link expired or was already used. Run usine sign-in-link for a new link.}}",
  ),
  "auth.setup_completed": error(SetupCompleted, "Setup has already completed."),
  "auth.rate_limited": error(
    SignInRateLimited,
    "Too many sign-in requests. Try again in a minute.",
  ),
  "auth.poll_too_soon": error(PollTooSoon, "Wait before checking the sign-in again."),
  "auth.github_sign_in_off": error(
    GitHubSignInOff,
    "GitHub sign-in is off because this instance acts on GitHub as {login}. Run usine sign-in-link in the instance folder.",
  ),
  "auth.github_sign_in_unavailable": error(
    GitHubSignInUnavailable,
    "{reason, select, invalid_configuration {GitHub user authorization configuration is invalid.} unreadable_credentials {Could not read GitHub sign-in credentials. Open setup to repair the credential file.} other {GitHub sign-in is not configured. Use usine sign-in-link on the instance machine.}}",
  ),
  "auth.github_failed": error(
    GitHubAuthorizationFailed,
    "GitHub authorization failed. Try signing in again.",
  ),
  "auth.github_refused": error(
    GitHubAuthorizationRefused,
    "{flow, select, device {GitHub device authorization expired or was refused. Start sign-in again.} other {GitHub authorization was refused. Try signing in again.}}",
  ),
  "auth.not_a_member": error(
    NotAMember,
    "This GitHub login is not a member. Ask an instance admin to add you.",
  ),
  "auth.personal_identity_only": error(
    PersonalIdentityOnly,
    "This instance acts on GitHub as {login}, so only {login} can sign in.",
  ),
  "auth.posting_credential_revoked": error(
    PostingCredentialRevoked,
    "{credential, select, member {The member who posted this message was removed.} other {The token that posted this message was revoked or expired.}}",
  ),
  "auth.member_exists": error(MemberExists, "{login} is already a member."),
  "auth.login_taken": error(LoginTaken, "The GitHub login {login} belongs to another member."),
  "auth.last_admin": error(
    LastAdmin,
    "Grant another member instance admin access before removing the last admin.",
  ),
  "auth.personal_identity_members": error(
    PersonalIdentityMembers,
    "{action, select, add {Members can't be added while this instance acts on GitHub as {login}. Create a GitHub App to add members.} other {This instance acts on GitHub as {login}, so {login} stays a member.}}",
  ),
  "auth.configuration_missing": error(
    ConfigurationMissing,
    "Initialize configuration before enrolling members.",
  ),
  "auth.scopes_exceeded": error(ScopesExceeded, "Token scopes exceed your permissions."),
  "auth.operations_exceeded": error(
    OperationsExceeded,
    "Token operations exceed your token's operations.",
  ),
  "auth.expiry_in_past": error(ExpiryInPast, "Set a token expiry in the future."),
  "auth.expiry_beyond_caller": error(
    ExpiryBeyondCaller,
    "{action, select, set_scopes {Change scopes only on tokens that expire no later than your token.} other {Set a token expiry no later than your token's expiry.}}",
  ),
  "auth.session_scopes_fixed": error(
    SessionScopesFixed,
    "Browser sessions follow role bindings. Only device tokens have editable scopes.",
  ),
  "auth.token_not_found": error(TokenNotFound, "Token {token} was not found."),
  "auth.no_personal_identity": error(
    NoPersonalIdentity,
    "Every member can sign in, so no account gets a session from setup.",
  ),
  "setup.unavailable": error(SetupUnavailable, "Setup is unavailable. Restart usine."),
  "setup.app_creation_unverified": error(
    AppCreationUnverified,
    "App creation could not be verified. Open setup and try again.",
  ),
  "setup.app_creation_expired": error(
    AppCreationExpired,
    "App creation expired or was already completed. Open setup to continue.",
  ),
  "setup.app_creation_failed": error(
    AppCreationFailed,
    "GitHub could not complete App creation. Return to setup to recover the App or create another.",
  ),
  "setup.app_exists": error(
    AppExists,
    "This instance already has App credentials. Continue setup with the saved App.",
  ),
  "setup.private_key_unusable": error(
    PrivateKeyUnusable,
    "The private key cannot sign for this App. Generate a new RSA key in the App settings.",
  ),
  "setup.app_credentials_invalid": error(
    AppCredentialsInvalid,
    "Expected credential JSON with app_id and private_key, plus optional client_id, client_secret, and webhook_secret.",
  ),
  "setup.app_credentials_unusable": error(
    AppCredentialsUnusable,
    'usine can\'t load the GitHub App credentials: "{detail}"',
  ),
  "setup.app_credentials_unwritable": error(
    AppCredentialsUnwritable,
    'usine couldn\'t save the GitHub App credentials: "{detail}"',
  ),
  "setup.files_unreadable": error(
    SetupFilesUnreadable,
    "{part, select, app_id {Could not read the App ID setting.} other {Could not inspect the setup files. Check the instance folder permissions.}}",
  ),
  "setup.progress_unwritable": error(
    ProgressUnwritable,
    "Could not record setup progress. Check the instance folder permissions.",
  ),
  "setup.app_check_failed": error(
    AppCheckFailed,
    "Could not check the GitHub App. Check its key and permissions, then try again.",
  ),
  "setup.runtime_running": error(
    RuntimeRunning,
    "{action, select, replace_app {usine is running with this App. Stop usine, run usine replace-github-app in the instance folder, then run usine up.} other {usine is running, so setup can't change how it acts on GitHub. Set github.identity with usine config edit settings instance, then run usine restart.}}",
  ),
  "setup.app_in_environment": error(
    AppInEnvironment,
    "{count, plural, one {{variables} sets this instance's App. Unset it to create another App.} other {{variables} set this instance's App. Unset them to create another App.}}",
  ),
  "setup.app_set_aside_failed": error(
    AppSetAsideFailed,
    'usine couldn\'t set the GitHub App credentials aside: "{detail}"',
  ),
  "setup.personal_identity_caller": error(
    PersonalIdentityCaller,
    "Only {login} can choose to act on GitHub as {login}. In the instance folder, set github.identity with usine config edit settings instance, then run usine restart.",
  ),
  "setup.personal_identity_refused": error(
    PersonalIdentityRefused,
    "{reason, select, remote_worker {github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker {worker} is {kind}.} other {github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.}}",
  ),
  "setup.personal_identity_unavailable": error(
    PersonalIdentityUnavailable,
    'usine can\'t act on GitHub with your own token: "{detail}"',
  ),
  "setup.access_check_failed": error(
    AccessCheckFailed,
    'Could not check the access to the registry repositories: "{detail}"',
  ),
  "provider.unavailable": error(
    ProviderUnavailable,
    "Provider connections are unavailable. Restart usine.",
  ),
  "provider.request_failed": error(
    ProviderRequestFailed,
    'The provider connection failed: "{detail}"',
  ),
} satisfies { readonly [Code in ApiErrorCode]: MessageEntry<ApiErrorData<Code>> };
