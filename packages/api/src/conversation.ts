import { SupervisorPlacementKind, SupervisorTools } from "@usine/core/agent";
import { BrainRecord } from "@usine/core/agent/brain";
import { HarnessSession } from "@usine/core/agent/session";
import { ComputerId, ComputerPlace, InstancePlace, type Place, RanOn } from "@usine/core/computer";
import { AccessScope } from "@usine/core/access";
import {
  AnchorKind,
  AttachmentUpload,
  Canceled,
  isAttachedMessage,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  AnchorReference,
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  EventSequence,
  MemberMessage,
  Failed,
  Message,
  MessageBody,
  MessageFormat,
  MessageSequence,
  Queued,
  Running,
  Succeeded,
  TurnEvent,
  TurnId,
  TurnMember,
  type TurnState,
  Waiting,
} from "@usine/core/conversation";
import {
  Answer,
  CallTarget,
  GrantRevocation,
  OperationName,
  PermissionRequestId,
  RequestState,
  StandingGrantId,
  WritePermission,
} from "@usine/core/permission-request";
import { Message as CatalogMessage } from "@usine/core/message";
import { ProjectId } from "@usine/core/project";
import { Effect, Option, Schema } from "effect";
import { BrainView, brainView } from "./brain.ts";
import { SessionEventView, SessionTokensView, sessionView } from "./session.ts";

/** Whether members can post to the supervisor, and why not. */
export const ConversationStatusView = Schema.Struct({
  state: Schema.Literals(["ready", "setup-required"]),
  /** What to set up before the supervisor takes messages, or null when it is ready. */
  reason: Schema.NullOr(Schema.String),
  /**
   * Where the supervisor runs: `host`, on the orchestrator host as local attempts run, or
   * `container`, in the read-only supervisor sandbox; null before usine opens.
   */
  placement: Schema.NullOr(SupervisorPlacementKind),
  /**
   * The harness tools that turns keep there: `all` on `host`, as a local attempt's session has
   * them, or `read` in the `container`; null before usine opens.
   */
  tools: Schema.NullOr(SupervisorTools),
  /**
   * Why the caller can't post to the supervisor where it runs, such as a member who isn't an
   * instance admin on `host`; null when they can, and before usine opens.
   */
  refusal: Schema.NullOr(Schema.String),
}).annotate({ title: "Supervisor status" });

const hasAttachments = Schema.is(
  Schema.Struct({ text: Schema.String, attachments: Schema.Array(Schema.Json) }),
);

/**
 * Where a member asks a conversation's turns to run: on the instance, or on one of their own
 * computers, with the harness and model that they chose there.
 */
export const PlacePayload = Schema.Union([
  InstancePlace,
  Schema.TaggedStruct("Computer", { computer: ComputerId, brain: BrainRecord }),
]).annotate({ title: "Place" });

/** A member message. `format` and `reply.format` default to `markdown`. */
export const MessagePayload = Schema.Struct({
  body: MessageBody.check(
    Schema.makeFilter((body) => !hasAttachments(body) || isAttachedMessage(body), {
      message: "Invalid attachment references or attachments exceed the message limit.",
    }),
  ),
  format: MessageFormat.pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultFormat))),
  /** The format that the member asks the answer to use; the caller validates the answer. */
  reply: Schema.Struct({ format: MessageFormat }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({ format: defaultFormat })),
  ),
  /**
   * Where this message's turn and the conversation's later ones run. Without it, they keep the
   * conversation's place, which starts as the instance.
   */
  place: Schema.optionalKey(PlacePayload),
}).annotate({ title: "Message" });

export const StartConversationPayload = Schema.Struct({
  scope: AccessScope,
  /** What the conversation is about; usine stores `kind` and `reference` without reading them. */
  anchor: Schema.optionalKey(Schema.Struct({ kind: AnchorKind, reference: AnchorReference })),
  /** Defaults to the first line of the message. */
  title: Schema.optionalKey(ConversationTitle),
  message: MessagePayload,
  /** First-message uploads are stored in the same transaction as the conversation. */
  uploads: Schema.Array(AttachmentUpload)
    .check(
      Schema.isMaxLength(MAX_ATTACHMENTS),
      Schema.makeFilter(
        (files) =>
          files.reduce((total, file) => total + file.data.byteLength, 0) <= MAX_ATTACHMENT_BYTES,
      ),
    )
    .pipe(Schema.optionalKey),
}).annotate({ title: "New conversation" });

/** The view of the usage that an ended turn saved. */
const usage = Schema.OptionFromNullOr(SessionTokensView);

/** The state of an ended turn, whose saved session has no folders when a member's computer has it. */
const SucceededView = Schema.Struct({
  ...Succeeded.fields,
  usage,
  session: Schema.Struct({
    ...HarnessSession.fields,
    cwd: Schema.optionalKey(HarnessSession.fields.cwd),
  }),
});

const TurnStateView = Schema.Union([
  Queued,
  Waiting,
  Running,
  SucceededView,
  Schema.Struct({ ...Failed.fields, usage }),
  Schema.Struct({ ...Canceled.fields, usage }),
]);

/** Returns the view of `state`. */
export const turnStateView = (state: TurnState): typeof TurnStateView.Type =>
  state._tag === "Succeeded" || state._tag === "Failed" || state._tag === "Canceled"
    ? {
        ...state,
        usage: Option.map(state.usage, (event) => ({
          ...event,
          session: sessionView(event.session),
        })),
      }
    : state;

/** Where a turn runs, with the view of the brain that its member chose for their computer. */
export const PlaceView = Schema.Union([
  InstancePlace,
  Schema.Struct({ ...ComputerPlace.fields, brain: BrainView }),
]);
export type PlaceView = typeof PlaceView.Type;

/** Returns the view of `place`. */
export const placeView = (place: Place): PlaceView =>
  place._tag === "Instance" ? place : { ...place, brain: brainView(place.brain) };

/** A turn as the API shows it: who posted the message, but nothing about their credential. */
export const TurnView = Schema.Struct({
  id: TurnId,
  conversation: ConversationId,
  member: TurnMember,
  message: MessageSequence,
  reply: MessageFormat,
  queuedAt: Schema.DateTimeUtc,
  /** Where the turn runs. Only turns of a computer's own member run on it. */
  place: PlaceView,
  /** Where the turn ran and with whose sign-in, or null before it starts. */
  ranOn: Schema.NullOr(RanOn),
  state: TurnStateView,
  /**
   * What a client shows above the turn, such as that the supervisor started a new session and
   * whether it got the earlier messages again; null for most turns.
   */
  notice: Schema.NullOr(CatalogMessage),
}).annotate({ title: "Turn" });

/** A conversation's own data, with the view of its place. */
const ConversationFields = Schema.Struct({ ...Conversation.fields, place: PlaceView });

/** Returns the view of `conversation`. */
export const conversationFieldsView = (
  conversation: Conversation,
): typeof ConversationFields.Type => ({ ...conversation, place: placeView(conversation.place) });

/** The most characters of a conversation's last message that the list shows. */
export const PREVIEW_LENGTH = 140;

export const ConversationSummaryView = Schema.Struct({
  conversation: ConversationFields,
  /** The latest turn in message order, or null before the first. */
  lastTurn: Schema.NullOr(TurnView),
  /** Whether a turn runs now. `lastTurn` can be a later one that waits behind it. */
  running: Schema.Boolean,
  /** The sequence of the latest message. Marking the conversation read through it clears `unread`. */
  lastMessage: MessageSequence,
  /** When the latest message, turn start, or turn end happened. */
  lastActivity: Schema.DateTimeUtc,
  /** The latest message as one line of plain text, at most 140 characters. */
  preview: Schema.String,
  /**
   * Whether the calling member has unread activity: a message from someone else, or a failed
   * turn, after their read marker. Null for a credential without a member.
   */
  unread: Schema.NullOr(Schema.Boolean),
  /**
   * Whether the conversation is archived for the calling member: they archived it, and no message
   * or failed turn came after. Null for a credential without a member.
   */
  archived: Schema.NullOr(Schema.Boolean),
}).annotate({ title: "Conversation summary" });

export const ConversationsView = Schema.Struct({
  conversations: Schema.Array(ConversationSummaryView),
}).annotate({ title: "Conversations" });

export const MarkReadPayload = Schema.Struct({
  /** The last message that the member has read. A later sequence marks the last message read. */
  through: MessageSequence,
}).annotate({ title: "Mark read" });

export const ReadMarkerView = Schema.Struct({
  conversation: ConversationId,
  /** The last message that the member has read. */
  through: MessageSequence,
  readAt: Schema.DateTimeUtc,
}).annotate({ title: "Read marker" });

export const ConversationArchiveView = Schema.Struct({
  conversation: ConversationId,
  /** The latest message when the member archived the conversation. */
  through: MessageSequence,
  at: Schema.DateTimeUtc,
}).annotate({ title: "Conversation archive" });

/** A permission request as the API shows it, without the credentials of the members. */
export const PermissionRequestView = Schema.Struct({
  id: PermissionRequestId,
  conversation: ConversationId,
  turn: TurnId,
  /**
   * The harness's ID of the tool call: the `callId` of the turn's `ToolStarted` and `ToolFinished`
   * events of the call. Null when the harness gave none.
   */
  toolCall: Schema.NullOr(Schema.String),
  operation: OperationName,
  /** The operation's summary, such as `Retry a failed run`. */
  summary: Schema.String,
  /** The tool arguments: path and query parameters by name, and `body`. */
  arguments: Schema.Record(Schema.String, Schema.Json),
  target: CallTarget,
  /** The project of the target, or null for an operation outside a project. */
  project: Schema.NullOr(ProjectId),
  /** The permission that answering needs on the call's scope. */
  permission: WritePermission,
  /** Whether `always` is an answer: only a call in a project can have a standing grant. */
  grantable: Schema.Boolean,
  requestedAt: Schema.DateTimeUtc,
  state: RequestState,
  /** The turn that reported the outcome to the supervisor, or null. */
  reportedIn: Schema.NullOr(TurnId),
  /** Whether the caller can answer the request now. */
  answerable: Schema.Boolean,
}).annotate({ title: "Permission request" });

export const ConversationView = Schema.Struct({
  conversation: ConversationFields,
  messages: Schema.Array(Message),
  turns: Schema.Array(TurnView),
  /** The permission requests of the conversation's turns, oldest first. */
  requests: Schema.Array(PermissionRequestView),
}).annotate({ title: "Conversation with messages, turns, and permission requests" });

export const AnswerPayload = Schema.Struct({
  /** `once` runs the call, `always` also stores a standing grant, and `deny` runs nothing. */
  answer: Answer,
}).annotate({ title: "Answer" });

/** A standing grant as the API shows it, without the credential of its member. */
export const StandingGrantView = Schema.Struct({
  id: StandingGrantId,
  operation: OperationName,
  /** The operation's summary, such as `Retry a failed run`. */
  summary: Schema.String,
  project: ProjectId,
  /** The member who allowed it. */
  member: TurnMember,
  /** The request whose answer created it. */
  request: PermissionRequestId,
  createdAt: Schema.DateTimeUtc,
  /** When a call last ran under it, or null. */
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Who revoked it and when, or null. */
  revoked: Schema.NullOr(GrantRevocation),
  /** Whether it applies now: it isn't revoked, and its member's access permits its operation. */
  applies: Schema.Boolean,
  /** Whether the caller can revoke it. */
  revocable: Schema.Boolean,
}).annotate({ title: "Standing grant" });

export const StandingGrantsView = Schema.Struct({
  grants: Schema.Array(StandingGrantView),
}).annotate({ title: "Standing grants" });

/** The most allowed calls that one read returns. */
export const ACTIONS_PAGE = 100;

export const SupervisorActionsView = Schema.Struct({
  /** The calls that members allowed or standing grants covered, latest answer first. */
  actions: Schema.Array(PermissionRequestView),
}).annotate({ title: "Supervisor actions" });

export const PostedView = Schema.Struct({
  message: MemberMessage,
  turn: TurnView,
}).annotate({ title: "Posted message" });

/** The most events that one read returns. */
export const EVENTS_PAGE = 200;

/** An event of a turn, with the view of its session. */
export const TurnEventView = Schema.Struct({
  ...TurnEvent.fields,
  event: SessionEventView,
}).annotate({ title: "Turn event" });
export type TurnEventView = typeof TurnEventView.Type;

export const ConversationEventsView = Schema.Struct({
  events: Schema.Array(TurnEventView),
  /** The cursor for the next read: the last returned sequence, or the requested one. */
  next: Schema.Union([EventSequence, Schema.Literal(0)]),
}).annotate({ title: "Turn events" });
