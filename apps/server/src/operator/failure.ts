import {
  AccessDenied,
  AgentNotFound,
  AttemptNotFound,
  CancellationUnconfirmed,
  CiNotPassed,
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
  OutcomeLabelsRefused,
  OutputNotFound,
  OutputPruned,
  PermissionMissing,
  RepositoryWithoutProject,
  RequestInvalid,
  RunInterventionRejected,
  RunNotFound,
  RunOperationRejected,
  RunRetryBlocked,
  StoreFailed,
  TokenUnreadable,
  Unavailable,
  WalkthroughStampMismatch,
  WorkerPreflightRejected,
} from "@usine/api/errors";
import { apiError, mergeRefusalError } from "@usine/api/messages";
import { Operator, type OperatorError } from "@usine/orchestrator/operator";
import { Context, DateTime, Effect, Option, type Schema } from "effect";
import { HttpApiError } from "effect/http-api";

/**
 * The operation ID of the request that the operator API serves, such as `operator.approve`. The
 * operator policy provides it, so that `access.denied` names the operation that a handler refused.
 */
export const CurrentOperation = Context.Reference<string>(
  "@usine/server/operator/failure/CurrentOperation",
  { defaultValue: () => "" },
);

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
  readonly CiNotPassedError: CiNotPassed;
  readonly OutcomeLabelsRefusedError: OutcomeLabelsRefused;
  readonly WorkerPreflightRejectedError: WorkerPreflightRejected;
  readonly BackendUnavailableError: Unavailable;
  readonly RunRetryBlockedError: RunRetryBlocked;
  readonly RunInterventionRejectedError: RunInterventionRejected;
  readonly RosterAgentNotFoundError: AgentNotFound;
  readonly LoopNotFoundError: LoopNotFound;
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
const toApiError = <E extends OperatorError>(error: E, operation: string): ApiErrorOf<E> =>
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
      return apiError(RunRetryBlocked, { runId: error.runId, openRunId: error.openRunId });
    case "RunInterventionRejectedError":
      return apiError(RunInterventionRejected, {
        runId: error.runId,
        attemptId: error.attemptId,
        detail: error.message,
      });
    case "RosterAgentNotFoundError":
      return apiError(AgentNotFound, { agent: error.agent });
    case "LoopNotFoundError":
      return apiError(LoopNotFound, { loop: error.loop });
    case "BoardProjectNotFoundError":
      return apiError(RepositoryWithoutProject, { repository: error.repository });
    case "BoardItemNotFoundError":
      return apiError(ItemNotFound, { repository: error.repository, item: error.item });
    case "BoardLaneNotFoundError":
      return apiError(LaneNotFound, { lane: error.lane });
    case "BoardLaneReadOnlyError":
      return apiError(LaneReadOnly, { lane: error.lane });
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
    case "InvalidGitHubResponseError":
      return apiError(CodeHostResponseInvalid, {
        operation: error.operation,
        detail: error.detail,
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

/** Fails with the API error of `error`, which names the operation of the current request. */
export const failWithApiError = <E extends OperatorError>(
  error: E,
): Effect.Effect<never, ApiErrorOf<E>> =>
  Effect.flatMap(CurrentOperation, (operation) => Effect.fail(toApiError(error, operation)));

/** Runs `use` on the Operator and maps its failure to the API error that the handlers return. */
export const fromOperator = <A, E extends OperatorError>(
  use: (operator: Operator["Service"]) => Effect.Effect<A, E>,
) => Effect.flatMap(Operator, use).pipe(Effect.catch(failWithApiError<E>));

/** Maps a failure to decode part of a request to the API error that the handlers return. */
export const invalidRequest = <A>(
  decoded: Effect.Effect<A, Schema.SchemaError>,
  part: RequestInvalid["data"]["part"] = "path",
) =>
  decoded.pipe(
    Effect.mapError((error) => apiError(RequestInvalid, { part, issue: error.message })),
  );

/** Returns the part of the request that a request decoding failure of `kind` names. */
const requestPart = (kind: "Params" | "Headers" | "Query" | "Payload") =>
  kind === "Params"
    ? ("path" as const)
    : kind === "Headers"
      ? ("headers" as const)
      : kind === "Query"
        ? ("query" as const)
        : ("body" as const);

/** Whether `error` is a failure to decode the request, not to encode the response. */
// oxlint-disable-next-line usine/no-unknown-parameters -- a policy sees its handler's failures as `unknown`.
export const isRequestDecodingError = (error: unknown): error is HttpApiError.HttpApiSchemaError =>
  HttpApiError.HttpApiSchemaError.is(error) &&
  error.kind !== "Body" &&
  error.kind !== "ResponseHeaders";

/** Returns `request.invalid` for the failure `error` to decode a part of the request. */
export const requestInvalid = (error: HttpApiError.HttpApiSchemaError) =>
  apiError(RequestInvalid, {
    part:
      error.kind === "Params" || error.kind === "Headers" || error.kind === "Query"
        ? requestPart(error.kind)
        : "body",
    issue: error.cause.message,
  });
