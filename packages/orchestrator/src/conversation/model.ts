import { GitHubUserId } from "@usine/core/access";
import {
  Conversation,
  ConversationId,
  MemberMessage,
  Message,
  MessageSequence,
  Turn,
} from "@usine/core/conversation";
import { type Brand, DateTime, Option, Schema } from "effect";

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

/** A conversation with its latest turn and latest message, in message order. */
export class ConversationSummary extends Schema.Class<
  ConversationSummary,
  Brand.Brand<"@usine/orchestrator/conversation/model/ConversationSummary">
>("@usine/orchestrator/ConversationSummary")({
  conversation: Conversation,
  lastTurn: Schema.Option(Turn),
  lastMessage: Schema.Option(Message),
  /** Whether the conversation is unread for the reader that the list was for, if any. */
  unread: Schema.Option(Schema.Boolean),
}) {}

/** The time of the latest message, turn start, or turn end of `summary`'s conversation. */
export const lastActivity = ({ conversation, lastTurn, lastMessage }: ConversationSummary) => {
  const times = [
    conversation.createdAt,
    ...Option.toArray(Option.map(lastMessage, ({ createdAt }) => createdAt)),
    ...Option.toArray(
      Option.map(lastTurn, ({ queuedAt, state }) => {
        switch (state._tag) {
          case "Queued":
            return queuedAt;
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
      !(message.role === "member" && own.has(message.turn)),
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

/** A member message and the turn that it queued. */
export class Posted extends Schema.Class<
  Posted,
  Brand.Brand<"@usine/orchestrator/conversation/model/Posted">
>("@usine/orchestrator/Posted")({
  message: MemberMessage,
  turn: Turn,
}) {}
