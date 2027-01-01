import type { AccessDenied } from "@usine/core/access";
import {
  type ComputerAccessDenied,
  type InvalidAttachment,
  type ConversationRequest,
  Conversations,
  type SupervisorNotReady,
  type TurnNotFound,
  type TurnNotWaiting,
  type UnknownProject,
} from "@usine/orchestrator/conversation";
import type { ComputerNotFound } from "@usine/orchestrator/computers";
import {
  type GrantNotFound,
  type NotGrantable,
  type PermissionRequestNotFound,
  Permissions,
  type RequestAnswered,
} from "@usine/orchestrator/conversation/permissions";
import type { PermissionStoreError } from "@usine/orchestrator/conversation/permissions/store";
import type {
  ConversationNotFound,
  ConversationStoreError,
  TurnConflict,
} from "@usine/orchestrator/conversation/store";
import type { ConversationRecord } from "@usine/orchestrator/conversation/store";
import {
  archiveView,
  grantView,
  readMarkerView,
  requestView,
  summaryView,
  eventView,
  turnView,
} from "@usine/orchestrator/operator/http";
import { ACTIONS_PAGE, conversationFieldsView, EVENTS_PAGE } from "@usine/api/conversation";
import {
  AccessDenied as AccessDeniedError,
  ComputerNotFound as ComputerNotFoundError,
  InvalidAttachment as InvalidAttachmentError,
  ConversationNotFound as ConversationNotFoundError,
  GrantNotFound as GrantNotFoundError,
  NotGrantable as NotGrantableError,
  PermissionRequestNotFound as PermissionRequestNotFoundError,
  ProjectUnknown,
  RequestAnswered as RequestAnsweredError,
  StoreFailed,
  SupervisorNotReady as SupervisorNotReadyError,
  TurnConflict as TurnConflictError,
  TurnNotFound as TurnNotFoundError,
  TurnNotWaiting as TurnNotWaitingError,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { memberCaller, requestCaller } from "../auth/caller.ts";
import { RequestMember } from "../auth/request.ts";
import { CurrentOperation } from "../operator/failure.ts";

type ConversationFailure =
  | AccessDenied
  | SupervisorNotReady
  | InvalidAttachment
  | ConversationNotFound
  | TurnNotFound
  | TurnNotWaiting
  | ComputerAccessDenied
  | ComputerNotFound
  | UnknownProject
  | TurnConflict
  | ConversationStoreError
  | PermissionRequestNotFound
  | RequestAnswered
  | NotGrantable
  | GrantNotFound
  | PermissionStoreError;

/** Returns the API error of `error`; `operation` is the operation ID that `access.denied` names. */
const toApiError = (error: ConversationFailure, operation: string) => {
  switch (error._tag) {
    case "AccessDenied":
      return apiError(AccessDeniedError, {
        reason: "permission",
        permission: error.permission,
        operation,
        scope: "any",
        project: "",
      });
    case "ComputerAccessDenied":
      return apiError(AccessDeniedError, {
        reason: "full_access_required",
        permission: "operate",
        operation,
        scope: "any",
        project: "",
      });
    case "SupervisorNotReady":
      return apiError(SupervisorNotReadyError, { detail: error.message });
    case "InvalidAttachment":
      return apiError(InvalidAttachmentError, { detail: error.message });
    case "ConversationNotFound":
      return apiError(ConversationNotFoundError, { conversation: error.conversation });
    case "TurnNotFound":
      return apiError(TurnNotFoundError, { conversation: error.conversation, turn: error.turn });
    case "TurnNotWaiting":
      return apiError(TurnNotWaitingError, { turn: error.turn });
    case "ComputerNotFound":
      return apiError(ComputerNotFoundError, { computer: error.computer });
    case "UnknownProject":
      return apiError(ProjectUnknown, { detail: error.message });
    case "TurnConflict":
      return apiError(TurnConflictError, { turn: error.turn });
    case "ConversationStoreError":
      return apiError(StoreFailed, { store: "conversation", operation: error.operation });
    case "PermissionRequestNotFound":
      return apiError(PermissionRequestNotFoundError, { request: error.request });
    case "RequestAnswered":
      return apiError(RequestAnsweredError, { request: error.request });
    case "NotGrantable":
      return apiError(NotGrantableError, { request: error.request });
    case "GrantNotFound":
      return apiError(GrantNotFoundError, { grant: error.grant });
    case "PermissionStoreError":
      return apiError(StoreFailed, { store: "permission", operation: error.operation });
  }
};

/** Fails with the API error of `error`, which names the operation of the current request. */
const failure = (error: ConversationFailure) =>
  Effect.flatMap(CurrentOperation, (operation) => Effect.fail(toApiError(error, operation)));

/** The API view of `record` and its requests, without the credentials of its members. */
const conversationView = (
  { conversation, messages, turns }: ConversationRecord,
  requests: ReadonlyArray<Parameters<typeof requestView>[0]>,
) => ({
  conversation: conversationFieldsView(conversation),
  messages,
  turns: turns.map(turnView),
  requests: requests.map(requestView),
});

const unavailable = "Conversations are unavailable until GitHub App setup is complete.";

const missing = () => apiError(SupervisorNotReadyError, { detail: unavailable });
/** The conversations of this server, or a refusal while it runs without them. */
const conversations = Effect.flatMap(Effect.serviceOption(Conversations), (found) =>
  Effect.fromOption(found).pipe(Effect.mapError(missing)),
);
/** The permissions of this server, or a refusal while it runs without conversations. */
const permissions = Effect.flatMap(Effect.serviceOption(Permissions), (found) =>
  Effect.fromOption(found).pipe(Effect.mapError(missing)),
);

/** The handlers of the operator API's `conversation` group. */
export const conversationHandlers = HttpApiBuilder.group(OperatorApi, "conversation", (routes) =>
  routes
    .handle("conversationStatus", () =>
      Effect.gen(function* () {
        const found = yield* Effect.serviceOption(Conversations);
        if (Option.isNone(found))
          return {
            state: "setup-required" as const,
            reason: unavailable,
            placement: null,
            tools: null,
            refusal: null,
          };
        const status = yield* found.value.status;
        const placement = yield* found.value.placement;
        const facts = {
          placement: placement.kind,
          tools: placement.tools,
          refusal: Option.getOrNull(placement.refusal),
        };
        return status._tag === "SupervisorReady"
          ? { state: "ready" as const, reason: null, ...facts }
          : { state: "setup-required" as const, reason: status.reason, ...facts };
      }),
    )
    .handle("unreadConversations", () =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const member = yield* RequestMember;
        if (Option.isNone(member)) return { count: 0 };
        const count = yield* conversation.unreadCount(member.value.id).pipe(Effect.catch(failure));
        return { count };
      }),
    )
    .handle("conversations", ({ query }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const member = yield* RequestMember;
        const listed = yield* conversation
          .list(
            Option.fromUndefinedOr(query.anchor),
            Option.map(member, ({ id }) => id),
          )
          .pipe(Effect.catch(failure));
        return { conversations: listed.map(summaryView) };
      }),
    )
    .handle("startConversation", ({ payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* memberCaller;
        const request: ConversationRequest = {
          scope: payload.scope,
          uploads: payload.uploads ?? [],
          anchor: Option.fromUndefinedOr(payload.anchor),
          title: Option.fromUndefinedOr(payload.title),
          message: {
            body: payload.message.body,
            format: payload.message.format,
            reply: payload.message.reply.format,
            place: payload.message.place,
          },
        };
        const record = yield* conversation.start(request, caller).pipe(Effect.catch(failure));
        return conversationView(record, []);
      }),
    )
    .handle("conversation", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const record = yield* conversation.read(params.conversation).pipe(Effect.catch(failure));
        const service = yield* permissions;
        const viewer = yield* requestCaller;
        const requests = yield* service
          .ofConversation(params.conversation, viewer)
          .pipe(Effect.catch(failure));
        return conversationView(record, requests);
      }),
    )
    .handle("conversationEvents", ({ params, query }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const after = query.after ?? 0;
        const events = yield* conversation
          .events(params.conversation, after, EVENTS_PAGE)
          .pipe(Effect.catch(failure));
        return { events: events.map(eventView), next: events.at(-1)?.sequence ?? after };
      }),
    )
    .handle("uploadAttachment", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const { member } = yield* memberCaller;
        return yield* conversation
          .upload(params.conversation, payload, member.id)
          .pipe(Effect.catch(failure));
      }),
    )
    .handle("conversationAttachment", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        return yield* conversation
          .attachment(params.conversation, params.attachment)
          .pipe(Effect.catch(failure));
      }),
    )
    .handle("postMessage", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* memberCaller;
        const posted = yield* conversation
          .post(
            params.conversation,
            {
              body: payload.body,
              format: payload.format,
              reply: payload.reply.format,
              place: payload.place,
            },
            caller,
          )
          .pipe(Effect.catch(failure));
        return { message: posted.message, turn: turnView(posted.turn) };
      }),
    )
    .handle("markRead", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const { member } = yield* memberCaller;
        const marker = yield* conversation
          .markRead(params.conversation, payload.through, member.id)
          .pipe(Effect.catch(failure));
        return readMarkerView(marker);
      }),
    )
    .handle("archiveConversation", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const { member } = yield* memberCaller;
        const archive = yield* conversation
          .archive(params.conversation, member.id)
          .pipe(Effect.catch(failure));
        return archiveView(archive);
      }),
    )
    .handle("unarchiveConversation", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const { member } = yield* memberCaller;
        yield* conversation.unarchive(params.conversation, member.id).pipe(Effect.catch(failure));
      }),
    )
    .handle("cancelTurn", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* memberCaller;
        const turn = yield* conversation
          .cancel(params.conversation, params.turn, caller.member.login)
          .pipe(Effect.catch(failure));
        return turnView(turn);
      }),
    )
    .handle("moveTurnToInstance", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* memberCaller;
        const turn = yield* conversation
          .move(params.conversation, params.turn, caller.member.login)
          .pipe(Effect.catch(failure));
        return turnView(turn);
      }),
    )
    .handle("answerRequest", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* memberCaller;
        const request = yield* conversation
          .answer(params.conversation, params.request, payload.answer, caller)
          .pipe(Effect.catch(failure));
        return requestView({ request, answerable: false });
      }),
    )
    .handle("supervisorGrants", () =>
      Effect.gen(function* () {
        const service = yield* permissions;
        const viewer = yield* requestCaller;
        const grants = yield* service.grants(viewer).pipe(Effect.catch(failure));
        return { grants: grants.map(grantView) };
      }),
    )
    .handle("revokeSupervisorGrant", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* memberCaller;
        const service = yield* permissions;
        const revoked = yield* service.revoke(params.grant, caller).pipe(Effect.catch(failure));
        return grantView(revoked);
      }),
    )
    .handle("supervisorActions", () =>
      Effect.gen(function* () {
        const service = yield* permissions;
        const actions = yield* service.actions(ACTIONS_PAGE).pipe(Effect.catch(failure));
        return { actions: actions.map((request) => requestView({ request, answerable: false })) };
      }),
    ),
);
