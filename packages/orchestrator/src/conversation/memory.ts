import type { GitHubUserId } from "@usine/core/access";
import {
  type Conversation,
  type StoredAttachment,
  type ConversationId,
  EventSequence,
  followedUp,
  followUpOf,
  isAttachedMessage,
  isOpen,
  isRunning,
  keepCancel,
  type Message,
  MessageSequence,
  numbered,
  placed,
  posted,
  replied,
  requestCancel,
  type Turn,
  type TurnEvent,
} from "@usine/core/conversation";
import { Clock, DateTime, Effect, Layer, Option, Ref, Semaphore } from "effect";
import { logUnarchiveSkipped } from "./archive.ts";
import { checkAttachmentBudget, missingUpload, pruneUnusedUploads } from "./attachments.ts";
import { logRetained, supersedes } from "./markers.ts";
import {
  ConversationNotFound,
  ConversationStore,
  ConversationStoreError,
  TurnConflict,
} from "./store.ts";
import {
  ConversationArchive,
  ConversationRecord,
  ConversationSummary,
  isArchived,
  isUnread,
  Posted,
  ReadMarker,
} from "./model.ts";

interface Upload {
  readonly file: StoredAttachment;
  readonly uploadedAt: number;
  readonly uses: number;
}

const checkBudget = (conversation: ConversationId, uploads: ReadonlyArray<Upload>) =>
  checkAttachmentBudget(
    conversation,
    uploads.map(({ file, uses }) => ({ size: file.data.byteLength, uses })),
  );

interface Stored {
  readonly attachments: ReadonlyArray<Upload>;
  readonly conversation: Conversation;
  readonly messages: ReadonlyArray<Message>;
  readonly turns: ReadonlyArray<Turn>;
  readonly events: ReadonlyArray<TurnEvent>;
  readonly reads: ReadonlyMap<GitHubUserId, ReadMarker>;
  readonly archives: ReadonlyMap<GitHubUserId, ConversationArchive>;
}

const nextMessage = (stored: Stored) => MessageSequence.make(stored.messages.length + 1);

const unreadFor = ({ messages, turns, reads }: Stored, member: GitHubUserId) =>
  isUnread(member, messages, turns, Option.fromUndefinedOr(reads.get(member)));

const archivedFor = ({ messages, turns, archives }: Stored, member: GitHubUserId) => {
  const archive = archives.get(member);
  return archive !== undefined && isArchived(messages, turns, archive);
};

/**
 * Provides an empty conversation store in memory. Each layer build has its own state, and writes
 * apply one at a time.
 */
export const memoryConversationStoreLayer = Layer.effect(
  ConversationStore,
  Effect.gen(function* () {
    const state = yield* Ref.make(new Map<ConversationId, Stored>());
    const lock = yield* Semaphore.make(1);
    const serialized = lock.withPermits(1);
    const save = (stored: Stored) =>
      Ref.update(state, (all) => new Map(all).set(stored.conversation.id, stored));
    /**
     * Saves `stored` with `marker`, unless its marker is further along, in one update. Returns the
     * marker that it holds.
     */
    const saveRead = Effect.fnUntraced(function* (stored: Stored, marker: ReadMarker) {
      const current = stored.reads.get(marker.member);
      if (current !== undefined && !supersedes(marker, current)) {
        yield* save(stored);
        yield* logRetained(marker, current);
        return current;
      }
      yield* save({ ...stored, reads: new Map(stored.reads).set(marker.member, marker) });
      return marker;
    });
    const load = (id: ConversationId) =>
      Ref.get(state).pipe(Effect.map((all) => Option.fromUndefinedOr(all.get(id))));
    const record = ({ conversation, messages, turns }: Stored) =>
      ConversationRecord.make({ conversation, messages, turns });
    const findTurn = (stored: Option.Option<Stored>, turn: Turn["id"]) =>
      Option.flatMap(stored, ({ turns }) =>
        Option.fromUndefinedOr(turns.find(({ id }) => id === turn)),
      );
    const replace = (from: Turn, to: Turn) =>
      Effect.gen(function* () {
        const stored = yield* load(from.conversation);
        const current = findTurn(stored, from.id);
        if (
          Option.isNone(stored) ||
          Option.isNone(current) ||
          current.value.state._tag !== from.state._tag
        )
          return yield* TurnConflict.make({ turn: from.id, expected: from.state._tag });
        const next = keepCancel(current.value, to);
        const turns = stored.value.turns.map((turn) => (turn.id === to.id ? next : turn));
        return { next, stored: { ...stored.value, turns } };
      });

    yield* pruneUnusedUploads((cutoff) =>
      Ref.modify(state, (all) => {
        let removed = 0;
        const next = new Map(all);
        for (const [id, stored] of all) {
          const attachments = stored.attachments.filter(
            ({ uses, uploadedAt }) => uses > 0 || uploadedAt > cutoff,
          );
          if (attachments.length === stored.attachments.length) continue;
          removed += stored.attachments.length - attachments.length;
          next.set(id, { ...stored, attachments });
        }
        return [removed, next];
      }).pipe(serialized),
    );

    return ConversationStore.of({
      create: Effect.fn("ConversationStore.create")(function* (conversation, post, attachments) {
        yield* Effect.annotateCurrentSpan({ conversation: conversation.id });
        return yield* Effect.gen(function* () {
          const current = placed(conversation, post);
          const { message, turn } = posted(post, MessageSequence.make(1), current.place);
          const stored = {
            conversation: current,
            attachments: attachments.map((file) => ({
              file,
              uploadedAt: DateTime.toEpochMillis(conversation.createdAt),
              uses: 1,
            })),
            messages: [message],
            turns: [turn],
            events: [],
            reads: new Map(),
            archives: new Map(),
          };
          yield* save(stored);
          return record(stored);
        }).pipe(serialized);
      }),
      upload: Effect.fn("ConversationStore.upload")(function* (conversation, file) {
        yield* Effect.annotateCurrentSpan({ conversation, attachment: file.reference.id });
        yield* Effect.gen(function* () {
          const stored = yield* load(conversation);
          if (Option.isNone(stored)) return yield* ConversationNotFound.make({ conversation });
          const uploadedAt = yield* Clock.currentTimeMillis;
          const attachments = [...stored.value.attachments, { file, uploadedAt, uses: 0 }];
          yield* checkBudget(conversation, attachments);
          yield* save({ ...stored.value, attachments });
        }).pipe(serialized);
      }),
      attachment: Effect.fn("ConversationStore.attachment")(function* (conversation, id) {
        yield* Effect.annotateCurrentSpan({ conversation, attachment: id });
        const stored = yield* load(conversation);
        return Option.flatMap(stored, ({ attachments }) =>
          Option.fromUndefinedOr(attachments.find(({ file }) => file.reference.id === id)?.file),
        );
      }),
      followUp: Effect.fn("ConversationStore.followUp")(function* (post) {
        yield* Effect.annotateCurrentSpan({
          conversation: post.conversation,
          reports: post.reports,
        });
        return yield* Effect.gen(function* () {
          const stored = yield* load(post.conversation);
          if (Option.isNone(stored))
            return yield* ConversationNotFound.make({ conversation: post.conversation });
          const id = followUpOf(post.reports);
          if (stored.value.turns.some((turn) => turn.id === id)) return Option.none<Turn>();
          const { message, turn } = followedUp(post, nextMessage(stored.value));
          yield* save({
            ...stored.value,
            messages: [...stored.value.messages, message],
            turns: [...stored.value.turns, turn],
          });
          return Option.some<Turn>(turn);
        }).pipe(serialized);
      }),
      post: Effect.fn("ConversationStore.post")(function* (post) {
        yield* Effect.annotateCurrentSpan({ conversation: post.conversation });
        return yield* Effect.gen(function* () {
          const stored = yield* load(post.conversation);
          if (Option.isNone(stored))
            return yield* ConversationNotFound.make({ conversation: post.conversation });
          let attachments = stored.value.attachments;
          if (isAttachedMessage(post.body)) {
            const ids = new Set(post.body.attachments.map(({ id }) => id));
            for (const id of ids)
              if (!attachments.some(({ file }) => file.reference.id === id))
                return yield* missingUpload(post.conversation, id);
            attachments = attachments.map((upload) =>
              ids.has(upload.file.reference.id) ? { ...upload, uses: upload.uses + 1 } : upload,
            );
            yield* checkBudget(post.conversation, attachments);
          }
          const conversation = placed(stored.value.conversation, post);
          const { message, turn } = posted(post, nextMessage(stored.value), conversation.place);
          yield* save({
            ...stored.value,
            conversation,
            attachments,
            messages: [...stored.value.messages, message],
            turns: [...stored.value.turns, turn],
          });
          return Posted.make({ message, turn });
        }).pipe(serialized);
      }),
      get: Effect.fn("ConversationStore.get")(function* (id) {
        const stored = yield* load(id);
        return Option.map(stored, record);
      }),
      list: Effect.fn("ConversationStore.list")(function* (key, reader) {
        const all = [...(yield* Ref.get(state)).values()];
        return all
          .filter(({ conversation }) =>
            Option.match(key, {
              onNone: () => true,
              onSome: (wanted) =>
                Option.exists(conversation.anchor, (anchor) => anchor.key === wanted),
            }),
          )
          .sort(
            (left, right) =>
              DateTime.toEpochMillis(right.conversation.createdAt) -
                DateTime.toEpochMillis(left.conversation.createdAt) ||
              right.conversation.id.localeCompare(left.conversation.id),
          )
          .map((stored) =>
            ConversationSummary.make({
              conversation: stored.conversation,
              lastTurn: Option.fromUndefinedOr(stored.turns.at(-1)),
              running: stored.turns.some(({ state }) => state._tag === "Running"),
              lastMessage: Option.fromUndefinedOr(stored.messages.at(-1)),
              unread: Option.map(reader, (member) => unreadFor(stored, member)),
              archived: Option.map(reader, (member) => archivedFor(stored, member)),
            }),
          );
      }),
      unreadCount: Effect.fn("ConversationStore.unreadCount")(function* (member, canRead) {
        yield* Effect.annotateCurrentSpan({ member });
        const all = yield* Ref.get(state);
        let count = 0;
        for (const stored of all.values()) {
          if (canRead(stored.conversation.scope) && unreadFor(stored, member)) count++;
        }
        return count;
      }),
      markRead: Effect.fn("ConversationStore.markRead")(function* (marker) {
        yield* Effect.annotateCurrentSpan({ conversation: marker.conversation });
        return yield* Effect.gen(function* () {
          const stored = yield* load(marker.conversation);
          if (Option.isNone(stored))
            return yield* ConversationNotFound.make({ conversation: marker.conversation });
          return yield* saveRead(stored.value, marker);
        }).pipe(serialized);
      }),
      archive: Effect.fn("ConversationStore.archive")(function* (conversation, member, at) {
        yield* Effect.annotateCurrentSpan({ conversation, member });
        return yield* Effect.gen(function* () {
          const stored = yield* load(conversation);
          const last = Option.flatMap(stored, ({ messages }) =>
            Option.fromUndefinedOr(messages.at(-1)),
          );
          if (Option.isNone(stored) || Option.isNone(last))
            return yield* ConversationNotFound.make({ conversation });
          const through = last.value.sequence;
          const archive = ConversationArchive.make({ conversation, member, through, at });
          const archives = new Map(stored.value.archives).set(member, archive);
          yield* saveRead(
            { ...stored.value, archives },
            ReadMarker.make({ conversation, member, through, at }),
          );
          return archive;
        }).pipe(serialized);
      }),
      unarchive: Effect.fn("ConversationStore.unarchive")(function* (conversation, member) {
        yield* Effect.annotateCurrentSpan({ conversation, member });
        yield* Effect.gen(function* () {
          const stored = yield* load(conversation);
          if (Option.isNone(stored) || !stored.value.archives.has(member))
            return yield* logUnarchiveSkipped(conversation, member);
          const archives = new Map(stored.value.archives);
          archives.delete(member);
          yield* save({ ...stored.value, archives });
        }).pipe(serialized);
      }),
      transition: Effect.fn("ConversationStore.transition")(function* (from, to) {
        yield* Effect.annotateCurrentSpan({ turn: from.id, from: from.state._tag });
        return yield* replace(from, to).pipe(
          Effect.flatMap(({ next, stored }) => Effect.as(save(stored), next)),
          serialized,
        );
      }),
      cancel: Effect.fn("ConversationStore.cancel")(function* ({ conversation, id }, by) {
        yield* Effect.annotateCurrentSpan({ conversation, turn: id });
        return yield* Effect.gen(function* () {
          const stored = yield* load(conversation);
          const turn = Option.filter(findTurn(stored, id), isRunning);
          if (Option.isNone(turn))
            return yield* TurnConflict.make({ turn: id, expected: "Running" });
          const canceling = requestCancel(turn.value, by);
          yield* replace(turn.value, canceling).pipe(Effect.flatMap(({ stored }) => save(stored)));
          return canceling;
        }).pipe(serialized);
      }),
      answer: Effect.fn("ConversationStore.answer")(function* (from, to, reply) {
        yield* Effect.annotateCurrentSpan({ turn: from.id });
        return yield* Effect.gen(function* () {
          const { next, stored } = yield* replace(from, to);
          const messages =
            next.state._tag === "Succeeded"
              ? [...stored.messages, replied(to, reply, nextMessage(stored))]
              : stored.messages;
          yield* save({ ...stored, messages });
          return next;
        }).pipe(serialized);
      }),
      append: Effect.fn("ConversationStore.append")(function* (turn, events) {
        yield* Effect.annotateCurrentSpan({ turn: turn.id, events: events.length });
        return yield* Effect.gen(function* () {
          const stored = yield* load(turn.conversation);
          if (Option.isNone(stored))
            return yield* ConversationStoreError.make({
              operation: "append turn events",
              cause: new Error(`Conversation ${turn.conversation} is not stored`),
            });
          const added = numbered(turn, events, EventSequence.make(stored.value.events.length + 1));
          yield* save({ ...stored.value, events: [...stored.value.events, ...added] });
          return added;
        }).pipe(serialized);
      }),
      events: Effect.fn("ConversationStore.events")(function* (conversation, after, limit) {
        const stored = yield* load(conversation);
        return Option.match(stored, {
          onNone: () => [],
          onSome: ({ events }) => events.filter(({ sequence }) => sequence > after).slice(0, limit),
        });
      }),
      open: Ref.get(state).pipe(
        Effect.map((all) =>
          [...all.values()]
            .flatMap(({ turns }) => turns.filter(isOpen))
            .sort(
              (left, right) =>
                DateTime.toEpochMillis(left.queuedAt) - DateTime.toEpochMillis(right.queuedAt),
            ),
        ),
        Effect.withSpan("ConversationStore.open"),
      ),
    });
  }),
);
