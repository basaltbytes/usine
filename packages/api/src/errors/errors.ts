import { Predicate } from "effect";
import { authErrors } from "./auth.ts";
import {
  OperationInProgress,
  OperationNotListed,
  OperationParametersInvalid,
  OperationUnknown,
  PluginNotRunning,
  PluginOperationFailed,
} from "./operations.ts";
import { operatorErrors } from "./operator.ts";
import { providerErrors } from "./providers.ts";
import { setupErrors } from "./setup.ts";
import { sharedErrors } from "./shared.ts";

export { ApiError, type ApiErrorClass } from "./api-error.ts";
export {
  AccessDenied,
  CrossSiteRequest,
  RequestInvalid,
  sharedErrors,
  Unauthenticated,
  VersionMismatch,
} from "./shared.ts";
export {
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
  ComputerNotConnected,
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
  PluginNotFound,
  MergeabilityUnknown,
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
  mergeRefusals,
  MergeRefusedByGitHub,
  MergeReleasePullRequest,
  NotGrantable,
  operatorErrors,
  OutcomeLabelsRefused,
  OutputNotFound,
  OutputPruned,
  PermissionMissing,
  PermissionRequestNotFound,
  ProjectNotFound,
  ProjectUnknown,
  PullRequestFilesChanged,
  ReloadPreflightFailure,
  ReloadPreflightRefusal,
  type ReloadRefusal,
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
} from "./operator.ts";
export {
  operationErrors,
  OperationInProgress,
  OperationNotListed,
  OperationParametersInvalid,
  OperationRefused,
  OperationUnknown,
  PluginNotRunning,
  PluginOperationFailed,
} from "./operations.ts";
export {
  authErrors,
  ConfigurationMissing,
  ExpiryBeyondCaller,
  ExpiryInPast,
  GitHubAuthorizationFailed,
  GitHubAuthorizationRefused,
  GitHubSignInOff,
  GitHubSignInUnavailable,
  LastAdmin,
  LoginTaken,
  MemberExists,
  NoPersonalIdentity,
  NotAMember,
  OperationsExceeded,
  PersonalIdentityMembers,
  PersonalIdentityOnly,
  PluginOperationsExceeded,
  PollTooSoon,
  PostingCredentialRevoked,
  ScopesExceeded,
  SessionScopesFixed,
  SetupCompleted,
  SignInExpired,
  SignInLinkInvalid,
  SignInRateLimited,
  AppRequestUnknown,
  AppReturnRefused,
  AppCodeRefused,
  AppRequestLimit,
  DeviceRequestLimit,
  SignInUnverified,
  TokenNotFound,
  UnknownOperations,
  UnknownPluginOperations,
} from "./auth.ts";
export {
  AccessCheckFailed,
  AppCheckFailed,
  AppCreationExpired,
  AppCreationFailed,
  AppCreationUnverified,
  AppCredentialsInvalid,
  AppCredentialsUnusable,
  AppCredentialsUnwritable,
  AppExists,
  AppInEnvironment,
  AppSetAsideFailed,
  PersonalIdentityCaller,
  PersonalIdentityRefused,
  PersonalIdentityUnavailable,
  PrivateKeyUnusable,
  ProgressUnwritable,
  RuntimeRunning,
  setupErrors,
  SetupFilesUnreadable,
  SetupUnavailable,
} from "./setup.ts";
export { providerErrors, ProviderRequestFailed, ProviderUnavailable } from "./providers.ts";

/**
 * Every API error class whose code is its own, which is every class but `OperationRefused`. Each
 * code has an entry in the core's catalog.
 */
export const apiErrors = [
  ...sharedErrors,
  ...operatorErrors,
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
