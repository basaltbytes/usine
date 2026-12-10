export { ChangeNotice } from "@usine/api/changes";
export { ChangeTarget } from "@usine/core/changes";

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

export {
  LoopDraft,
  LoopCheck,
  LoopPreviewRequest,
  LoopPreview,
} from "./configuration/loops/model.ts";

export {
  ConfigurationEntityView,
  ConfigurationReplacement,
  ConfigurationRevisionPage,
  ConfigurationRevisionView,
  ConfigurationWrite,
  ConfigurationRevisionQuery,
  ConfigurationEntityRequest,
} from "./configuration/model.ts";
export { UpgradeRequest, UpgradeView } from "./upgrade/view.ts";
export { GitHubIdentityView } from "./github-identity/view.ts";
export { gitHubIdentityView } from "./github-identity/projection.ts";

import { Match, Record } from "effect";

export {
  ConfigurationSaveId,
  ConfigurationWriteProgress,
  RevisionStep,
} from "../current-instance/model.ts";
import type { InstanceReloadError } from "../current-instance/current-instance.ts";

export {
  ACTIONS_PAGE,
  AnswerPayload,
  ConversationEventsView,
  ConversationStatusView,
  ConversationSummaryView,
  ConversationsView,
  ConversationView,
  EVENTS_PAGE,
  MarkReadPayload,
  MessagePayload,
  PermissionRequestView,
  PostedView,
  PREVIEW_LENGTH,
  ReadMarkerView,
  StandingGrantsView,
  StandingGrantView,
  StartConversationPayload,
  SupervisorActionsView,
  TurnView,
} from "../conversation/view.ts";
export {
  grantView,
  readMarkerView,
  requestView,
  summaryView,
  turnView,
} from "../conversation/projection.ts";

/** Returns the reload endpoint's refusal for `error`, with `message` for the operator. */
import { OperatorApi } from "./contract/operator.ts";
import {
  FactoryConfigRefusal,
  ReloadPreflightRefusal,
  type ReloadRefusal,
  RestartRequiredRefusal,
} from "./contract/errors.ts";
export { OperatorApi, OperatorHttpPolicy } from "./contract/operator.ts";
export {
  ConfigurationInvalidRefusal,
  ConfigurationRevertRefusal,
  FactoryConfigRefusal,
  OperatorHttpError,
  ReloadPreflightFailure,
  ReloadPreflightRefusal,
  type ReloadRefusal,
  RestartRequiredRefusal,
  StaleRevisionRefusal,
} from "./contract/errors.ts";

export const reloadRefusal = (error: InstanceReloadError, message: string): ReloadRefusal =>
  Match.valueTags(error, {
    RestartRequiredError: ({ _tag, blocks, fields }) =>
      RestartRequiredRefusal.make({ error: _tag, message, blocks, fields }),
    ReloadPreflightError: ({ _tag, agents, workers, cause }) =>
      ReloadPreflightRefusal.make({
        error: _tag,
        message,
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
    FactoryConfigError: ({ _tag, file, stage }) =>
      FactoryConfigRefusal.make({ error: _tag, message, file, stage }),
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
