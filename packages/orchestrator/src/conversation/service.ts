import type { SupervisorSources } from "@usine/executor/supervisor";
import type { SupervisorPlacementKind, SupervisorTools } from "@usine/agents/supervisor";
import type { AccessScope, AccessDenied, GitHubUserId } from "@usine/core/access";
import type {
  AnchorKey,
  AnchorKind,
  AnchorReference,
  Attachment,
  AttachmentId,
  AttachmentUpload,
  ConversationId,
  ConversationTitle,
  EventSequence,
  MessageSequence,
  MessageBody,
  MessageFormat,
  PostingCredential,
  StoredAttachment,
  Turn,
  TurnEvent,
  TurnId,
  TurnMember,
} from "@usine/core/conversation";
import type { OperatorLogin } from "@usine/core/operator";
import type {
  Answer,
  PermissionRequest,
  PermissionRequestId,
} from "@usine/core/permission-request";
import { Context, type Effect, type Option } from "effect";
import type { ComputerNotFound } from "../computers/computers.ts";
import type { Actor } from "./permissions/acting.ts";
import type { PlaceRequest } from "./places.ts";
import type {
  NotGrantable,
  PermissionRequestNotFound,
  RequestAnswered,
} from "./permissions/permissions.ts";
import type { PermissionStoreError } from "./permissions/store.ts";
import type { ConversationNotFound, ConversationStoreError, TurnConflict } from "./store.ts";
import type {
  ComputerAccessDenied,
  ConversationArchive,
  ConversationRecord,
  ConversationSummary,
  InvalidAttachment,
  Posted,
  ReadMarker,
  SupervisorNotReady,
  SupervisorStatus,
  TurnNotFound,
  TurnNotWaiting,
  UnknownProject,
} from "./model.ts";

/** The source that supervisor turns read: each repository's default-branch head. */
export class SupervisorSourceTrees extends Context.Service<
  SupervisorSourceTrees,
  SupervisorSources
>()("@usine/orchestrator/conversation/service/SupervisorSourceTrees") {}

/** Where the supervisor runs, the harness tools that its turns keep, and whether a member can ask. */
export interface SupervisorPlacementFacts {
  readonly kind: SupervisorPlacementKind;
  readonly tools: SupervisorTools;
  /** Why the member can't post to the supervisor there, or `None` when they can. */
  readonly refusal: Option.Option<string>;
}

/** Who posts a message: the member, and the credential they post with. */
export interface Poster {
  readonly member: TurnMember;
  readonly credential: PostingCredential;
}

/** A member message, and the format that the member asks the answer to use. */
export interface MessageRequest {
  readonly format: MessageFormat;
  readonly body: MessageBody;
  readonly reply: MessageFormat;
  /** Where the conversation's turns run from this message on; absent keeps its place. */
  readonly place?: PlaceRequest | undefined;
  /** Set for a message that usine posts for a rule. */
  readonly automatic?: true | undefined;
}

/** What a member sends to start a conversation. */
export interface ConversationRequest {
  readonly scope: AccessScope;
  readonly anchor: Option.Option<{
    readonly kind: AnchorKind;
    readonly reference: AnchorReference;
  }>;
  readonly title: Option.Option<ConversationTitle>;
  readonly message: MessageRequest;
  readonly uploads: ReadonlyArray<AttachmentUpload>;
}

/**
 * Members' conversations with the supervisor. Reads need `read` on the conversation's scope, and
 * a conversation that the member can't read is not found. Writes need `operate`. A conversation
 * runs one turn at a time, in message order, each with the access of the member who posted its
 * message. Every change publishes a `conversation` change notice to the scope's readers.
 */
export class Conversations extends Context.Service<
  Conversations,
  {
    readonly status: Effect.Effect<SupervisorStatus>;
    /**
     * Where the supervisor runs, which of the harness's own tools its turns keep there, and why
     * the caller can't post to it, if they can't.
     */
    readonly placement: Effect.Effect<SupervisorPlacementFacts>;
    /**
     * The conversations that the caller can read, with the anchor `key` or all, latest activity
     * first. With a `reader`, each says whether it is unread and whether it is archived for that
     * member.
     */
    readonly list: (
      key: Option.Option<AnchorKey>,
      reader: Option.Option<GitHubUserId>,
    ) => Effect.Effect<ReadonlyArray<ConversationSummary>, ConversationStoreError>;
    /** Counts conversations the caller can read that have unread activity for `member`. */
    readonly unreadCount: (member: GitHubUserId) => Effect.Effect<number, ConversationStoreError>;
    /**
     * Marks `id` read by `member` through the message `through`, or through its last message if
     * `through` is later. Needs `read` on the scope. A marker never moves back, and marking read
     * notifies no one.
     */
    readonly markRead: (
      id: ConversationId,
      through: MessageSequence,
      member: GitHubUserId,
    ) => Effect.Effect<ReadMarker, ConversationNotFound | ConversationStoreError>;
    /**
     * Archives `id` for `member` until its next message or failed turn, and marks it read. Needs
     * `read` on the scope, and notifies no one.
     */
    readonly archive: (
      id: ConversationId,
      member: GitHubUserId,
    ) => Effect.Effect<ConversationArchive, ConversationNotFound | ConversationStoreError>;
    /**
     * Removes `member`'s archive of `id`, if any. Needs `read` on the scope, and notifies no one.
     */
    readonly unarchive: (
      id: ConversationId,
      member: GitHubUserId,
    ) => Effect.Effect<void, ConversationNotFound | ConversationStoreError>;
    readonly start: (
      request: ConversationRequest,
      poster: Poster,
    ) => Effect.Effect<
      ConversationRecord,
      | AccessDenied
      | SupervisorNotReady
      | UnknownProject
      | ComputerAccessDenied
      | ComputerNotFound
      | ConversationStoreError
      | InvalidAttachment
    >;
    readonly upload: (
      id: ConversationId,
      file: AttachmentUpload,
      member: GitHubUserId,
    ) => Effect.Effect<
      Attachment,
      | AccessDenied
      | ConversationNotFound
      | ConversationStoreError
      | SupervisorNotReady
      | InvalidAttachment
    >;
    readonly attachment: (
      id: ConversationId,
      attachment: AttachmentId,
    ) => Effect.Effect<
      StoredAttachment,
      ConversationNotFound | ConversationStoreError | InvalidAttachment
    >;
    readonly read: (
      id: ConversationId,
    ) => Effect.Effect<ConversationRecord, ConversationNotFound | ConversationStoreError>;
    /** At most `limit` events after `after`, in order. */
    readonly events: (
      id: ConversationId,
      after: EventSequence | 0,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<TurnEvent>, ConversationNotFound | ConversationStoreError>;
    /** Appends a member message and queues its turn behind the conversation's earlier turns. */
    readonly post: (
      id: ConversationId,
      message: MessageRequest,
      poster: Poster,
    ) => Effect.Effect<
      Posted,
      | InvalidAttachment
      | AccessDenied
      | ConversationNotFound
      | SupervisorNotReady
      | ComputerAccessDenied
      | ComputerNotFound
      | ConversationStoreError
    >;
    /**
     * Cancels a queued or waiting turn, or stops a running one and keeps its events. Returns the turn once
     * its end is stored: canceled, or the state it reached first.
     */
    readonly cancel: (
      id: ConversationId,
      turn: TurnId,
      by: OperatorLogin,
    ) => Effect.Effect<
      Turn,
      AccessDenied | ConversationNotFound | TurnNotFound | ConversationStoreError | TurnConflict
    >;
    /**
     * Queues a turn that waits for a computer to run on the instance instead. Needs `operate`, and
     * a supervisor on the instance that the caller can post to. The conversation keeps its place.
     */
    readonly move: (
      id: ConversationId,
      turn: TurnId,
      by: OperatorLogin,
    ) => Effect.Effect<
      Turn,
      | AccessDenied
      | ConversationNotFound
      | TurnNotFound
      | TurnNotWaiting
      | SupervisorNotReady
      | ConversationStoreError
    >;
    /**
     * Applies `by`'s answer to a permission request of the conversation once, as
     * `Permissions.answer` does, and runs the turn that reports the outcomes once every request
     * of the turn has an answer.
     */
    readonly answer: (
      id: ConversationId,
      request: PermissionRequestId,
      answer: Answer,
      by: Actor,
    ) => Effect.Effect<
      PermissionRequest,
      | AccessDenied
      | ConversationNotFound
      | PermissionRequestNotFound
      | RequestAnswered
      | NotGrantable
      | PermissionStoreError
      | ConversationStoreError
    >;
  }
>()("@usine/orchestrator/conversation/service/Conversations") {}
