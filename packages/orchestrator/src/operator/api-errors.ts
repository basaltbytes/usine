import {
  AccessDenied,
  AgentNotFound,
  AttemptNotFound,
  CancellationUnconfirmed,
  CiNotPassed,
  WorkflowRerunRefused,
  EffectNotRetryable,
  EffectDeliveryFailed,
  CodeHostItemNotFound,
  CodeHostRateLimited,
  CodeHostRequestFailed,
  CodeHostResponseInvalid,
  CycleBudgetResetRejected,
  InstallationUnusable,
  ItemNotFound,
  LaneNotFound,
  LaneReadOnly,
  LeftoversDiscardRejected,
  LoopNotFound,
  MergeRefusedByGitHub,
  PluginNotFound,
  OutcomeLabelsRefused,
  OutputNotFound,
  OutputPruned,
  PermissionMissing,
  RepositoryWithoutProject,
  RepositoryNotInProject,
  RunInterventionRejected,
  RunNotFound,
  RunOperationRejected,
  RunAgentWorkersDisjoint,
  RunRetryAgentLimited,
  RunRetryBlocked,
  StoreFailed,
  TokenUnreadable,
  Unavailable,
  WalkthroughStampMismatch,
  WorkerPreflightRejected,
} from "@usine/api/errors";
import { apiError, mergeRefusalError } from "@usine/api/messages";
import type { OperatorError } from "./operator.ts";
import { DateTime, Option } from "effect";

/** Returns `text` with each hyphen as an underscore, as the select keys of the catalog have it. */
const snakeCase = <A extends string>(text: A) => text.replaceAll("-", "_");

/** The API error of each failure of the Operator, by the failure's tag. */
interface ApiErrorByTag {
  readonly AccessDenied: AccessDenied;
  readonly RunNotFoundError: RunNotFound;
  readonly RunOperationRejectedError: RunOperationRejected;
  readonly CycleBudgetResetRejectedError: CycleBudgetResetRejected;
  readonly TranscriptAttemptNotFoundError: AttemptNotFound;
  readonly StepOutputNotFoundError: OutputNotFound;
  readonly StepOutputPrunedError: OutputPruned;
  readonly LeftoversDiscardRejectedError: LeftoversDiscardRejected;
  readonly MergeRefusedError: ReturnType<typeof mergeRefusalError>;
  readonly GitHubMergeRefusedError: MergeRefusedByGitHub;
  readonly EffectRefusedError: EffectDeliveryFailed;
  readonly EffectNotRetryable: EffectNotRetryable;
  readonly WorkflowRerunRefusedError: WorkflowRerunRefused;
  readonly CiNotPassedError: CiNotPassed;
  readonly OutcomeLabelsRefusedError: OutcomeLabelsRefused;
  readonly WorkerPreflightRejectedError: WorkerPreflightRejected;
  readonly BackendUnavailableError: Unavailable;
  readonly RunRetryBlockedError: RunRetryBlocked;
  readonly RunInterventionRejectedError: RunInterventionRejected;
  readonly RetryAgentLimitedError: RunRetryAgentLimited;
  readonly AgentWorkersDisjointError: RunAgentWorkersDisjoint;
  readonly RosterAgentNotFoundError: AgentNotFound;
  readonly LoopNotFoundError: LoopNotFound;
  readonly PluginNotFoundError: PluginNotFound;
  readonly RepositoryNotInProjectError: RepositoryNotInProject;
  readonly BoardProjectNotFoundError: RepositoryWithoutProject;
  readonly BoardItemNotFoundError: ItemNotFound;
  readonly BoardLaneNotFoundError: LaneNotFound;
  readonly BoardLaneReadOnlyError: LaneReadOnly;
  readonly GitHubItemNotFoundError: CodeHostItemNotFound;
  readonly InstallationDiscoveryError: InstallationUnusable;
  readonly AppPermissionError: PermissionMissing;
  readonly GitHubTokenUnavailableError: TokenUnreadable;
  readonly GitHubApiError: CodeHostRequestFailed;
  readonly InvalidGitHubResponseError: CodeHostResponseInvalid;
  readonly GitHubRateLimitError: CodeHostRateLimited;
  readonly ConfigurationStoreError: StoreFailed;
  readonly EnginePersistenceError: StoreFailed;
  readonly AttemptCancellationError: CancellationUnconfirmed;
  readonly WalkthroughStampMismatchError: WalkthroughStampMismatch;
  readonly WalkthroughReviewStoreError: StoreFailed;
}

/** The API errors that the operator API answers for the failures `E` of the Operator. */
export type ApiErrorOf<E extends OperatorError> = ApiErrorByTag[E["_tag"]];

/**
 * Returns the API error that the operator API answers for `error`, with the data that its catalog
 * entry names. `operation` is the operation ID that `access.denied` names.
 */
export const toApiError = <E extends OperatorError>(error: E, operation: string): ApiErrorOf<E> =>
  // SAFETY: each case of `apiErrorOf` returns the API error of its tag, which `ApiErrorByTag` lists.
  apiErrorOf(error, operation) as ApiErrorOf<E>;

const apiErrorOf = (error: OperatorError, operation: string) => {
  switch (error._tag) {
    case "AccessDenied":
      return apiError(AccessDenied, {
        reason: "permission",
        permission: error.permission,
        operation,
        scope: "any",
        project: "",
      });
    case "RunNotFoundError":
      return apiError(RunNotFound, { runId: error.runId });
    case "RunOperationRejectedError":
      return apiError(RunOperationRejected, {
        runId: error.runId,
        operation: error.operation,
        state: error.state,
      });
    case "CycleBudgetResetRejectedError":
      return apiError(CycleBudgetResetRejected, { askId: error.askId });
    case "TranscriptAttemptNotFoundError":
      return apiError(AttemptNotFound, { runId: error.runId, attemptId: error.attemptId });
    case "StepOutputNotFoundError":
      return apiError(OutputNotFound, { runId: error.runId, output: error.output });
    case "StepOutputPrunedError":
      return apiError(OutputPruned, {
        output: error.output,
        prunedAt: DateTime.formatIso(error.prunedAt),
      });
    case "LeftoversDiscardRejectedError":
      return apiError(LeftoversDiscardRejected, { worker: error.worker, running: error.running });
    case "MergeRefusedError":
      return mergeRefusalError(error.refusal);
    case "GitHubMergeRefusedError":
      return apiError(MergeRefusedByGitHub, { status: error.status, detail: error.message });
    case "EffectRefusedError":
      return apiError(EffectDeliveryFailed, { detail: error.message });
    case "EffectNotRetryable":
      return apiError(EffectNotRetryable, {
        applicationId: error.applicationId,
        state: error.state,
      });
    case "WorkflowRerunRefusedError":
      return apiError(WorkflowRerunRefused, {
        workflowRunId: error.workflowRunId,
        head: error.head,
        reason: error.reason,
      });
    case "CiNotPassedError":
      return apiError(CiNotPassed, { runId: error.runId, head: error.head, detail: error.message });
    case "OutcomeLabelsRefusedError":
      return apiError(OutcomeLabelsRefused, {
        runId: error.runId,
        outcome: error.outcome,
        detail: error.message,
      });
    case "WorkerPreflightRejectedError":
      return apiError(WorkerPreflightRejected, {
        worker: error.worker,
        // SAFETY: the catalog's reasons are the Operator's reasons with underscores for hyphens.
        reason: snakeCase(error.reason) as WorkerPreflightRejected["data"]["reason"],
      });
    case "BackendUnavailableError":
      return apiError(Unavailable, { feature: error.feature });
    case "RunRetryBlockedError":
      return apiError(RunRetryBlocked, {
        runId: error.runId,
        openRunId: error.openRunId,
        openLoop: error.openLoop,
      });
    case "RunInterventionRejectedError":
      return apiError(RunInterventionRejected, {
        runId: error.runId,
        attemptId: error.attemptId,
        detail: error.message,
      });
    case "RetryAgentLimitedError":
      return apiError(RunRetryAgentLimited, error.data);
    case "AgentWorkersDisjointError":
      return apiError(RunAgentWorkersDisjoint, error.data);
    case "RosterAgentNotFoundError":
      return apiError(AgentNotFound, { agent: error.agent });
    case "LoopNotFoundError":
      return apiError(LoopNotFound, { loop: error.loop });
    case "PluginNotFoundError":
      return apiError(PluginNotFound, { plugin: error.plugin });
    case "RepositoryNotInProjectError":
      return apiError(RepositoryNotInProject, {
        project: error.project,
        repository: error.repository,
      });
    case "BoardProjectNotFoundError":
      return apiError(RepositoryWithoutProject, { repository: error.repository });
    case "BoardItemNotFoundError":
      return apiError(ItemNotFound, { repository: error.repository, item: error.item });
    case "BoardLaneNotFoundError":
      return apiError(LaneNotFound, error.data);
    case "BoardLaneReadOnlyError":
      return apiError(LaneReadOnly, error.data);
    case "GitHubItemNotFoundError":
      return apiError(CodeHostItemNotFound, { item: error.item });
    case "InstallationDiscoveryError":
      return apiError(InstallationUnusable, { reason: error.reason, detail: error.message });
    case "AppPermissionError":
      return apiError(PermissionMissing, { permissions: error.missing.join(", ") });
    case "GitHubTokenUnavailableError":
      return apiError(TokenUnreadable, {
        source: error.source,
        reason: error.reason,
        detail: error.message,
      });
    case "GitHubApiError":
      return apiError(CodeHostRequestFailed, {
        operation: error.operation,
        status: Option.getOrNull(error.status),
        detail: error.message,
      });
    // usine's own text: GitHub's answer, or the decoder's text of it, stays out of the answer.
    case "InvalidGitHubResponseError":
      return apiError(CodeHostResponseInvalid, {
        operation: error.operation,
        detail: error.message,
      });
    case "GitHubRateLimitError":
      return apiError(CodeHostRateLimited, {
        operation: error.operation,
        retryAt: DateTime.formatIso(error.retryAt),
      });
    case "ConfigurationStoreError":
      return apiError(StoreFailed, { store: "configuration", operation: error.operation });
    case "EnginePersistenceError":
      return apiError(StoreFailed, { store: "runtime", operation: error.operation });
    case "AttemptCancellationError":
      return apiError(CancellationUnconfirmed, { attemptId: error.attemptId });
    case "WalkthroughStampMismatchError":
      return apiError(WalkthroughStampMismatch, {
        runId: error.runId,
        output: error.output,
        stamp: error.stamp,
        pinned: Option.isSome(error.commit),
        commit: Option.getOrNull(error.commit),
      });
    case "WalkthroughReviewStoreError":
      return apiError(StoreFailed, { store: "review", operation: error.operation });
  }
};
