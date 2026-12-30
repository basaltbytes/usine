import {
  AgentNotFound,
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
  ComputerNotFound,
  ConversationNotFound,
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
  mergeRefusals,
  PluginNotFound,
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
  Unavailable,
  UpgradeRefused,
  WalkthroughStampMismatch,
  WorkerPreflightRejected,
} from "../errors/errors.ts";

// The errors that each operator endpoint declares beside the shared ones of `OperatorHttpPolicy`,
// grouped by the domain failures that its handler maps.

/** A failed request to GitHub as the instance's identity. */
const gitHubErrors = [
  InstallationUnusable,
  PermissionMissing,
  CodeHostRequestFailed,
  CodeHostRateLimited,
  CodeHostResponseInvalid,
  TokenUnreadable,
] as const;

/** A failure to read or change a stored run. */
const runStoreErrors = [RunNotFound, RunOperationRejected, RunRetryBlocked, StoreFailed] as const;

/** A failure to read the stored views of the instance. */
export const observationErrors = [...runStoreErrors, AttemptNotFound] as const;

/** A failure to read a task. */
export const taskErrors = [...runStoreErrors, RepositoryWithoutProject, ItemNotFound] as const;

/** A task read of a repository that a request path names. */
export const projectTaskErrors = [...taskErrors, RepositoryNotInProject] as const;

export const createIssueErrors = [
  ...gitHubErrors,
  RepositoryNotInProject,
  LaneNotFound,
  LaneReadOnly,
  StoreFailed,
  Unavailable,
] as const;

/** A refused or failed board move. */
export const boardMoveErrors = [
  ...runStoreErrors,
  ...gitHubErrors,
  RepositoryWithoutProject,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  Unavailable,
] as const;

/** A refused or failed merge check. */
export const mergeCheckErrors = [...taskErrors, ...gitHubErrors, Unavailable] as const;

/** A refused or failed merge. */
export const mergeErrors = [...mergeCheckErrors, ...mergeRefusals] as const;

/** A refused pause or unpause of a loop. */
export const loopErrors = [LoopNotFound, StoreFailed, Unavailable] as const;

/** A refused or failed action of the operator on runs, needs, and workers. */
export const actionErrors = [
  ...mergeErrors,
  RepositoryNotInProject,
  OutcomeLabelsRefused,
  CancellationUnconfirmed,
  RunRetryAgentLimited,
  RunAgentWorkersDisjoint,
  RunInterventionRejected,
  CiNotPassed,
  WorkflowRerunRefused,
  EffectNotRetryable,
  EffectDeliveryFailed,
  WorkerPreflightRejected,
  LoopNotFound,
  PluginNotFound,
  AgentNotFound,
  LeftoversDiscardRejected,
  AttemptNotFound,
  OutputNotFound,
  OutputPruned,
  LaneNotFound,
  LaneReadOnly,
  CycleBudgetResetRejected,
  CodeHostItemNotFound,
  WalkthroughStampMismatch,
] as const;

/** A failure to read the GitHub changes of a run's attempts. */
export const gitHubChangesErrors = [
  ...runStoreErrors,
  ...gitHubErrors,
  CodeHostItemNotFound,
  Unavailable,
] as const;

/** A failure to read a run's stored output. */
export const outputErrors = [...runStoreErrors, OutputNotFound, OutputPruned] as const;

/** A failure to read a member's review marks on a walkthrough. */
export const reviewErrors = [...runStoreErrors, OutputNotFound] as const;

/** A refused or failed save of a member's review marks. */
export const reviewSaveErrors = [...reviewErrors, OutputPruned, WalkthroughStampMismatch] as const;

/** A failure to read a pull request's changed files. */
export const pullRequestFilesErrors = [
  ...gitHubErrors,
  RepositoryNotInProject,
  StoreFailed,
  Unavailable,
  PullRequestFilesChanged,
  RepositoryUnreachable,
  ChangesNotFound,
] as const;

/** A failure to read a commit's checks. */
export const commitChecksErrors = [
  ...gitHubErrors,
  RepositoryNotInProject,
  StoreFailed,
  Unavailable,
] as const;

/** A failure to read a file of a repository. */
export const blobErrors = [
  ...gitHubErrors,
  RepositoryNotInProject,
  StoreFailed,
  Unavailable,
  BlobNotFound,
  BlobTooLarge,
  BlobNotText,
] as const;

/** A failure to read a project. */
export const projectErrors = [...observationErrors, ProjectNotFound] as const;

/** A failure to read a lane's page of cards. */
export const laneErrors = [...projectErrors, LaneNotFound] as const;

/** A failure to read or change the instance's configuration, or a refused reload. */
export const configurationErrors = [
  Unavailable,
  StoreFailed,
  ConfigurationNotFound,
  StaleRevisionRefusal,
  ConfigurationInvalidRefusal,
  ConfigurationRevertRefusal,
  RestartRequiredRefusal,
  ReloadPreflightRefusal,
  FactoryConfigRefusal,
] as const;

/** A failure to read the GitHub choices that the configuration editor offers. */
export const configurationChoiceErrors = [Unavailable, StoreFailed] as const;

/** A refused or failed request about the instance's upgrades. */
export const upgradeErrors = [Unavailable, UpgradeRefused] as const;

/** A failure to read how the instance acts on GitHub. */
export const gitHubIdentityErrors = [Unavailable, IdentityUnreadable] as const;

/** A failed check of the GitHub App's access. */
export const accessCheckErrors = [
  CodeHostRequestFailed,
  CodeHostRateLimited,
  CodeHostResponseInvalid,
  Unavailable,
] as const;

/** A refused or failed request about a conversation with the supervisor. */
export const conversationErrors = [
  SupervisorNotReady,
  InvalidAttachment,
  ConversationNotFound,
  TurnNotFound,
  TurnNotWaiting,
  ComputerNotFound,
  ProjectUnknown,
  TurnConflict,
  StoreFailed,
  PermissionRequestNotFound,
  RequestAnswered,
  NotGrantable,
  GrantNotFound,
] as const;
