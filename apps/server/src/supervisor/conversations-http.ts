import type { AccessDenied } from "@usine/core/access";
import {
  PostedWithSession,
  PostedWithToken,
  type PostingCredential,
  TurnMember,
} from "@usine/core/conversation";
import {
  type InvalidAttachment,
  type ConversationRequest,
  Conversations,
  type SupervisorNotReady,
  type TurnNotFound,
  type UnknownProject,
} from "@usine/orchestrator/conversation";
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
  grantView,
  readMarkerView,
  requestView,
  summaryView,
  turnView,
} from "@usine/orchestrator/operator/http";
import { ACTIONS_PAGE, EVENTS_PAGE } from "@usine/api/conversation";
import {
  AccessDenied as AccessDeniedError,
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
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { OperatorApi } from "@usine/api/operator";
import { Effect, Option } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { RequestMember, RequestToken } from "../auth/request.ts";
import { CurrentOperation } from "../operator/failure.ts";

type ConversationFailure =
  | AccessDenied
  | SupervisorNotReady
  | InvalidAttachment
  | ConversationNotFound
  | TurnNotFound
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
    case "SupervisorNotReady":
      return apiError(SupervisorNotReadyError, { detail: error.message });
    case "InvalidAttachment":
      return apiError(InvalidAttachmentError, { detail: error.message });
    case "ConversationNotFound":
      return apiError(ConversationNotFoundError, { conversation: error.conversation });
    case "TurnNotFound":
      return apiError(TurnNotFoundError, { conversation: error.conversation, turn: error.turn });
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
  conversation,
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

/** The member who sends the request; a credential without a member is refused. */
const requireMember = Effect.flatMap(RequestMember, (current) =>
  Option.match(current, {
    onNone: () =>
      Effect.logWarning("Conversation request refused for a credential without a member").pipe(
        Effect.andThen(CurrentOperation),
        Effect.flatMap((operation) =>
          Effect.fail(
            apiError(AccessDeniedError, {
              reason: "member_required",
              permission: "read",
              operation,
              scope: "any",
              project: "",
            }),
          ),
        ),
      ),
    onSome: Effect.succeed,
  }),
);

/** The credential of the request as a member acts with it: a device token, or a browser session. */
const requestCredential = Effect.map(RequestToken, (token): PostingCredential =>
  Option.match(
    Option.filter(token, ({ kind }) => kind === "device"),
    {
      onNone: () => PostedWithSession.make({}),
      onSome: ({ id }) => PostedWithToken.make({ tokenId: id }),
    },
  ),
);

/**
 * The member who sends the request, with the device token or browser session they send it with;
 * another credential can't post to the supervisor or answer its requests.
 */
const actor = Effect.flatMap(requireMember, ({ id, login }) =>
  Effect.map(requestCredential, (credential) => ({
    member: TurnMember.make({ id, login }),
    credential,
  })),
);

/** The member who reads, to say what they can answer or revoke; `None` for other credentials. */
export const conversationReader = Effect.flatMap(RequestMember, (member) =>
  Option.match(member, {
    onNone: () => Effect.succeedNone,
    onSome: ({ id, login }) =>
      Effect.map(requestCredential, (credential) =>
        Option.some({ member: TurnMember.make({ id, login }), credential }),
      ),
  }),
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
        const caller = yield* actor;
        const request: ConversationRequest = {
          scope: payload.scope,
          uploads: payload.uploads ?? [],
          anchor: Option.fromUndefinedOr(payload.anchor),
          title: Option.fromUndefinedOr(payload.title),
          message: {
            body: payload.message.body,
            format: payload.message.format,
            reply: payload.message.reply.format,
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
        const viewer = yield* conversationReader;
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
        return { events, next: events.at(-1)?.sequence ?? after };
      }),
    )
    .handle("uploadAttachment", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        yield* requireMember;
        return yield* conversation.upload(params.conversation, payload).pipe(Effect.catch(failure));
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
        const caller = yield* actor;
        const posted = yield* conversation
          .post(
            params.conversation,
            { body: payload.body, format: payload.format, reply: payload.reply.format },
            caller,
          )
          .pipe(Effect.catch(failure));
        return { message: posted.message, turn: turnView(posted.turn) };
      }),
    )
    .handle("markRead", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const member = yield* requireMember;
        const marker = yield* conversation
          .markRead(params.conversation, payload.through, member.id)
          .pipe(Effect.catch(failure));
        return readMarkerView(marker);
      }),
    )
    .handle("cancelTurn", ({ params }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* actor;
        const turn = yield* conversation
          .cancel(params.conversation, params.turn, caller.member.login)
          .pipe(Effect.catch(failure));
        return turnView(turn);
      }),
    )
    .handle("answerRequest", ({ params, payload }) =>
      Effect.gen(function* () {
        const conversation = yield* conversations;
        const caller = yield* actor;
        const request = yield* conversation
          .answer(params.conversation, params.request, payload.answer, caller)
          .pipe(Effect.catch(failure));
        return requestView({ request, answerable: false });
      }),
    )
    .handle("supervisorGrants", () =>
      Effect.gen(function* () {
        const service = yield* permissions;
        const viewer = yield* conversationReader;
        const grants = yield* service.grants(viewer).pipe(Effect.catch(failure));
        return { grants: grants.map(grantView) };
      }),
    )
    .handle("revokeSupervisorGrant", ({ params }) =>
      Effect.gen(function* () {
        const caller = yield* actor;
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
