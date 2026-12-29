import { type AccessScope, GitHubUserId } from "@usine/core/access";
import type { AgentSessionEvent } from "@usine/core/agent/session";
import {
  type AnchorKey,
  type AttachmentId,
  type StoredAttachment,
  Conversation,
  ConversationId,
  type EndedTurn,
  type EventSequence,
  type FollowUpPost,
  type MemberPost,
  type PendingTurn,
  type Reply,
  type RunningTurn,
  type SucceededTurn,
  Turn,
  TurnEvent,
  TurnId,
} from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import { type Brand, Context, type DateTime, type Effect, Option, Schema } from "effect";
import {
  type InvalidAttachment,
  type ConversationArchive,
  ConversationRecord,
  ReadMarker,
  ConversationSummary,
  Posted,
} from "./model.ts";
export {
  ConversationArchive,
  ConversationRecord,
  ConversationSummary,
  Posted,
  ReadMarker,
} from "./model.ts";

/** The conversation store couldn't read or write. */
export class ConversationStoreError extends Schema.TaggedError<
  ConversationStoreError,
  Brand.Brand<"@usine/orchestrator/conversation/store/ConversationStoreError">
>("@usine/orchestrator/ConversationStoreError")("ConversationStoreError", {
  operation: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {}

/** No conversation has this ID. */
export class ConversationNotFound extends Schema.TaggedError<
  ConversationNotFound,
  Brand.Brand<"@usine/orchestrator/conversation/store/ConversationNotFound">
>("@usine/orchestrator/ConversationNotFound")("ConversationNotFound", {
  conversation: ConversationId,
}) {}

/**
 * The stored turn is no longer in the state or the run that a write starts from, or a member
 * canceled the run that the write would queue again or end as canceled by another member.
 */
export class TurnConflict extends Schema.TaggedError<
  TurnConflict,
  Brand.Brand<"@usine/orchestrator/conversation/store/TurnConflict">
>("@usine/orchestrator/TurnConflict")("TurnConflict", {
  turn: TurnId,
  expected: Schema.NonEmptyString,
}) {}

/**
 * Stores conversations with the supervisor: their messages, their turns, and the session events
 * of each turn. The store numbers messages and events; every write is atomic.
 */
export class ConversationStore extends Context.Service<
  ConversationStore,
  {
    /**
     * Stores `conversation`, at the place that `post` sets, with its first member message and the
     * turn that it queues.
     */
    readonly create: (
      conversation: Conversation,
      post: MemberPost,
      attachments: ReadonlyArray<StoredAttachment>,
    ) => Effect.Effect<ConversationRecord, ConversationStoreError>;
    readonly upload: (
      conversation: ConversationId,
      file: StoredAttachment,
    ) => Effect.Effect<void, ConversationStoreError | ConversationNotFound | InvalidAttachment>;
    readonly attachment: (
      conversation: ConversationId,
      id: AttachmentId,
    ) => Effect.Effect<Option.Option<StoredAttachment>, ConversationStoreError>;
    /**
     * Appends the outcomes message of `post` and queues the turn that reports them, unless that
     * turn exists. The turn runs at the conversation's place. Returns the queued turn, or `None`
     * when it existed.
     */
    readonly followUp: (
      post: FollowUpPost,
    ) => Effect.Effect<Option.Option<Turn>, ConversationStoreError | ConversationNotFound>;
    /**
     * Appends the member message of `post` to its conversation, at the place that `post` sets, and
     * queues its turn there.
     */
    readonly post: (
      post: MemberPost,
    ) => Effect.Effect<Posted, ConversationStoreError | ConversationNotFound | InvalidAttachment>;
    readonly get: (
      id: ConversationId,
    ) => Effect.Effect<Option.Option<ConversationRecord>, ConversationStoreError>;
    /**
     * The conversations with the anchor `key`, or all with `None`, newest first. With a `reader`,
     * each summary says whether the conversation is unread and whether it is archived for that
     * member.
     */
    readonly list: (
      key: Option.Option<AnchorKey>,
      reader: Option.Option<GitHubUserId>,
    ) => Effect.Effect<ReadonlyArray<ConversationSummary>, ConversationStoreError>;
    /** Counts unread conversations for `member` in the scopes that `canRead` accepts. */
    readonly unreadCount: (
      member: GitHubUserId,
      canRead: (scope: AccessScope) => boolean,
    ) => Effect.Effect<number, ConversationStoreError>;
    /**
     * Stores `marker` unless the member's stored marker is further along, and returns the stored
     * marker. A marker never moves back: neither to an earlier message, nor to an earlier time for
     * the same message.
     */
    readonly markRead: (
      marker: ReadMarker,
    ) => Effect.Effect<ReadMarker, ConversationStoreError | ConversationNotFound>;
    /**
     * Archives `conversation` for `member` through its latest message, in place of an earlier
     * archive, and moves the member's read marker through the same message. The archive holds
     * until a new message or a turn that fails after `at`.
     */
    readonly archive: (
      conversation: ConversationId,
      member: GitHubUserId,
      at: DateTime.Utc,
    ) => Effect.Effect<ConversationArchive, ConversationStoreError | ConversationNotFound>;
    /** Removes the member's archive of `conversation`, if any. */
    readonly unarchive: (
      conversation: ConversationId,
      member: GitHubUserId,
    ) => Effect.Effect<void, ConversationStoreError>;
    /**
     * Replaces the stored `from` with `to`, which must have the same ID, and returns the turn as
     * stored. A cancellation that is stored holds: a turn that stays running keeps it, one that
     * succeeded or failed is stored as canceled, and one that would run again, or end as canceled
     * by another member, is refused with `TurnConflict`. So is a write of a run after which the
     * turn ran again.
     */
    readonly transition: (
      from: PendingTurn | RunningTurn,
      to: PendingTurn | RunningTurn | EndedTurn,
    ) => Effect.Effect<Turn, ConversationStoreError | TurnConflict>;
    /**
     * Records that `by` canceled this run of `turn`, unless another member did first, and returns
     * the stored turn, which still runs.
     */
    readonly cancel: (
      turn: RunningTurn,
      by: OperatorLogin,
    ) => Effect.Effect<RunningTurn, ConversationStoreError | TurnConflict>;
    /**
     * Replaces the stored `from` with the succeeded `to` and appends `reply` in one write. Returns
     * the turn as stored: a turn with a stored cancellation ends as canceled, without the reply.
     */
    readonly answer: (
      from: RunningTurn,
      to: SucceededTurn,
      reply: Reply,
    ) => Effect.Effect<Turn, ConversationStoreError | TurnConflict>;
    /** Appends the session events of `turn`, numbered after the conversation's last event. */
    readonly append: (
      turn: Turn,
      events: ReadonlyArray<AgentSessionEvent>,
    ) => Effect.Effect<ReadonlyArray<TurnEvent>, ConversationStoreError>;
    /** At most `limit` events of `conversation` after `after`, in order. `0` reads from the start. */
    readonly events: (
      conversation: ConversationId,
      after: EventSequence | 0,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<TurnEvent>, ConversationStoreError>;
    /** The queued, waiting, and running turns of every conversation, oldest first. */
    readonly open: Effect.Effect<ReadonlyArray<PendingTurn | RunningTurn>, ConversationStoreError>;
  }
>()("@usine/orchestrator/conversation/store/ConversationStore") {}
