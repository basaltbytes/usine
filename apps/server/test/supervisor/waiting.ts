import { type AccessScope, ProjectScope } from "@usine/core/access";
import {
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  MemberPost,
  MessageBody,
  type PostingCredential,
  PostedWithSession,
  TurnId,
  TurnMember,
} from "@usine/core/conversation";
import {
  CallTarget,
  OperationCall,
  OperationName,
  PermissionRequestId,
  requested,
} from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { PermissionStore } from "@usine/orchestrator/conversation/permissions/store";
import { ConversationStore } from "@usine/orchestrator/conversation/store";
import { Context, DateTime, Effect, Option } from "effect";
import { alice } from "../auth/fixture.ts";

export const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
export const aliceMember = TurnMember.make({ id: alice.id, login: alice.login });
export const at = DateTime.makeUnsafe(Date.UTC(2026, 10, 19, 9));
export const approve = OperationCall.make({
  operation: OperationName.make("approve"),
  summary: "Approve a waiting run",
  arguments: { runId: "run-1" },
  target: CallTarget.make("run run-1"),
  scope: alpha,
  permission: "operate",
});

/**
 * Stores a conversation in `scope` with a turn, whose message was posted with `credential`, and a
 * waiting request of `call`.
 */
export const waitingRequest = (
  stores: Context.Context<ConversationStore | PermissionStore>,
  call: OperationCall = approve,
  scope: AccessScope = alpha,
  credential: PostingCredential = PostedWithSession.make({}),
) =>
  Effect.gen(function* () {
    const conversations = Context.get(stores, ConversationStore);
    const conversation = Conversation.make({
      id: ConversationId.make("c-1"),
      title: ConversationTitle.make("Approve run 1"),
      scope,
      anchor: Option.none(),
      createdBy: alice.login,
      createdAt: at,
    });
    yield* conversations.create(
      conversation,
      MemberPost.make({
        conversation: conversation.id,
        turn: TurnId.make("t-1"),
        member: aliceMember,
        credential,
        format: defaultFormat,
        body: MessageBody.make("Approve run 1"),
        reply: defaultFormat,
        at,
      }),
      [],
    );
    const request = requested({
      id: PermissionRequestId.make("r-1"),
      conversation: conversation.id,
      audience: scope,
      turn: TurnId.make("t-1"),
      toolCall: Option.some("call-1"),
      call,
      requestedAt: at,
    });
    yield* Context.get(stores, PermissionStore).create(request, Option.none());
    return request;
  });
