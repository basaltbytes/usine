import {
  ConfigProblem,
  ConfigurationRevisionNumber,
  ConfigurationEntityKey,
  FileStage,
  InstancePath,
} from "@usine/core/configuration";

import { AgentName } from "@usine/core/agent";

import { RepositoryName } from "@usine/core/repository";

import { WorkerName, ExecutorOperation, WorkerCapability } from "@usine/core/worker";
import { type Brand, Record, Schema } from "effect";

import { RestartBlock } from "../../current-instance/model.ts";

const errorStatuses = {
  AccessDenied: 403,
  WorkerPreflightRejectedError: 409,
  UpgradeError: 409,
  ConfigurationNotFound: 404,
  ConfigurationStoreError: 500,
  SchemaError: 400,
  InvalidRequestError: 400,
  CrossSiteRequestError: 403,
  RunNotFoundError: 404,
  TranscriptAttemptNotFoundError: 404,
  StepOutputNotFoundError: 404,
  StepOutputPrunedError: 410,
  BoardProjectNotFoundError: 404,
  BoardItemNotFoundError: 404,
  BoardLaneNotFoundError: 404,
  GitHubItemNotFoundError: 404,
  FileChangesNotFoundError: 404,
  PullRequestFilesChangedError: 409,
  BlobNotFoundError: 404,
  BlobTooLargeError: 413,
  BlobNotTextError: 415,
  RunOperationRejectedError: 409,
  OutcomeLabelsRefusedError: 502,
  CiNotPassedError: 409,
  MergeRefusedError: 409,
  GitHubMergeRefusedError: 409,
  RunRetryBlockedError: 409,
  RunInterventionRejectedError: 409,
  LeftoversDiscardRejectedError: 409,
  RosterAgentNotFoundError: 404,
  LoopNotFoundError: 404,
  CycleBudgetResetRejectedError: 409,
  BoardLaneReadOnlyError: 409,
  RestartRequiredError: 409,
  ReloadPreflightError: 409,
  FactoryConfigError: 422,
  EnginePersistenceError: 500,
  AttemptCancellationError: 500,
  HttpBodyError: 500,
  GitHubApiError: 502,
  InvalidGitHubResponseError: 502,
  BackendUnavailableError: 503,
  InstallationDiscoveryError: 503,
  AppPermissionError: 503,
  GitHubTokenUnavailableError: 503,
  ProjectNotInstalledError: 503,
  GitHubRateLimitError: 503,
  ConversationNotFound: 404,
  TurnNotFound: 404,
  UnknownProject: 404,
  TurnConflict: 409,
  SupervisorNotReady: 409,
  ConversationStoreError: 500,
  PermissionRequestNotFound: 404,
  RequestAnswered: 409,
  NotGrantable: 400,
  GrantNotFound: 404,
  PermissionStoreError: 500,
  WalkthroughStampMismatchError: 409,
  WalkthroughReviewStoreError: 500,
} as const;

/**
 * A failed operator request. `error` is the domain failure's tag and `message` is safe to show;
 * persistence details, credentials, and defect causes are never included.
 */
export class OperatorHttpError extends Schema.Error<
  OperatorHttpError,
  Brand.Brand<"@usine/orchestrator/operator/http/OperatorHttpError">
>("@usine/orchestrator/OperatorHttpError")({
  /** The domain failure tag used to select the HTTP status. */
  error: Schema.Literals(Record.keys(errorStatuses)).annotate({
    description: "Domain failure tag that selects the HTTP status.",
  }),
  /** The diagnostic text to show to the operator. */
  message: Schema.String.annotate({ description: "Diagnostic text safe to show to the operator." }),
}) {
  /** The HTTP status for this error. */
  get status() {
    return errorStatuses[this.error];
  }
}

// The envelope uses `error` as its discriminator; `Schema.Error` keeps that wire shape and gives
// browser callers a validated Error.
export const operatorErrors = [...new Set(Object.values(errorStatuses))].map((status) =>
  OperatorHttpError.check(Schema.makeFilter((error) => error.status === status)).annotate({
    httpApiStatus: status,
  }),
);

/**
 * The Worker preflight failure behind a refused reload. The check's observation isn't sent to the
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
/**
 * The worker preflight failure behind a refused reload. The check's observation isn't sent to the
 * client.
 */
export type ReloadPreflightFailure = typeof ReloadPreflightFailure.Type;

/** A reload refused because `usine.yaml` changed in a way that needs a restart of `usine up`. */
export class RestartRequiredRefusal extends Schema.Error<
  RestartRequiredRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/RestartRequiredRefusal">
>("@usine/orchestrator/RestartRequiredRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("RestartRequiredError"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** The `usine.yaml` blocks that contain the changed fields. */
    blocks: Schema.NonEmptyArray(RestartBlock),
    /**
     * The changed fields as paths into `usine.yaml`, such as `tracing` or
     * `workers.build-1.kind`.
     */
    fields: Schema.NonEmptyArray(Schema.NonEmptyString),
  },
  { httpApiStatus: 409 },
) {}

/** A reload refused because Worker preflight failed for the Agents and Workers it adds. */
export class ReloadPreflightRefusal extends Schema.Error<
  ReloadPreflightRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/ReloadPreflightRefusal">
>("@usine/orchestrator/ReloadPreflightRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("ReloadPreflightError"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** The reloaded Agents whose brains preflight checked on every Worker. */
    agents: Schema.Array(AgentName),
    /** The Workers added or given more slots by the reload, which preflight checked. */
    workers: Schema.Array(WorkerName),
    /** The failed preflight check with observation and credential details omitted. */
    cause: ReloadPreflightFailure,
  },
  { httpApiStatus: 409 },
) {}

/** A reload refused because `usine.yaml` or a file it depends on couldn't be loaded. */
export class FactoryConfigRefusal extends Schema.Error<
  FactoryConfigRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/FactoryConfigRefusal">
>("@usine/orchestrator/FactoryConfigRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("FactoryConfigError"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** The instance-relative configuration file path that failed to load. */
    file: InstancePath,
    /** The read, parse, or validation stage that failed. */
    stage: FileStage,
  },
  { httpApiStatus: 422 },
) {}

/** The reason a reload kept the running instance. */
export type ReloadRefusal = RestartRequiredRefusal | ReloadPreflightRefusal | FactoryConfigRefusal;

/** An HTTP 409 response when a configuration write uses an outdated revision. */
export class StaleRevisionRefusal extends Schema.Error<
  StaleRevisionRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/StaleRevisionRefusal">
>("StaleRevisionRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("StaleRevision"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** The configuration revision the caller edited; a newer stored revision rejects the write. */
    expected: ConfigurationRevisionNumber,
    /** The stored revision the caller must read before retrying the edit. */
    current: ConfigurationRevisionNumber,
  },
  { httpApiStatus: 409 },
) {}

/** An HTTP 422 response with validation problems for the proposed configuration. */
export class ConfigurationInvalidRefusal extends Schema.Error<
  ConfigurationInvalidRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/ConfigurationInvalidRefusal">
>("ConfigurationInvalidRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("ConfigurationInvalid"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** Validation diagnostics grouped by configuration entity and field path. */
    problems: Schema.NonEmptyArray(
      Schema.Struct({
        entity: ConfigurationEntityKey,
        ...ConfigProblem.fields,
      }),
    ),
  },
  { httpApiStatus: 422 },
) {}

/** An HTTP 409 response when later revisions changed entities that a revert would overwrite. */
export class ConfigurationRevertRefusal extends Schema.Error<
  ConfigurationRevertRefusal,
  Brand.Brand<"@usine/orchestrator/operator/http/ConfigurationRevertRefusal">
>("ConfigurationRevertRefusal")(
  {
    /** The fixed domain error tag that identifies this refusal. */
    error: Schema.Literal("ConfigurationRevertBlocked"),
    /** The diagnostic text to show to the operator. */
    message: Schema.String,
    /** Entities modified by later revisions that prevent this revert. */
    entities: Schema.NonEmptyArray(ConfigurationEntityKey),
  },
  { httpApiStatus: 409 },
) {}

export const configurationWriteErrors = [
  StaleRevisionRefusal,
  ConfigurationInvalidRefusal,
  ConfigurationRevertRefusal,
  RestartRequiredRefusal,
  ReloadPreflightRefusal,
  FactoryConfigRefusal,
];
