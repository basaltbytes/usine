import { type Brand, DateTime, Effect, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { AccessScope, GitHubUserId, PermissionGrant, permits, TokenId } from "./access.ts";
import {
  type AgentSessionEvent,
  AgentSessionEvent as AgentSessionEventSchema,
  HarnessSession,
  SessionTokensUpdated,
} from "./agent/session.ts";
import {
  ComputerId,
  ComputerName,
  instancePlace,
  Place,
  RanOn,
  ranOnField,
  type SignInLabel,
} from "./computer.ts";
import { OperatorLogin } from "./operator.ts";
import { CommitSha, RepositoryName } from "./repository.ts";

/** The ID of a conversation with the supervisor. */
export const ConversationId = Schema.NonEmptyString.pipe(Schema.brand("ConversationId"));
export type ConversationId = typeof ConversationId.Type;

/** The ID of one turn of a conversation. */
export const TurnId = Schema.NonEmptyString.pipe(Schema.brand("TurnId"));
export type TurnId = typeof TurnId.Type;

/** The 1-based position of a message in its conversation. */
export const MessageSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("MessageSequence"),
);
export type MessageSequence = typeof MessageSequence.Type;

/** The 1-based position of a turn event in its conversation, across turns. */
export const EventSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("EventSequence"),
);
export type EventSequence = typeof EventSequence.Type;

/** A conversation's title, at most 200 characters. */
export const ConversationTitle = Schema.NonEmptyString.check(Schema.isMaxLength(200)).pipe(
  Schema.brand("ConversationTitle"),
);
export type ConversationTitle = typeof ConversationTitle.Type;

/** What an anchor points at, such as a walkthrough passage. usine stores it without reading it. */
export const AnchorKind = Schema.NonEmptyString.check(Schema.isMaxLength(100)).pipe(
  Schema.brand("AnchorKind"),
);
export type AnchorKind = typeof AnchorKind.Type;

/** The anchored thing within its kind. usine stores it without reading it. */
export const AnchorReference = Schema.NonEmptyString.check(Schema.isMaxLength(2000)).pipe(
  Schema.brand("AnchorReference"),
);
export type AnchorReference = typeof AnchorReference.Type;

/** The lowercase hex SHA-256 of the JSON array `[kind, reference]`. */
export const AnchorKey = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u, { message: "Expected a lowercase hex SHA-256" }),
).pipe(Schema.brand("AnchorKey"));
export type AnchorKey = typeof AnchorKey.Type;

// Encoding a JSON value to text can't fail.
const jsonText = (value: Schema.Json) =>
  Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(value).pipe(Effect.orDie);

/** What a conversation is about, such as a walkthrough passage, looked up by `key`. */
export class Anchor extends Schema.Class<Anchor, Brand.Brand<"@usine/core/conversation/Anchor">>(
  "Conversation/Anchor",
)({
  kind: AnchorKind,
  reference: AnchorReference,
  key: AnchorKey,
}) {}

/** Returns the anchor of `reference` in `kind`, with its key. */
export const anchorOf = Effect.fn("Conversation.anchorOf")(function* (
  kind: AnchorKind,
  reference: AnchorReference,
) {
  const digests = yield* Digest.Digest;
  const text = yield* jsonText([kind, reference]);
  const digest = yield* digests.digest(Digest.sha256, new TextEncoder().encode(text));
  return Anchor.make({ kind, reference, key: AnchorKey.make(Hex.encode(digest)) });
});

/** How a message body is written, such as `markdown`. usine stores it without reading it. */
export const MessageFormat = Schema.NonEmptyString.check(Schema.isMaxLength(100)).pipe(
  Schema.brand("MessageFormat"),
);
export type MessageFormat = typeof MessageFormat.Type;

/** The format of a member message or reply that names none. */
export const defaultFormat = MessageFormat.make("markdown");

/** The total bytes of the files in one message, before base64 encoding. */
export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const MAX_ATTACHMENTS = 8;

export const AttachmentId = Schema.String.check(Schema.isUUID(4)).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. isUUID validates the ID.
  Schema.brand("AttachmentId"),
);
export type AttachmentId = typeof AttachmentId.Type;

const fileMetadata = {
  name: Schema.NonEmptyString.check(Schema.isMaxLength(255)),
  mediaType: Schema.NonEmptyString.check(Schema.isMaxLength(255)),
};
const fileData = Schema.Uint8ArrayFromBase64.check(Schema.isMaxLength(MAX_ATTACHMENT_BYTES));

export const AttachmentUpload = Schema.Struct({ ...fileMetadata, data: fileData });
export type AttachmentUpload = typeof AttachmentUpload.Type;

/** The metadata kept in a message. The bytes are stored separately in the same conversation. */
export const Attachment = Schema.Struct({
  id: AttachmentId,
  ...fileMetadata,
  size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_ATTACHMENT_BYTES })),
});
export type Attachment = typeof Attachment.Type;

export const StoredAttachment = Schema.Struct({ reference: Attachment, data: fileData });
export type StoredAttachment = typeof StoredAttachment.Type;

/** Accepts files with distinct IDs that together are no larger than one message can have. */
const fitOneMessage = Schema.makeFilter(
  (files: ReadonlyArray<Attachment>) =>
    new Set(files.map(({ id }) => id)).size === files.length &&
    files.reduce((total, file) => total + file.size, 0) <= MAX_ATTACHMENT_BYTES,
);

/** The files of one message, which can have none. */
export const MessageAttachments = Schema.Array(Attachment).check(
  Schema.isMaxLength(MAX_ATTACHMENTS),
  fitOneMessage,
);

export const AttachedMessage = Schema.Struct({
  text: Schema.String,
  attachments: Schema.NonEmptyArray(Attachment).check(
    Schema.isMaxLength(MAX_ATTACHMENTS),
    fitOneMessage,
  ),
});
export const isAttachedMessage = Schema.is(AttachedMessage);

export const makeAttachedMessage = (text: string, attachments: ReadonlyArray<Attachment>) =>
  Schema.decodeUnknownEffect(AttachedMessage)({ text, attachments });

export const attachedMessageText = (
  text: string,
  attachments: ReadonlyArray<Pick<Attachment, "name">>,
) => (text.trim() === "" ? attachments.map(({ name }) => name).join(", ") : text);

export const isAttachmentImage = Schema.is(
  Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
);

/** A message's content: any JSON value except an empty string. */
export const MessageBody = Schema.Json.check(
  Schema.makeFilter((body) => body !== "", { message: "Expected a non-empty message body" }),
).pipe(Schema.brand("MessageBody"));
export type MessageBody = typeof MessageBody.Type;

const isText = Schema.is(Schema.String);

/** The text of a message, or its JSON representation for other structured bodies. */
export const bodyText = (body: MessageBody): Effect.Effect<string> => {
  if (isText(body)) return Effect.succeed(body);
  if (isAttachedMessage(body))
    return Effect.succeed(attachedMessageText(body.text, body.attachments));
  return jsonText(body);
};

/** Where turns run; a record from before places ran on the instance. */
const placeField = Place.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed({ _tag: "Instance" as const })),
  Schema.withConstructorDefault(Effect.succeed(instancePlace)),
);

/** A conversation with the supervisor, readable by every member who can read its scope. */
export class Conversation extends Schema.Class<
  Conversation,
  Brand.Brand<"@usine/core/conversation/Conversation">
>("Conversation/Conversation")({
  id: ConversationId,
  title: ConversationTitle,
  /** The instance, or the project whose members read the conversation and whose context it uses. */
  scope: AccessScope,
  anchor: Schema.OptionFromNullOr(Anchor),
  createdBy: OperatorLogin,
  createdAt: Schema.DateTimeUtc,
  /** Where the conversation's next turns run, as the latest member who set it chose. */
  place: placeField,
}) {}

/** The member who posted a message, and whose access the turn that answers it runs with. */
export class TurnMember extends Schema.Class<
  TurnMember,
  Brand.Brand<"@usine/core/conversation/TurnMember">
>("Conversation/TurnMember")({
  id: GitHubUserId,
  login: OperatorLogin,
}) {}

/** A message posted with a device token, which the turn's access depends on. */
export class PostedWithToken extends Schema.TaggedClass<
  PostedWithToken,
  Brand.Brand<"@usine/core/conversation/PostedWithToken">
>("PostingCredential/PostedWithToken")("PostedWithToken", {
  /** The token's ID; the token's secret is never stored. */
  tokenId: TokenId,
}) {}

/** A message posted from a browser session, which ends without affecting the turn. */
export class PostedWithSession extends Schema.TaggedClass<
  PostedWithSession,
  Brand.Brand<"@usine/core/conversation/PostedWithSession">
>("PostingCredential/PostedWithSession")("PostedWithSession", {}) {}

/**
 * What identifies the credential that a member posted a message or answered a permission request
 * with. Access is recomputed from it, and from the member's current grants, each time it is used,
 * so a revoked token ends that access. It stays on the server: API views leave it out.
 */
export const PostingCredential = Schema.Union([PostedWithToken, PostedWithSession]);
export type PostingCredential = typeof PostingCredential.Type;

/**
 * Returns the grants of a turn in `scope` for a posting credential with `grants`: `read` on the
 * scope if `grants` permit it, and nothing else. A turn is read-only, and reads nothing that the
 * conversation's readers can't read.
 */
export const turnGrants = (
  scope: AccessScope,
  grants: ReadonlyArray<PermissionGrant>,
): ReadonlyArray<PermissionGrant> =>
  permits(grants, "read", scope) ? [PermissionGrant.make({ permission: "read", scope })] : [];

const messageFields = {
  conversation: ConversationId,
  sequence: MessageSequence,
  /** The turn that the message queued, or that answered it. */
  turn: TurnId,
  format: MessageFormat,
  body: MessageBody,
  createdAt: Schema.DateTimeUtc,
};

/** A message that a member posted. */
export class MemberMessage extends Schema.Class<
  MemberMessage,
  Brand.Brand<"@usine/core/conversation/MemberMessage">
>("Conversation/MemberMessage")({
  ...messageFields,
  role: Schema.Literal("member"),
  author: OperatorLogin,
  automatic: Schema.optional(Schema.Literal(true)),
}) {}

/** A repository whose source a turn read, at the commit it read. */
export class TurnSource extends Schema.Class<
  TurnSource,
  Brand.Brand<"@usine/core/conversation/TurnSource">
>("Conversation/TurnSource")({
  repository: RepositoryName,
  revision: CommitSha,
}) {}

/**
 * The sources of a turn; empty for a turn that mounted none and for an answer stored before
 * answers kept them.
 */
const turnSources = Schema.Array(TurnSource).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/** The supervisor's answer to a member message. */
export class SupervisorMessage extends Schema.Class<
  SupervisorMessage,
  Brand.Brand<"@usine/core/conversation/SupervisorMessage">
>("Conversation/SupervisorMessage")({
  ...messageFields,
  role: Schema.Literal("supervisor"),
  /** The source that the turn read, which the answer's source lines refer to. */
  sources: turnSources,
}) {}

/**
 * A message that usine posts when every permission request of a turn has an answer. The turn that
 * it queues reports the outcomes of those requests to the supervisor.
 */
export class OutcomesMessage extends Schema.Class<
  OutcomesMessage,
  Brand.Brand<"@usine/core/conversation/OutcomesMessage">
>("Conversation/OutcomesMessage")({
  ...messageFields,
  role: Schema.Literal("usine"),
  /** The turn whose permission requests have the outcomes. */
  reports: TurnId,
}) {}

export const Message = Schema.Union([MemberMessage, SupervisorMessage, OutcomesMessage]);
export type Message = typeof Message.Type;

/**
 * How many times a stop of the orchestrator cut the turn while it ran, absent when none did. The
 * turn then runs again from its message.
 */
const cuts = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.optionalKey);

/** A turn that waits for the conversation's earlier turns to end, or to run again after a stop. */
export class Queued extends Schema.TaggedClass<
  Queued,
  Brand.Brand<"@usine/core/conversation/Queued">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "TurnState/Queued",
)("Queued", { cuts }) {}

/**
 * A turn for a computer that isn't connected, or that already runs as many turns as it can. It holds
 * the conversation's queue until the computer takes it, a member moves the turn to the instance, or a
 * member cancels it.
 */
export class Waiting extends Schema.TaggedClass<
  Waiting,
  Brand.Brand<"@usine/core/conversation/Waiting">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "TurnState/Waiting",
)("Waiting", {
  computer: ComputerId,
  /** The computer's name, for members. */
  name: ComputerName,
  since: Schema.DateTimeUtc,
  /**
   * Whether the computer is connected and already runs as many turns as it can. Absent in records
   * from before usine told the two waits apart.
   */
  full: Schema.optionalKey(Schema.Boolean),
  cuts,
}) {}

/** A turn whose supervisor session is running. */
export class Running extends Schema.TaggedClass<
  Running,
  Brand.Brand<"@usine/core/conversation/Running">
>("TurnState/Running")("Running", {
  startedAt: Schema.DateTimeUtc,
  cuts,
  /** The member who canceled the turn, whose session then still stops. It doesn't run again. */
  canceledBy: OperatorLogin.pipe(Schema.optionalKey),
}) {}

/**
 * The session's cumulative usage across the conversation's turns when the turn ended, or `None`
 * when no turn reported usage.
 */
const usage = Schema.OptionFromNullOr(SessionTokensUpdated);

/** A turn whose supervisor answered. */
export class Succeeded extends Schema.TaggedClass<
  Succeeded,
  Brand.Brand<"@usine/core/conversation/Succeeded">
>("TurnState/Succeeded")("Succeeded", {
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  /** The saved session that the conversation's next turn reopens. */
  session: HarnessSession,
  usage,
}) {}

/**
 * The orchestrator stopped while the turn ran. Only turns that an earlier version stored have it:
 * a turn that a stop cuts runs again.
 */
export class Interrupted extends Schema.TaggedClass<
  Interrupted,
  Brand.Brand<"@usine/core/conversation/Interrupted">
>("TurnFailure/Interrupted")("Interrupted", {}) {}

/** The supervisor couldn't run the turn or returned no answer. */
export class TurnError extends Schema.TaggedClass<
  TurnError,
  Brand.Brand<"@usine/core/conversation/TurnError">
>("TurnFailure/TurnError")("TurnError", {
  message: Schema.NonEmptyString,
}) {}

/** The harness's model provider refused the turn at a usage limit, or had no capacity for it. */
export class LimitReached extends Schema.TaggedClass<
  LimitReached,
  Brand.Brand<"@usine/core/conversation/LimitReached">
>(
  // Stryker disable next-line StringLiteral: The identifier names the class in schema documents, not in its values.
  "TurnFailure/LimitReached",
)("LimitReached", {
  /** The limit, as the harness reported it. */
  message: Schema.NonEmptyString,
  /** When the limit resets, or `None` when the harness reported no time. */
  resetsAt: Schema.OptionFromNullOr(Schema.DateTimeUtc),
}) {}

export const TurnFailure = Schema.Union([Interrupted, TurnError, LimitReached]);
export type TurnFailure = typeof TurnFailure.Type;

/** A turn that ended without an answer. The events it produced stay. */
export class Failed extends Schema.TaggedClass<
  Failed,
  Brand.Brand<"@usine/core/conversation/Failed">
>("TurnState/Failed")("Failed", {
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  failure: TurnFailure,
  usage,
}) {}

/** A turn that a member canceled. The events it produced stay. */
export class Canceled extends Schema.TaggedClass<
  Canceled,
  Brand.Brand<"@usine/core/conversation/Canceled">
>("TurnState/Canceled")("Canceled", {
  /** When the turn started, or `None` for a turn canceled before it started. */
  startedAt: Schema.OptionFromNullOr(Schema.DateTimeUtc),
  endedAt: Schema.DateTimeUtc,
  by: OperatorLogin,
  usage,
}) {}

/**
 * The turn state machine:
 *
 *   queued ──► running ──► succeeded | failed | canceled
 *   queued ──► waiting ──► running
 *   waiting ──► waiting, for another reason
 *   waiting ──► queued, on the instance
 *   running ──► queued, after a stop of the orchestrator cut it, unless a member canceled it
 *   queued | waiting ──► canceled
 *
 * Each transition accepts only a turn in its legal source state.
 */
export const TurnState = Schema.Union([Queued, Waiting, Running, Succeeded, Failed, Canceled]);
export type TurnState = typeof TurnState.Type;

/**
 * What a turn that couldn't reopen the conversation's session did with the earlier messages:
 *
 * - `starting`: the harness hasn't confirmed the new session, so they might not have been sent.
 * - `replayed`: the new session started with them.
 * - `omitted`: the new session started without them, because none fit its first prompt.
 */
export const SessionRestart = Schema.Literals(["starting", "replayed", "omitted"]);
export type SessionRestart = typeof SessionRestart.Type;

const hasStarted = (state: TurnState) =>
  state._tag === "Canceled"
    ? Option.isSome(state.startedAt)
    : state._tag !== "Queued" && state._tag !== "Waiting";

/** One run of the supervisor that answers one member message. */
export class Turn extends Schema.Class<Turn, Brand.Brand<"@usine/core/conversation/Turn">>(
  "Conversation/Turn",
)(
  Schema.Struct({
    id: TurnId,
    conversation: ConversationId,
    member: TurnMember,
    credential: PostingCredential,
    /** The member message that the turn answers. */
    message: MessageSequence,
    /** The format that the member asked the answer to use. */
    reply: MessageFormat,
    queuedAt: Schema.DateTimeUtc,
    /** Where the turn runs, fixed when its message was posted, until a member moves it. */
    place: placeField,
    /** Where the turn ran, once it started. */
    ranOn: ranOnField,
    /** Set when the conversation had earlier messages and the turn had no session to reopen. */
    restarted: Schema.optional(SessionRestart),
    state: TurnState,
  }).check(
    Schema.makeFilter(
      ({ restarted, state }) =>
        restarted === undefined ||
        hasStarted(state) ||
        "A turn that never started can't have a new harness session",
    ),
    Schema.makeFilter(
      ({ restarted, state }) =>
        restarted !== "starting" ||
        state._tag !== "Succeeded" ||
        "A turn that succeeded can't have an unconfirmed harness session",
    ),
  ),
) {}

export type QueuedTurn = Turn & { readonly state: Queued };
export type WaitingTurn = Turn & { readonly state: Waiting };
/** A turn that hasn't started. */
export type PendingTurn = QueuedTurn | WaitingTurn;
export type RunningTurn = Turn & { readonly state: Running };
export type SucceededTurn = Turn & { readonly state: Succeeded };
export type EndedTurn = Turn & { readonly state: Succeeded | Failed | Canceled };

export const isQueued = (turn: Turn): turn is QueuedTurn => turn.state._tag === "Queued";
export const isWaiting = (turn: Turn): turn is WaitingTurn => turn.state._tag === "Waiting";
export const isPending = (turn: Turn): turn is PendingTurn => isQueued(turn) || isWaiting(turn);
export const isRunning = (turn: Turn): turn is RunningTurn => turn.state._tag === "Running";
export const isOpen = (turn: Turn): turn is PendingTurn | RunningTurn =>
  isPending(turn) || isRunning(turn);

type TurnFields = Omit<Parameters<typeof Turn.make>[0], "state">;

// SAFETY: `Turn.make` checks `state` against `TurnState` and keeps the `state` passed in.
const withState = <S extends TurnState>(turn: TurnFields, state: S) =>
  Turn.make({ ...turn, state }) as Turn & { readonly state: S };

const cutsOf = ({ state }: PendingTurn | RunningTurn) =>
  state.cuts === undefined ? {} : { cuts: state.cuts };

export const startTurn = (turn: PendingTurn, at: DateTime.Utc, ranOn: RanOn): RunningTurn =>
  withState(
    { ...turn, ranOn: Option.some(ranOn) },
    Running.make({ startedAt: at, ...cutsOf(turn) }),
  );

/**
 * Returns `turn`, which a stop of the orchestrator cut, queued to run again from its message. Its
 * stored events stay.
 */
export const requeueTurn = (turn: RunningTurn): QueuedTurn => {
  const { restarted: _, ...fields } = turn;
  return withState(
    { ...fields, ranOn: Option.none() },
    Queued.make({ cuts: (turn.state.cuts ?? 0) + 1 }),
  );
};

/** Returns `turn` waiting for its `computer` to connect, or to have a place when it is `full`. */
export const awaitComputer = (
  turn: PendingTurn,
  { computer, name, full }: Pick<WaitingTurn["state"], "computer" | "name"> & { full: boolean },
  at: DateTime.Utc,
): WaitingTurn =>
  withState(
    turn,
    Waiting.make({
      computer,
      name,
      since: isWaiting(turn) ? turn.state.since : at,
      full,
      ...cutsOf(turn),
    }),
  );

/** Returns `turn` queued to run on the instance, as a member asked. */
export const moveToInstance = (turn: WaitingTurn): QueuedTurn =>
  withState({ ...turn, place: instancePlace }, Queued.make(cutsOf(turn)));

/** Records the sign-in that `turn` runs with on its computer. */
export const signInTurn = (turn: RunningTurn, signIn: SignInLabel): RunningTurn => {
  const ranOn = Option.map(turn.ranOn, (ran) =>
    RanOn.make({ ...ran, signIn: Option.some(signIn) }),
  );
  return withState({ ...turn, ranOn }, turn.state);
};

/** Records what `turn` did with the earlier messages in a new harness session. */
export const restartTurn = (turn: RunningTurn, restarted: SessionRestart): RunningTurn =>
  withState({ ...turn, restarted }, turn.state);

/** Records that `by` canceled `turn`, unless another member did first. */
export const requestCancel = (turn: RunningTurn, by: OperatorLogin): RunningTurn =>
  withState(turn, Running.make({ ...turn.state, canceledBy: turn.state.canceledBy ?? by }));

export const succeedTurn = (
  turn: RunningTurn,
  at: DateTime.Utc,
  session: HarnessSession,
  spent: Option.Option<SessionTokensUpdated>,
): SucceededTurn =>
  withState(
    turn,
    Succeeded.make({ startedAt: turn.state.startedAt, endedAt: at, session, usage: spent }),
  );

export const failTurn = (
  turn: RunningTurn,
  at: DateTime.Utc,
  failure: TurnFailure,
  spent: Option.Option<SessionTokensUpdated>,
) =>
  withState(
    turn,
    Failed.make({ startedAt: turn.state.startedAt, endedAt: at, failure, usage: spent }),
  );

export const cancelTurn = (
  turn: PendingTurn | RunningTurn,
  at: DateTime.Utc,
  by: OperatorLogin,
  spent: Option.Option<SessionTokensUpdated>,
) =>
  withState(
    turn,
    Canceled.make({
      startedAt: isRunning(turn) ? Option.some(turn.state.startedAt) : Option.none(),
      endedAt: at,
      by,
      usage: spent,
    }),
  );

/**
 * Whether `to` can replace `stored` for a writer that read the turn as `from`: the turn is still in
 * that state and, when it runs, in the same run, which its cuts number. A run that a member
 * canceled can't be queued again, or end as canceled by another member.
 */
export const canReplace = (stored: Turn, from: Turn, to: Turn): boolean => {
  if (!isRunning(stored) || !isRunning(from)) return stored.state._tag === from.state._tag;
  if ((stored.state.cuts ?? 0) !== (from.state.cuts ?? 0)) return false;
  const { canceledBy } = stored.state;
  if (canceledBy === undefined) return true;
  return to.state._tag === "Canceled" ? to.state.by === canceledBy : !isPending(to);
};

/**
 * Returns `next` with the cancellation of `stored`, which a write that began earlier lacks: a turn
 * that runs keeps it, and an answer or a failure becomes the canceled end.
 */
export const keepCancel = (stored: Turn, next: Turn): Turn => {
  if (!isRunning(stored) || stored.state.canceledBy === undefined) return next;
  const { canceledBy } = stored.state;
  if (isRunning(next)) return requestCancel(next, canceledBy);
  const { state } = next;
  return state._tag === "Succeeded" || state._tag === "Failed"
    ? cancelTurn(withState(next, stored.state), state.endedAt, canceledBy, state.usage)
    : next;
};

/**
 * Returns where a turn of `member` runs in a conversation at `place`: on the computer only when it
 * is that member's, and on the instance otherwise, so nobody's turn uses another member's computer
 * or sign-in.
 */
export const turnPlace = (place: Place, member: GitHubUserId): Place =>
  // Stryker disable next-line ConditionalExpression: The tag check only narrows the type. The instance has no member to match.
  place._tag === "Computer" && place.member === member ? place : instancePlace;

/** What a member posts: one message, and the turn that answers it. */
export class MemberPost extends Schema.Class<
  MemberPost,
  Brand.Brand<"@usine/core/conversation/MemberPost">
>("Conversation/MemberPost")({
  conversation: ConversationId,
  turn: TurnId,
  member: TurnMember,
  credential: PostingCredential,
  automatic: Schema.optional(Schema.Literal(true)),
  format: MessageFormat,
  body: MessageBody,
  reply: MessageFormat,
  at: Schema.DateTimeUtc,
  /** The place that the member sets for the conversation, or `None` to keep the current one. */
  place: Schema.Option(Place).pipe(Schema.withConstructorDefault(Effect.succeedNone)),
}) {}

/** Returns `conversation` at the place that `post` sets, or unchanged when it sets none. */
export const placed = (conversation: Conversation, post: MemberPost): Conversation =>
  Option.match(post.place, {
    onNone: () => conversation,
    onSome: (place) => Conversation.make({ ...conversation, place }),
  });

/**
 * Returns the message of `post` at `sequence`, and its queued turn, in a conversation at `place`.
 * A turn that no member posted runs on the instance.
 */
export const posted = (
  post: MemberPost,
  sequence: MessageSequence,
  place: Place = instancePlace,
) => ({
  message: MemberMessage.make({
    conversation: post.conversation,
    sequence,
    turn: post.turn,
    format: post.format,
    body: post.body,
    createdAt: post.at,
    role: "member",
    author: post.member.login,
    automatic: post.automatic,
  }),
  turn: withState(
    {
      id: post.turn,
      conversation: post.conversation,
      member: post.member,
      credential: post.credential,
      message: sequence,
      reply: post.reply,
      queuedAt: post.at,
      place: post.automatic === true ? instancePlace : turnPlace(place, post.member.id),
    },
    Queued.make({}),
  ),
});

/**
 * What usine posts when every permission request of the turn `reports` has an answer: the
 * outcomes message, and the turn that reports them. The turn runs with the access of the member
 * and credential that posted the message of `reports`.
 */
export class FollowUpPost extends Schema.Class<
  FollowUpPost,
  Brand.Brand<"@usine/core/conversation/FollowUpPost">
>("Conversation/FollowUpPost")({
  conversation: ConversationId,
  reports: TurnId,
  member: TurnMember,
  credential: PostingCredential,
  /** The place of the turn `reports`, which a later message can't change. */
  place: Place,
  /** The outcomes as Markdown text, for members. */
  body: MessageBody,
  reply: MessageFormat,
  at: Schema.DateTimeUtc,
}) {}

/** The ID of the turn that reports the outcomes of the permission requests of `turn`. */
export const followUpOf = (turn: TurnId) => TurnId.make(`${turn}:outcomes`);

/** Returns the outcomes message of `post` at `sequence`, and its queued turn. */
export const followedUp = (post: FollowUpPost, sequence: MessageSequence) => {
  const turn = followUpOf(post.reports);
  return {
    message: OutcomesMessage.make({
      conversation: post.conversation,
      sequence,
      turn,
      format: defaultFormat,
      body: post.body,
      createdAt: post.at,
      role: "usine",
      reports: post.reports,
    }),
    turn: withState(
      {
        id: turn,
        conversation: post.conversation,
        member: post.member,
        credential: post.credential,
        message: sequence,
        reply: post.reply,
        queuedAt: post.at,
        place: turnPlace(post.place, post.member.id),
      },
      Queued.make({}),
    ),
  };
};

/** The supervisor's answer to a turn, before the store gives it a sequence. */
export class Reply extends Schema.Class<Reply, Brand.Brand<"@usine/core/conversation/Reply">>(
  "Conversation/Reply",
)({
  body: MessageBody,
  at: Schema.DateTimeUtc,
  /** The source that the turn read. */
  sources: turnSources,
}) {}

/** Returns the supervisor message of `reply` to `turn` at `sequence`. */
export const replied = (turn: Turn, reply: Reply, sequence: MessageSequence) =>
  SupervisorMessage.make({
    conversation: turn.conversation,
    sequence,
    turn: turn.id,
    format: turn.reply,
    body: reply.body,
    createdAt: reply.at,
    role: "supervisor",
    sources: reply.sources,
  });

/** One session event of a turn, at its position in the conversation. */
export class TurnEvent extends Schema.Class<
  TurnEvent,
  Brand.Brand<"@usine/core/conversation/TurnEvent">
>("Conversation/TurnEvent")({
  conversation: ConversationId,
  sequence: EventSequence,
  turn: TurnId,
  event: AgentSessionEventSchema,
}) {}

/** Returns the events of `turn` from `first` on, numbered in order. */
export const numbered = (
  turn: Turn,
  events: ReadonlyArray<AgentSessionEvent>,
  first: EventSequence,
): ReadonlyArray<TurnEvent> =>
  events.map((event, index) =>
    TurnEvent.make({
      conversation: turn.conversation,
      sequence: EventSequence.make(first + index),
      turn: turn.id,
      event,
    }),
  );

/** Where a conversation's next turn continues: the session to reopen and the usage so far. */
export interface ResumePoint {
  readonly session: Option.Option<HarnessSession>;
  readonly usage: Option.Option<SessionTokensUpdated>;
}

/**
 * Returns where `next`, the turn after `turns` in message order, continues: the session that the
 * last succeeded turn saved, if it is at the place and harness of `next`, and the usage of the last ended
 * turn that reported one.
 */
export const resumePoint = (
  turns: ReadonlyArray<Turn>,
  next: Pick<Turn, "place" | "member">,
): ResumePoint => {
  let session = Option.none<HarnessSession>();
  let spent = Option.none<SessionTokensUpdated>();
  // A computer's ID is unique only within its member's computers, and a member can change the
  // harness that runs there.
  const isAtPlace = (saved: HarnessSession, { member, place }: Turn) =>
    Option.match(saved.computer, {
      onNone: () => next.place._tag === "Instance",
      onSome: (computer) =>
        // Stryker disable next-line ConditionalExpression: The tag check only narrows the type. The instance has no computer to match.
        next.place._tag === "Computer" &&
        next.place.computer === computer &&
        member.id === next.member.id &&
        // Stryker disable next-line ConditionalExpression: The tag check only narrows the type. A session names a computer only when its turn ran on one.
        place._tag === "Computer" &&
        place.brain.harness === next.place.brain.harness,
    });
  for (const turn of turns) {
    const { state } = turn;
    if (state._tag === "Succeeded")
      session = Option.liftPredicate(state.session, (saved) => isAtPlace(saved, turn));
    if (state._tag === "Succeeded" || state._tag === "Failed" || state._tag === "Canceled")
      spent = Option.orElse(state.usage, () => spent);
  }
  return { session, usage: spent };
};
