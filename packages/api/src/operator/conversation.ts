import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { StaleOn, staleOn } from "../changes.ts";
import { conversationErrors } from "./errors.ts";
import { OperatorHttpPolicy } from "./policy.ts";
import { queryValue } from "./transcript.ts";
import {
  Attachment,
  AttachmentId,
  AttachmentUpload,
  StoredAttachment,
  AnchorKey,
  ConversationId,
  EventSequence,
  TurnId,
} from "@usine/core/conversation";
import { PermissionRequestId, StandingGrantId } from "@usine/core/permission-request";
import {
  AnswerPayload,
  ConversationArchiveView,
  ConversationEventsView,
  ConversationStatusView,
  ConversationsView,
  ConversationView,
  MarkReadPayload,
  MessagePayload,
  PermissionRequestView,
  PostedView,
  ReadMarkerView,
  StandingGrantsView,
  StandingGrantView,
  StartConversationPayload,
  SupervisorActionsView,
  TurnView,
} from "../conversation.ts";

export const conversationGroup = HttpApiGroup.make("conversation")
  .annotate(OpenApi.Title, "Conversations")
  .annotate(
    OpenApi.Description,
    "Members' conversations with the supervisor, and the permission requests and standing grants of its turns. A conversation is readable by every member who can read its scope; a conversation that the caller can't read is not found. Posting needs operate on the scope. Each change emits a `conversation` change notice, and each change to a standing grant or an allowed call a `permission` notice. A supervisor turn can't call any of these operations.",
  )
  .add(
    HttpApiEndpoint.get("conversationStatus", "/api/conversations/status", {
      error: conversationErrors,
      success: ConversationStatusView,
    })
      .annotate(StaleOn, staleOn({ kind: "configuration" }))
      .annotate(OpenApi.Summary, "Read the supervisor's status")
      .annotate(
        OpenApi.Description,
        "Returns `ready`, or `setup-required` with the reason, such as a harness that isn't signed in or a host without a container runtime. `placement` says where the supervisor runs: `host`, on the orchestrator host as local attempts run, or `container`, in the read-only supervisor sandbox. `tools` says which of the harness's own tools its turns keep: `all` on `host`, `read` in the `container`. `refusal` says why the caller can't post there, such as a member who isn't an instance admin on `host`, or is null.",
      ),
    HttpApiEndpoint.get("unreadConversations", "/api/conversations/unread", {
      error: conversationErrors,
      success: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
    })
      .annotate(StaleOn, staleOn({ kind: "conversation" }))
      .annotate(OpenApi.Summary, "Count unread conversations")
      .annotate(
        OpenApi.Description,
        "Returns the number of readable conversations with unread activity for the calling member. A credential without a member gets zero.",
      ),
    HttpApiEndpoint.get("conversations", "/api/conversations", {
      error: conversationErrors,
      query: Schema.Struct({
        anchor: Schema.optionalKey(queryValue.pipe(Schema.decodeTo(AnchorKey))),
      }),
      success: ConversationsView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation" }))
      .annotate(OpenApi.Summary, "List conversations")
      .annotate(
        OpenApi.Description,
        "Lists the conversations that the caller can read, latest activity first. Each has its latest turn, a preview of its latest message, and, for a member, whether it has activity they haven't read and whether they archived it. `anchor` selects those with that anchor key: the lowercase hex SHA-256 of the JSON array `[kind, reference]`.",
      ),
    HttpApiEndpoint.post("startConversation", "/api/conversations", {
      error: conversationErrors,
      payload: StartConversationPayload,
      success: ConversationView,
    })
      .annotate(OpenApi.Summary, "Start a conversation")
      .annotate(
        OpenApi.Description,
        "Stores the conversation with its first message and queues the turn that answers it. Needs operate on the scope. `message.place` selects one of the caller's computers to run the turns; without it they run on the instance, which needs a ready supervisor there.",
      ),
    HttpApiEndpoint.get("conversation", "/api/conversations/:conversation", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      success: ConversationView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation", param: "conversation" }))
      .annotate(OpenApi.Summary, "Read a conversation")
      .annotate(
        OpenApi.Description,
        "Returns the conversation with its messages, its turns, and its turns' permission requests, each with whether the caller can answer it.",
      ),
    HttpApiEndpoint.get("conversationEvents", "/api/conversations/:conversation/events", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      query: Schema.Struct({
        after: Schema.optionalKey(
          queryValue.pipe(
            Schema.decodeTo(Schema.FiniteFromString),
            Schema.decodeTo(Schema.Union([EventSequence, Schema.Literal(0)])),
          ),
        ),
      }),
      success: ConversationEventsView,
    })
      .annotate(StaleOn, staleOn({ kind: "conversation", param: "conversation" }))
      .annotate(OpenApi.Summary, "Read turn events")
      .annotate(
        OpenApi.Description,
        "Returns up to 200 session events of the conversation's turns after the sequence `after`, in order. Pass the returned `next` to read on.",
      ),
    HttpApiEndpoint.post("uploadAttachment", "/api/conversations/:conversation/attachments", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: AttachmentUpload,
      success: Attachment,
    })
      .annotate(OpenApi.Summary, "Upload a conversation attachment")
      .annotate(
        OpenApi.Description,
        "Send a name, mediaType and base64 data. Include the returned reference in the attachments array of a message body with text.",
      ),
    HttpApiEndpoint.get(
      "conversationAttachment",
      "/api/conversations/:conversation/attachments/:attachment",
      {
        error: conversationErrors,
        params: { conversation: ConversationId, attachment: AttachmentId },
        success: StoredAttachment,
      },
    )
      .annotate(StaleOn, "never")
      .annotate(OpenApi.Summary, "Read a conversation attachment")
      .annotate(
        OpenApi.Description,
        "Returns the attachment reference and its base64 data to a reader of this conversation.",
      ),
    HttpApiEndpoint.post("postMessage", "/api/conversations/:conversation/messages", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: MessagePayload,
      success: PostedView,
    })
      .annotate(OpenApi.Summary, "Post a message")
      .annotate(
        OpenApi.Description,
        "Appends a member message and queues the turn that answers it, behind the conversation's earlier turns. The turn runs with the caller's access. `place` changes where the turns run from this one on. On a member's computer, only that member's turns run there; every other turn runs on the instance.",
      ),
    HttpApiEndpoint.post("markRead", "/api/conversations/:conversation/read", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      payload: MarkReadPayload,
      success: ReadMarkerView,
    })
      .annotate(OpenApi.Summary, "Mark a conversation read")
      .annotate(
        OpenApi.Description,
        "Marks the conversation read by the calling member through the message `through`, or through its last message if `through` is later. A marker never moves back. Needs a member credential and read on the scope. It notifies no one.",
      ),
    HttpApiEndpoint.post("archiveConversation", "/api/conversations/:conversation/archive", {
      error: conversationErrors,
      params: { conversation: ConversationId },
      success: ConversationArchiveView,
    })
      .annotate(OpenApi.Summary, "Archive a conversation")
      .annotate(
        OpenApi.Description,
        "Archives the conversation for the calling member through its latest message, and marks it read. A later message or failed turn ends the archive. Needs a member credential and read on the scope. It notifies no one.",
      ),
    HttpApiEndpoint.delete("unarchiveConversation", "/api/conversations/:conversation/archive", {
      error: conversationErrors,
      params: { conversation: ConversationId },
    })
      .annotate(OpenApi.Summary, "Unarchive a conversation")
      .annotate(
        OpenApi.Description,
        "Ends the calling member's archive of the conversation. Answers with an empty body, also when the conversation isn't archived. Needs a member credential and read on the scope. It notifies no one.",
      ),
    HttpApiEndpoint.post("cancelTurn", "/api/conversations/:conversation/turns/:turn/cancel", {
      error: conversationErrors,
      params: { conversation: ConversationId, turn: TurnId },
      success: TurnView,
    })
      .annotate(OpenApi.Summary, "Cancel a turn")
      .annotate(
        OpenApi.Description,
        "Cancels a queued or waiting turn, or stops a running one, also on a member's computer, and keeps the events it produced. Returns the turn once its end is stored.",
      ),
    HttpApiEndpoint.post(
      "moveTurnToInstance",
      "/api/conversations/:conversation/turns/:turn/move",
      {
        error: conversationErrors,
        params: { conversation: ConversationId, turn: TurnId },
        success: TurnView,
      },
    )
      .annotate(OpenApi.Summary, "Move a waiting turn to the instance")
      .annotate(
        OpenApi.Description,
        "Queues a turn that waits for a member's computer to run on the instance instead. Needs operate on the scope, a ready supervisor on the instance, and that the caller can post there. The conversation's later turns keep its place. Returns 409 `conversation.turn_not_waiting` for a turn in any other state.",
      ),
    HttpApiEndpoint.post(
      "answerRequest",
      "/api/conversations/:conversation/requests/:request/answer",
      {
        error: conversationErrors,
        params: { conversation: ConversationId, request: PermissionRequestId },
        payload: AnswerPayload,
        success: PermissionRequestView,
      },
    )
      .annotate(OpenApi.Summary, "Answer a permission request")
      .annotate(
        OpenApi.Description,
        "Answers a waiting permission request of a supervisor turn with `once`, `always`, or `deny`. `once` runs the call as the caller, `always` also stores a standing grant for the operation in the call's project, and `deny` runs nothing. `always` is refused with 400 `conversation.not_grantable` for an operation outside a project. Returns 403 `access.denied` when the caller's access doesn't permit the operation in its scope, and 409 `conversation.request_answered` for a request that has an answer; neither changes anything. Returns the request with the outcome of the call. When every request of the turn has an answer, usine queues the turn that reports the outcomes to the supervisor.",
      ),
    HttpApiEndpoint.get("supervisorGrants", "/api/supervisor/grants", {
      error: conversationErrors,
      success: StandingGrantsView,
    })
      .annotate(StaleOn, staleOn({ kind: "permission" }))
      .annotate(OpenApi.Summary, "List standing grants")
      .annotate(
        OpenApi.Description,
        "Lists the standing grants that aren't revoked, in projects that the caller can read, oldest first. Each says whether it applies now, and whether the caller can revoke it.",
      ),
    HttpApiEndpoint.delete("revokeSupervisorGrant", "/api/supervisor/grants/:grant", {
      error: conversationErrors,
      params: { grant: StandingGrantId },
      success: StandingGrantView,
    })
      .annotate(OpenApi.Summary, "Revoke a standing grant")
      .annotate(
        OpenApi.Description,
        "Revokes a standing grant, so later calls of its operation in its project wait for a member again. Needs the access that the grant's operation needs in its project. Revoking a revoked grant changes nothing.",
      ),
    HttpApiEndpoint.get("supervisorActions", "/api/supervisor/actions", {
      error: conversationErrors,
      success: SupervisorActionsView,
    })
      .annotate(StaleOn, staleOn({ kind: "permission" }))
      .annotate(OpenApi.Summary, "List the calls that supervisor turns ran")
      .annotate(
        OpenApi.Description,
        "Lists up to 100 calls that members allowed or standing grants covered, in conversations that the caller can read, latest answer first, each with the member who allowed it, the grant if any, and its outcome.",
      ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .middleware(OperatorHttpPolicy);
