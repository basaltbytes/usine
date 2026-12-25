import { GitHubUserId } from "@usine/core/access";
import { ComputerId, ComputerName } from "@usine/core/computer";
import {
  Conversation,
  ConversationId,
  MemberMessage,
  Message,
  MessageSequence,
  Turn,
  TurnId,
} from "@usine/core/conversation";
import { type Brand, DateTime, Option, Schema } from "effect";

export class InvalidAttachment extends Schema.TaggedError<
  InvalidAttachment,
  Brand.Brand<"@usine/orchestrator/conversation/model/InvalidAttachment">
>("@usine/orchestrator/InvalidAttachment")("InvalidAttachment", {
  message: Schema.NonEmptyString,
}) {}

/** A conversation with its messages and turns, both in message order. */
export class ConversationRecord extends Schema.Class<
  ConversationRecord,
  Brand.Brand<"@usine/orchestrator/conversation/model/ConversationRecord">
>("@usine/orchestrator/ConversationRecord")({
  conversation: Conversation,
  messages: Schema.Array(Message),
  turns: Schema.Array(Turn),
}) {}

/** How far a member has read a conversation: through a message, as of a time. */
export class ReadMarker extends Schema.Class<
  ReadMarker,
  Brand.Brand<"@usine/orchestrator/conversation/model/ReadMarker">
>("@usine/orchestrator/ReadMarker")({
  conversation: ConversationId,
  member: GitHubUserId,
  through: MessageSequence,
  at: Schema.DateTimeUtc,
}) {}

/** A member's archive of a conversation: through its latest message, as of a time. */
export class ConversationArchive extends Schema.Class<
  ConversationArchive,
  Brand.Brand<"@usine/orchestrator/conversation/model/ConversationArchive">
>("@usine/orchestrator/ConversationArchive")({
  conversation: ConversationId,
  member: GitHubUserId,
  through: MessageSequence,
  at: Schema.DateTimeUtc,
}) {}

/** A conversation with its latest turn and latest message, in message order. */
export class ConversationSummary extends Schema.Class<
  ConversationSummary,
  Brand.Brand<"@usine/orchestrator/conversation/model/ConversationSummary">
>("@usine/orchestrator/ConversationSummary")({
  conversation: Conversation,
  lastTurn: Schema.Option(Turn),
  /** Whether a turn runs now, which later ones can wait behind. */
  running: Schema.Boolean,
  lastMessage: Schema.Option(Message),
  /** Whether the conversation is unread for the reader that the list was for, if any. */
  unread: Schema.Option(Schema.Boolean),
  /** Whether the conversation is archived for the reader that the list was for, if any. */
  archived: Schema.Option(Schema.Boolean),
}) {}

/** The time of the latest message, turn wait, turn start, or turn end of `summary`'s conversation. */
export const lastActivity = ({ conversation, lastTurn, lastMessage }: ConversationSummary) => {
  const times = [
    conversation.createdAt,
    ...Option.toArray(Option.map(lastMessage, ({ createdAt }) => createdAt)),
    ...Option.toArray(
      Option.map(lastTurn, ({ queuedAt, state }) => {
        switch (state._tag) {
          case "Queued":
            return queuedAt;
          case "Waiting":
            return state.since;
          case "Running":
            return state.startedAt;
          default:
            return state.endedAt;
        }
      }),
    ),
  ];
  return times.reduce((latest, time) => DateTime.max(latest, time));
};

/**
 * Returns whether `member` has unread activity in a conversation with `messages` and `turns`: a
 * member or supervisor message after `marker` that someone else posted, or a turn that failed
 * after `marker`. Without a marker, every such message by someone else and every failed turn
 * counts. The outcomes messages that usine posts don't count.
 */
export const isUnread = (
  member: GitHubUserId,
  messages: ReadonlyArray<Message>,
  turns: ReadonlyArray<Turn>,
  marker: Option.Option<ReadMarker>,
): boolean => {
  const through = Option.match(marker, { onNone: () => 0, onSome: ({ through }) => through });
  const own = new Set(turns.filter((turn) => turn.member.id === member).map(({ id }) => id));
  const fromOthers = messages.some(
    (message) =>
      message.sequence > through &&
      message.role !== "usine" &&
      !(message.role === "member" && message.automatic !== true && own.has(message.turn)),
  );
  const failed = turns.some(
    ({ state }) =>
      state._tag === "Failed" &&
      Option.match(marker, {
        onNone: () => true,
        onSome: ({ at }) => DateTime.isGreaterThan(state.endedAt, at),
      }),
  );
  return fromOthers || failed;
};

/**
 * Returns whether `archive` still holds for a conversation with `messages` and `turns`: no message
 * came after it, and no turn failed after it.
 */
export const isArchived = (
  messages: ReadonlyArray<Message>,
  turns: ReadonlyArray<Turn>,
  archive: ConversationArchive,
): boolean =>
  messages.every(({ sequence }) => sequence <= archive.through) &&
  !turns.some(
    ({ state }) => state._tag === "Failed" && DateTime.isGreaterThan(state.endedAt, archive.at),
  );

/** A member message and the turn that it queued. */
export class Posted extends Schema.Class<
  Posted,
  Brand.Brand<"@usine/orchestrator/conversation/model/Posted">
>("@usine/orchestrator/Posted")({
  message: MemberMessage,
  turn: Turn,
}) {}

/** This orchestrator can run supervisor turns. */
export class SupervisorReady extends Schema.TaggedClass<
  SupervisorReady,
  Brand.Brand<"@usine/orchestrator/conversation/model/SupervisorReady">
>("SupervisorStatus/SupervisorReady")("SupervisorReady", {}) {}

/** This orchestrator can't run supervisor turns until `reason` is fixed. */
export class SupervisorSetupRequired extends Schema.TaggedClass<
  SupervisorSetupRequired,
  Brand.Brand<"@usine/orchestrator/conversation/model/SupervisorSetupRequired">
>("SupervisorStatus/SupervisorSetupRequired")("SupervisorSetupRequired", {
  reason: Schema.NonEmptyString,
}) {}

export const SupervisorStatus = Schema.Union([SupervisorReady, SupervisorSetupRequired]);
export type SupervisorStatus = typeof SupervisorStatus.Type;

/** The supervisor can't take a new message on this orchestrator, or from this member. */
export class SupervisorNotReady extends Schema.TaggedError<
  SupervisorNotReady,
  Brand.Brand<"@usine/orchestrator/conversation/model/SupervisorNotReady">
>("@usine/orchestrator/SupervisorNotReady")("SupervisorNotReady", {
  message: Schema.NonEmptyString,
}) {}

/** No turn of the conversation has this ID. */
export class TurnNotFound extends Schema.TaggedError<
  TurnNotFound,
  Brand.Brand<"@usine/orchestrator/conversation/model/TurnNotFound">
>("@usine/orchestrator/TurnNotFound")("TurnNotFound", {
  conversation: ConversationId,
  turn: TurnId,
}) {}

/** Only a turn that waits for a computer can move to the instance. */
export class TurnNotWaiting extends Schema.TaggedError<
  TurnNotWaiting,
  Brand.Brand<"@usine/orchestrator/conversation/model/TurnNotWaiting">
>("@usine/orchestrator/TurnNotWaiting")("TurnNotWaiting", { turn: TurnId }) {}

/** A project scope that the instance doesn't configure. */
export class UnknownProject extends Schema.TaggedError<
  UnknownProject,
  Brand.Brand<"@usine/orchestrator/conversation/model/UnknownProject">
>("@usine/orchestrator/UnknownProject")("UnknownProject", {
  message: Schema.NonEmptyString,
}) {}

/**
 * A message would have a turn run on the poster's computer, and its credential has less access than
 * the poster, whose files the turn can read there.
 */
export class ComputerAccessDenied extends Schema.TaggedError<
  ComputerAccessDenied,
  Brand.Brand<"@usine/orchestrator/conversation/model/ComputerAccessDenied">
>("@usine/orchestrator/ComputerAccessDenied")("ComputerAccessDenied", { computer: ComputerId }) {}

/** A turn's place can't take it now: its member's computer isn't connected. */
export class AwaitsComputer extends Schema.TaggedError<
  AwaitsComputer,
  Brand.Brand<"@usine/orchestrator/conversation/model/AwaitsComputer">
>("@usine/orchestrator/AwaitsComputer")("AwaitsComputer", {
  computer: ComputerId,
  computerName: ComputerName,
  /** Whether the computer is connected, and already runs as many turns as it can. */
  full: Schema.Boolean,
}) {}
