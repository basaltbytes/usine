import type { OperatorLogin } from "@usine/core/operator";
import type { ConfigurationEntityId } from "@usine/core/configuration";
import {
  AccessDenied,
  type GitHubUserId,
  type Permission,
  permits,
  RequestPermissions,
} from "@usine/core/access";
import { instancePlace, type Place } from "@usine/core/computer";
import {
  anchorOf,
  AttachmentId,
  type AttachmentUpload,
  isAttachedMessage,
  makeAttachedMessage,
  MessageBody,
  type StoredAttachment,
  bodyText,
  Conversation,
  ConversationId,
  ConversationTitle,
  isOpen,
  MemberPost,
  TurnId,
  turnPlace,
  defaultFormat,
} from "@usine/core/conversation";
import { EnginePersistenceError } from "@usine/engine/engine";
import { Cause, DateTime, Effect, Equal, Option, Schema } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { CurrentInstance } from "../current-instance/current-instance.ts";
import type { ConversationRequest, MessageRequest, Poster } from "./service.ts";
import { storedAttachment } from "./attachments.ts";
import type { EventJournal } from "./events/events.ts";
import type { EventMessage } from "./events/plan.ts";
import type { Places } from "./places.ts";
import { InvalidAttachment, UnknownProject } from "./model.ts";
import {
  ConversationNotFound,
  type ConversationStore,
  type ConversationStoreError,
} from "./store.ts";

/** The first non-blank line of `text`, at most 80 characters. */
const titleOf = (text: string) => {
  const line = text
    .split("\n")
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate !== "");
  return ConversationTitle.make(line === undefined ? "Conversation" : line.slice(0, 80));
};

export interface QueuedMessage {
  readonly conversation: Conversation;
  readonly turn: TurnId;
  readonly at: DateTime.Utc;
  readonly member: OperatorLogin;
  readonly queuedBehind: number;
  readonly rules: ReadonlyArray<ConfigurationEntityId>;
}

export const posting = Effect.fn("Conversations.posting")(function* (
  store: ConversationStore["Service"],
  instances: CurrentInstance["Service"],
  places: Pick<Places, "placeOf" | "requireAt" | "requireAccess" | "hasComputer">,
) {
  const digest = yield* Digest.Digest;
  const newId = (yield* SecureRandom.SecureRandom).uuidV4();
  const now = DateTime.now;
  const requireOn = Effect.fn("Conversations.requireOn")(function* (
    permission: Permission,
    conversation: Conversation,
  ) {
    const grants = yield* RequestPermissions;
    if (permits(grants, permission, conversation.scope)) return;
    yield* Effect.logWarning("Conversation permission refused", {
      conversation: conversation.id,
      permission,
    });
    return yield* AccessDenied.make({ permission });
  });
  /** The record of `id`, or not found when it is absent or the member can't read it. */
  const readable = Effect.fn("Conversations.readable")(function* (id: ConversationId) {
    const record = yield* store.get(id);
    const grants = yield* RequestPermissions;
    if (Option.isSome(record) && permits(grants, "read", record.value.conversation.scope))
      return record.value;
    return yield* ConversationNotFound.make({ conversation: id });
  });

  const makeFile = Effect.fn("Conversations.makeFile")(function* (
    conversation: ConversationId,
    upload: AttachmentUpload,
  ) {
    const id = yield* newId;
    const file = storedAttachment(AttachmentId.make(id), upload);
    const attachment = file.reference.id;
    yield* Effect.annotateCurrentSpan({ conversation, attachment });
    if (file.reference.mediaType !== upload.mediaType)
      yield* Effect.logInfo("Attachment signature mismatch, sending file by path", {
        conversation,
        attachment,
      });
    return file;
  });
  const invalidFile = InvalidAttachment.make({
    message: "The attachment is missing or invalid for this conversation. Upload the file again.",
  });
  const loadFile = Effect.fn("Conversations.loadFile")(function* (
    id: ConversationId,
    attachment: AttachmentId,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation: id, attachment });
    const found = yield* store.attachment(id, attachment).pipe(
      Effect.tapError(({ operation, cause }) =>
        Effect.logError("Could not load conversation attachment", {
          conversation: id,
          attachment,
          operation,
          cause: Schema.isSchemaError(cause) ? cause._tag : Cause.pretty(Cause.fail(cause)),
        }),
      ),
    );
    if (Option.isNone(found)) {
      yield* Effect.logWarning("Attachment not found in conversation", {
        conversation: id,
        attachment,
      });
      return yield* invalidFile;
    }
    return found.value;
  });
  const filesFor = (
    id: ConversationId,
    body: MessageBody,
  ): Effect.Effect<ReadonlyArray<StoredAttachment>, ConversationStoreError | InvalidAttachment> =>
    isAttachedMessage(body)
      ? Effect.forEach(body.attachments, (ref) =>
          Effect.gen(function* () {
            const file = yield* loadFile(id, ref.id);
            const { name, mediaType, size } = file.reference;
            if (ref.name !== name || ref.mediaType !== mediaType || ref.size !== size) {
              yield* Effect.logInfo("Attachment metadata differs from the stored file", {
                conversation: id,
                attachment: ref.id,
              });
              return yield* invalidFile;
            }
            return file;
          }),
        )
      : Effect.succeed([]);

  /**
   * Returns the place that `message` sets for the conversation, if any. Refuses a message whose
   * turn can't run at its place, which is `current` without one, and a message for the poster's
   * computer whose credential can't use it.
   */
  const placeFor = Effect.fn("Conversations.placeFor")(function* (
    { automatic, place: requested }: MessageRequest,
    current: Place,
    poster: Poster,
  ) {
    const { member } = poster;
    const place = yield* Effect.transposeOption(
      Option.map(Option.fromUndefinedOr(requested), (request) =>
        places.placeOf(request, member.id),
      ),
    );
    const runsAt =
      automatic === true
        ? instancePlace
        : turnPlace(
            Option.getOrElse(place, () => current),
            member.id,
          );
    yield* places.requireAccess(runsAt, poster);
    yield* places.requireAt(runsAt);
    return place;
  });
  const upload = Effect.fn("Conversations.upload")(function* (
    id: ConversationId,
    input: AttachmentUpload,
    member: GitHubUserId,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation: id });
    const record = yield* readable(id);
    yield* requireOn("operate", record.conversation);
    // A member with a computer can choose it in the message that the upload is for.
    const { place } = record.conversation;
    if (!(yield* places.hasComputer(member))) yield* places.requireAt(turnPlace(place, member));
    const file = yield* makeFile(id, input);
    yield* store.upload(id, file);
    yield* Effect.logInfo("Stored conversation attachment", {
      conversation: id,
      attachment: file.reference.id,
      size: file.reference.size,
    });
    return file.reference;
  });
  const attachment = Effect.fn("Conversations.attachment")(function* (
    id: ConversationId,
    fileId: AttachmentId,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation: id, attachment: fileId });
    yield* readable(id);
    return yield* loadFile(id, fileId);
  });

  const start = Effect.fn("Conversations.start")(function* (
    request: ConversationRequest,
    { member, credential }: Poster,
  ) {
    yield* Effect.annotateCurrentSpan({ member: member.login });
    const grants = yield* RequestPermissions;
    if (!permits(grants, "operate", request.scope)) {
      yield* Effect.logWarning("Conversation start refused", { member: member.login });
      return yield* AccessDenied.make({ permission: "operate" });
    }
    if (request.scope._tag === "Project") {
      const project = request.scope.project;
      const { config } = yield* instances.get;
      if (!config.projects.some(({ id }) => id === project))
        return yield* UnknownProject.make({ message: `Project ${project} doesn't exist.` });
    }
    const { place: _requested, ...message } = request.message;
    const place = yield* placeFor(request.message, instancePlace, { member, credential });
    const anchor = yield* Effect.transposeOption(
      Option.map(request.anchor, ({ kind, reference }) => anchorOf(kind, reference)),
    ).pipe(Effect.provideService(Digest.Digest, digest));
    const at = yield* now;
    const newConversation = yield* newId;
    const conversationId = ConversationId.make(newConversation);
    yield* Effect.annotateCurrentSpan({ conversation: conversationId });
    if (isAttachedMessage(request.message.body)) {
      yield* Effect.logInfo(
        "Conversation start refused because the message references existing files",
        {
          conversation: conversationId,
          attachments: request.message.body.attachments.map(({ id }) => id),
        },
      );
      return yield* invalidFile;
    }
    const text = yield* bodyText(request.message.body);
    const attachments = yield* Effect.forEach(request.uploads, (upload) =>
      makeFile(conversationId, upload),
    );
    const references = attachments.map(({ reference }) => reference);
    const body =
      references.length === 0
        ? request.message.body
        : yield* makeAttachedMessage(text, references).pipe(
            Effect.tapError(() =>
              Effect.logInfo("Conversation start refused because the uploads are invalid", {
                conversation: conversationId,
                attachments: references.map(({ id }) => id),
              }),
            ),
            Effect.mapBoth({
              onFailure: () => invalidFile,
              onSuccess: (message) => MessageBody.make(message),
            }),
          );
    const firstTurn = yield* newId;
    const turnId = TurnId.make(firstTurn);
    const conversation = Conversation.make({
      id: conversationId,
      title: Option.getOrElse(request.title, () => titleOf(text)),
      scope: request.scope,
      anchor,
      createdBy: member.login,
      createdAt: at,
    });
    const record = yield* store.create(
      conversation,
      MemberPost.make({
        conversation: conversationId,
        turn: turnId,
        member,
        credential,
        ...message,
        body,
        at,
        place,
      }),
      attachments,
    );

    return {
      value: record,
      conversation,
      turn: turnId,
      at,
      member: member.login,
      queuedBehind: 0,
      rules: [],
    };
  });
  const post = Effect.fn("Conversations.post")(function* (
    id: ConversationId,
    message: MessageRequest,
    { member, credential }: Poster,
  ) {
    yield* Effect.annotateCurrentSpan({ conversation: id, member: member.login });
    const record = yield* readable(id);
    yield* requireOn("operate", record.conversation);
    const { place: _requested, ...content } = message;
    const place = yield* placeFor(message, record.conversation.place, { member, credential });
    yield* filesFor(id, message.body);
    const newTurn = yield* newId;
    const turnId = TurnId.make(newTurn);
    const at = yield* now;
    const posted = yield* store.post(
      MemberPost.make({
        conversation: id,
        turn: turnId,
        member,
        credential,
        ...content,
        at,
        place,
      }),
    );

    return {
      value: posted,
      conversation: record.conversation,
      turn: turnId,
      at,
      member: member.login,
      queuedBehind: record.turns.filter(isOpen).length,
      rules: [],
    };
  });
  const postEvent = Effect.fn("Conversations.postEvent")(
    function* (
      { subscription, kind, reference, body }: EventMessage,
      journal: EventJournal["Service"],
    ) {
      const { rule, saver, grants } = subscription;
      yield* Effect.annotateCurrentSpan({ rule: rule.name, member: saver.member.id });
      const anchor = yield* anchorOf(kind, reference).pipe(
        Effect.provideService(Digest.Digest, digest),
      );
      const existing = (yield* store.list(Option.some(anchor.key), Option.none())).find(
        ({ conversation }) => Equal.equals(conversation.scope, rule.scope),
      );
      const message = {
        format: defaultFormat,
        reply: defaultFormat,
        body,
        automatic: true,
      } as const;
      if (existing !== undefined) {
        const { id } = existing.conversation;
        if (yield* journal.busy(id)) {
          yield* Effect.logInfo("Deferred supervisor matches while an event turn is open", {
            conversation: id,
            rule: rule.name,
          });
          return Option.none<QueuedMessage>();
        }
        return yield* post(id, message, saver).pipe(
          Effect.provideService(RequestPermissions, grants),
          Effect.asSome,
        );
      }
      const request = {
        scope: rule.scope,
        anchor: Option.some({ kind, reference }),
        title: Option.some(ConversationTitle.make(rule.name.slice(0, 200))),
        message,
        uploads: [],
      };
      return yield* start(request, saver).pipe(
        Effect.provideService(RequestPermissions, grants),
        Effect.asSome,
      );
    },
    (effect, { subscription: { rule, saver } }) =>
      effect.pipe(
        Effect.catchTag(
          [
            "AccessDenied",
            "SupervisorNotReady",
            "UnknownProject",
            "ComputerAccessDenied",
            "ComputerNotFound",
            "ConversationNotFound",
            "InvalidAttachment",
          ],
          (refusal) =>
            Effect.logInfo("Deferred supervisor matches after a posting refusal", {
              rule: rule.name,
              member: saver.member.id,
              reason: refusal._tag,
            }).pipe(Effect.as(Option.none<QueuedMessage>())),
        ),
        Effect.catchTag("ConversationStoreError", ({ operation, cause }) =>
          Effect.fail(EnginePersistenceError.make({ operation, cause })),
        ),
      ),
  );
  return { start, post, readable, requireOn, postEvent, upload, attachment, filesFor };
});
