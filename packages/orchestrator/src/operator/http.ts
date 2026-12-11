import {
  FactoryConfigRefusal,
  ReloadPreflightRefusal,
  type ReloadRefusal,
  RestartRequiredRefusal,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { Match, Record } from "effect";
import type { InstanceReloadError } from "../current-instance/current-instance.ts";
export {
  callParameters,
  type CallOperation,
  type CallRequest,
  decodeCallRequest,
  decodeWriteRequest,
  isCallOperation,
  isWriteRequest,
  projectItemMove,
  projectLoopOf,
  type RawWriteRequest,
  pullRequestMergeOf,
  repositoryItemMove,
  repositoryOf,
} from "./operations/requests.ts";
export {
  isGrantable,
  MinimumPermission,
  needsMoreThanRead,
  operatorPermissions,
  permitsSomewhere,
} from "./operations/permissions.ts";
export { gitHubIdentityView } from "./github-identity/projection.ts";
export { type ApiErrorOf, toApiError } from "./api-errors.ts";

export {
  grantView,
  readMarkerView,
  requestView,
  summaryView,
  turnView,
} from "../conversation/projection.ts";

/**
 * Returns the refusal of a configuration write for `error`, with the sentence of its code. The
 * worker preflight failure keeps its diagnostic text, without the check's observation.
 */
export const reloadRefusal = (error: InstanceReloadError): ReloadRefusal =>
  Match.valueTags(error, {
    RestartRequiredError: ({ blocks, fields }) =>
      apiError(RestartRequiredRefusal, { blocks, fields }),
    ReloadPreflightError: ({ agents, workers, cause }) =>
      apiError(ReloadPreflightRefusal, {
        agents,
        workers,
        cause: Match.valueTags(cause, {
          WorkerCapabilityError: (failure) => ({
            _tag: failure._tag,
            worker: failure.worker,
            capability: failure.capability,
            message: failure.message,
          }),
          ExecutorOperationError: (failure) => ({
            _tag: failure._tag,
            operation: failure.operation,
            message: failure.message,
          }),
          CredentialUnavailableError: (failure) => ({
            _tag: failure._tag,
            repository: failure.repository,
            message: failure.message,
          }),
        }),
      }),
    FactoryConfigError: ({ file, stage }) => apiError(FactoryConfigRefusal, { file, stage }),
  });

/** Minimum route permissions; the conversation's scope is checked when it is read. */
export const conversationPermissions = {
  conversationStatus: "read",
  conversations: "read",
  startConversation: "operate",
  conversation: "read",
  conversationEvents: "read",
  postMessage: "operate",
  markRead: "read",
  cancelTurn: "operate",
  answerRequest: "operate",
  supervisorGrants: "read",
  revokeSupervisorGrant: "operate",
  supervisorActions: "read",
} as const satisfies Record<
  keyof typeof OperatorApi.groups.conversation.endpoints,
  "read" | "operate"
>;

/** Minimum route permissions; the run's project is checked when its output is read. */
export const walkthroughPermissions = {
  review: "read",
  saveReview: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.walkthrough.endpoints, "read">;

/** Minimum route permissions; each view checks its target, or filters its result, as it reads. */
export const viewsPermissions = {
  navigation: "read",
  attention: "read",
  overview: "read",
  projectBoard: "read",
  project: "read",
  taskPage: "read",
  taskHistory: "read",
  pullRequestFiles: "read",
  run: "read",
  configuration: "read",
  desk: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.views.endpoints, "read">;

/**
 * Minimum route permissions: the operations route checks the permission that the called
 * operation's descriptor declares, on its scope, and every member reads the plugins' operations.
 */
export const operationsPermissions = {
  callOperation: "read",
  pluginOperations: "read",
} as const satisfies Record<keyof typeof OperatorApi.groups.operations.endpoints, "read">;
