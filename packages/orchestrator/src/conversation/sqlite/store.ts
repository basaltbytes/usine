import { AccessScope } from "@usine/core/access";
import {
  canReplace,
  Conversation,
  StoredAttachment,
  type ConversationId,
  EventSequence,
  followedUp,
  followUpOf,
  isAttachedMessage,
  isOpen,
  isRunning,
  keepCancel,
  Message,
  MessageSequence,
  numbered,
  placed,
  posted,
  replied,
  requestCancel,
  Turn,
  TurnEvent,
} from "@usine/core/conversation";
import { Clock, DateTime, Effect, Layer, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { logUnarchiveSkipped } from "../archive.ts";
import { checkAttachmentBudget, missingUpload, pruneUnusedUploads } from "../attachments.ts";
import { logRetained } from "../markers.ts";
import {
  ConversationNotFound,
  ConversationStore,
  ConversationStoreError,
  TurnConflict,
} from "../store.ts";
import {
  ConversationArchive,
  ConversationRecord,
  ConversationSummary,
  Posted,
  ReadMarker,
} from "../model.ts";

const json = <S extends Schema.Top>(schema: S) =>
  schema.pipe(Schema.toCodecJson, Schema.fromJsonString);

const ConversationJson = json(Conversation);
const AttachmentJson = json(StoredAttachment);
const MessageJson = json(Message);
const TurnJson = json(Turn);
const EventJson = json(TurnEvent);

const decodeUsage = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ size: Schema.Int, uses: Schema.Int })),
);
const LastRow = Schema.Struct({ last: Schema.NullOr(Schema.Int) });

// Every value written was validated at construction, so an encoding failure is a defect.
const encode =
  <T>(codec: Schema.Codec<T, string>) =>
  (value: T) =>
    Schema.encodeEffect(codec)(value).pipe(Effect.orDie);

const decodeValues = <T>(codec: Schema.Codec<T, string>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ value: codec })));
  return (rows: ReadonlyArray<unknown>) =>
    decode(rows).pipe(Effect.map((decoded) => decoded.map(({ value }) => value)));
};

const decodeSummaries = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      value: ConversationJson,
      lastTurn: Schema.NullOr(TurnJson),
      running: Schema.Int,
      lastMessage: Schema.NullOr(MessageJson),
      unread: Schema.Int,
      archived: Schema.Int,
    }),
  ),
);
const decodeUnreadCounts = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ scope: json(AccessScope), count: Schema.Int })),
);
const ReadRow = Schema.Struct({ through: Schema.Int, at: Schema.String });

/** The migration ledger of `sqliteConversationStoreLayer`. */
export const conversationLedger = {
  table: "usine_conversation_migrations",
  migrations: [
    "0001_conversations",
    "0002_conversation_reads",
    "0003_attachments",
    "0004_attachment_usage",
    "0005_conversation_archives",
  ],
} as const;

/**
 * Provides the conversation store on the application's `SqlClient`. Applies its migrations with
 * their own `usine_conversation_migrations` ledger, and runs each write in one `BEGIN IMMEDIATE`
 * transaction. Rows hold Schema-encoded JSON values; the other columns index them.
 */
export const sqliteConversationStoreLayer = Layer.effect(
  ConversationStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: conversationLedger.table,
      loader: Migrator.fromRecord({
        "0001_conversations": Effect.gen(function* () {
          yield* sql`CREATE TABLE usine_conversations (id TEXT PRIMARY KEY, anchor_key TEXT, created_at INTEGER NOT NULL, value TEXT NOT NULL)`;
          yield* sql`CREATE INDEX usine_conversations_anchor ON usine_conversations (anchor_key)`;
          yield* sql`CREATE TABLE usine_conversation_messages (conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), sequence INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (conversation_id, sequence))`;
          yield* sql`CREATE TABLE usine_conversation_turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), message_sequence INTEGER NOT NULL, state TEXT NOT NULL, value TEXT NOT NULL)`;
          yield* sql`CREATE INDEX usine_conversation_turns_conversation ON usine_conversation_turns (conversation_id, message_sequence)`;
          yield* sql`CREATE INDEX usine_conversation_turns_state ON usine_conversation_turns (state)`;
          yield* sql`CREATE TABLE usine_conversation_turn_events (conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), sequence INTEGER NOT NULL, turn_id TEXT NOT NULL REFERENCES usine_conversation_turns (id), value TEXT NOT NULL, PRIMARY KEY (conversation_id, sequence))`;
        }),
        // `read_at` is an ISO 8601 UTC string, which compares in time order with the stored turn ends.
        "0003_attachments": sql`CREATE TABLE usine_conversation_attachments (conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (conversation_id, id))`,
        "0002_conversation_reads": sql`CREATE TABLE usine_conversation_reads (conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), member_id INTEGER NOT NULL, through INTEGER NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY (conversation_id, member_id))`,
        "0004_attachment_usage": Effect.gen(function* () {
          yield* sql`ALTER TABLE usine_conversation_attachments ADD COLUMN size INTEGER NOT NULL DEFAULT 0`;
          yield* sql`ALTER TABLE usine_conversation_attachments ADD COLUMN uses INTEGER NOT NULL DEFAULT 0`;
          yield* sql`ALTER TABLE usine_conversation_attachments ADD COLUMN uploaded_at INTEGER NOT NULL DEFAULT 0`;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`UPDATE usine_conversation_attachments AS a
            SET size = json_extract(a.value, '$.reference.size'), uploaded_at = ${now},
                uses = (
                  SELECT count(*) FROM usine_conversation_messages m, json_each(m.value, '$.body.attachments') f
                  WHERE m.conversation_id = a.conversation_id AND json_extract(m.value, '$.role') = 'member'
                    AND CASE WHEN f.type = 'object' THEN json_extract(f.value, '$.id') END = a.id
                )`;
          yield* sql`CREATE INDEX usine_pending_uploads ON usine_conversation_attachments (uploaded_at) WHERE uses = 0`;
        }),
        // `archived_at` is an ISO 8601 UTC string, as `read_at` is.
        "0005_conversation_archives": sql`CREATE TABLE usine_conversation_archives (conversation_id TEXT NOT NULL REFERENCES usine_conversations (id), member_id INTEGER NOT NULL, through INTEGER NOT NULL, archived_at TEXT NOT NULL, PRIMARY KEY (conversation_id, member_id))`,
      } satisfies Record<
        (typeof conversationLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.orDie);

    const failure = (operation: string) => (cause: unknown) =>
      Effect.fail(ConversationStoreError.make({ operation, cause }));
    const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        sql.withTransaction,
        Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
      );

    /** The sequence of the conversation's latest message, or null without messages. */
    const lastSequence = (conversation: ConversationId) =>
      sql`SELECT max(sequence) AS last FROM usine_conversation_messages WHERE conversation_id = ${conversation}`.pipe(
        Effect.flatMap(([row]) => Schema.decodeUnknownEffect(LastRow)(row)),
        Effect.map(({ last }) => (last === null ? null : MessageSequence.make(last))),
      );
    const nextMessage = (conversation: ConversationId) =>
      lastSequence(conversation).pipe(Effect.map((last) => MessageSequence.make((last ?? 0) + 1)));
    yield* pruneUnusedUploads((cutoff) =>
      sql`DELETE FROM usine_conversation_attachments WHERE uses = 0 AND uploaded_at <= ${cutoff} RETURNING id`.pipe(
        Effect.map((rows) => rows.length),
        Effect.catchTag("SqlError", failure("remove unused conversation uploads")),
      ),
    );

    const checkBudget = (conversation: ConversationId) =>
      sql`SELECT size, uses FROM usine_conversation_attachments WHERE conversation_id = ${conversation}`.pipe(
        Effect.flatMap(decodeUsage),
        Effect.flatMap((files) => checkAttachmentBudget(conversation, files)),
      );
    const insertAttachment = (conversation: ConversationId, file: StoredAttachment, uses: number) =>
      Effect.gen(function* () {
        const value = yield* encode(AttachmentJson)(file);
        const uploadedAt = yield* Clock.currentTimeMillis;
        yield* sql`INSERT INTO usine_conversation_attachments ${sql.insert({
          conversation_id: conversation,
          id: file.reference.id,
          value,
          size: file.data.byteLength,
          uploaded_at: uploadedAt,
          uses,
        })}`;
      });
    const insertMessage = (message: Message) =>
      Effect.gen(function* () {
        const value = yield* encode(MessageJson)(message);
        yield* sql`INSERT INTO usine_conversation_messages ${sql.insert({ conversation_id: message.conversation, sequence: message.sequence, value })}`;
      });
    const insertTurn = (turn: Turn) =>
      Effect.gen(function* () {
        const value = yield* encode(TurnJson)(turn);
        yield* sql`INSERT INTO usine_conversation_turns ${sql.insert({ id: turn.id, conversation_id: turn.conversation, message_sequence: turn.message, state: turn.state._tag, value })}`;
      });
    const loadTurn = (id: Turn["id"]) =>
      sql`SELECT value FROM usine_conversation_turns WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeValues(TurnJson)),
        Effect.map(([turn]) => turn),
      );
    const replaceTurn = (from: Turn, to: Turn) =>
      Effect.gen(function* () {
        const stored = yield* loadTurn(from.id);
        if (stored === undefined || !canReplace(stored, from, to))
          return yield* TurnConflict.make({ turn: from.id, expected: from.state._tag });
        const next = keepCancel(stored, to);
        const value = yield* encode(TurnJson)(next);
        yield* sql`UPDATE usine_conversation_turns SET ${sql.update({ state: next.state._tag, value })} WHERE id = ${from.id}`;
        return next;
      });
    const loadConversation = (id: ConversationId) =>
      sql`SELECT value FROM usine_conversations WHERE id = ${id}`.pipe(
        Effect.flatMap(decodeValues(ConversationJson)),
        Effect.map(([conversation]) => conversation),
      );
    const load = (id: ConversationId) =>
      Effect.gen(function* () {
        const conversation = yield* loadConversation(id);
        if (conversation === undefined) return Option.none<ConversationRecord>();
        const messages =
          yield* sql`SELECT value FROM usine_conversation_messages WHERE conversation_id = ${id} ORDER BY sequence`.pipe(
            Effect.flatMap(decodeValues(MessageJson)),
          );
        const turns =
          yield* sql`SELECT value FROM usine_conversation_turns WHERE conversation_id = ${id} ORDER BY message_sequence`.pipe(
            Effect.flatMap(decodeValues(TurnJson)),
          );
        return Option.some(ConversationRecord.make({ conversation, messages, turns }));
      });

    const unreadActivity = (member: number) => {
      const unread = sql`(
          EXISTS (
            SELECT 1 FROM usine_conversation_messages m
            LEFT JOIN usine_conversation_turns t ON t.id = json_extract(m.value, '$.turn')
            WHERE m.conversation_id = c.id
              AND m.sequence > coalesce(r.through, 0)
              AND json_extract(m.value, '$.role') <> 'usine'
              AND NOT (json_extract(m.value, '$.role') = 'member' AND json_extract(m.value, '$.automatic') IS NULL AND json_extract(t.value, '$.member.id') = ${member})
          ) OR EXISTS (
            SELECT 1 FROM usine_conversation_turns t
            WHERE t.conversation_id = c.id AND t.state = 'Failed'
              AND (r.read_at IS NULL OR json_extract(t.value, '$.state.endedAt') > r.read_at)
          )
        )`;
      const reads = sql`LEFT JOIN usine_conversation_reads r ON r.conversation_id = c.id AND r.member_id = ${member}`;
      return { reads, unread };
    };

    const archivedFor = (member: number) => {
      const archived = sql`(
          a.through IS NOT NULL
          AND a.through >= (SELECT max(m.sequence) FROM usine_conversation_messages m WHERE m.conversation_id = c.id)
          AND NOT EXISTS (
            SELECT 1 FROM usine_conversation_turns t
            WHERE t.conversation_id = c.id AND t.state = 'Failed'
              AND json_extract(t.value, '$.state.endedAt') > a.archived_at
          )
        )`;
      const archives = sql`LEFT JOIN usine_conversation_archives a ON a.conversation_id = c.id AND a.member_id = ${member}`;
      return { archives, archived };
    };

    /** Stores `marker` unless the stored one is further along, and returns the stored one. */
    const moveMarker = Effect.fnUntraced(function* (marker: ReadMarker) {
      const moved = yield* sql`INSERT INTO usine_conversation_reads ${sql.insert({
        conversation_id: marker.conversation,
        member_id: marker.member,
        through: marker.through,
        read_at: DateTime.formatIso(marker.at),
      })} ON CONFLICT (conversation_id, member_id) DO UPDATE SET through = excluded.through, read_at = excluded.read_at WHERE (excluded.through, excluded.read_at) >= (usine_conversation_reads.through, usine_conversation_reads.read_at) RETURNING through`;
      if (moved.length > 0) return marker;
      const [row] =
        yield* sql`SELECT through, read_at AS at FROM usine_conversation_reads WHERE conversation_id = ${marker.conversation} AND member_id = ${marker.member}`;
      const stored = yield* Schema.decodeUnknownEffect(ReadRow)(row);
      const retained = ReadMarker.make({
        conversation: marker.conversation,
        member: marker.member,
        through: MessageSequence.make(stored.through),
        at: DateTime.makeUnsafe(stored.at),
      });
      yield* logRetained(marker, retained);
      return retained;
    });

    return ConversationStore.of({
      create: Effect.fn("ConversationStore.create")(function* (conversation, post, attachments) {
        yield* Effect.annotateCurrentSpan({ conversation: conversation.id });
        return yield* Effect.gen(function* () {
          const current = placed(conversation, post);
          const value = yield* encode(ConversationJson)(current);
          yield* sql`INSERT INTO usine_conversations ${sql.insert({
            id: conversation.id,
            anchor_key: Option.match(conversation.anchor, {
              onNone: () => null,
              onSome: ({ key }) => key,
            }),
            created_at: DateTime.toEpochMillis(conversation.createdAt),
            value,
          })}`;
          for (const file of attachments) yield* insertAttachment(conversation.id, file, 1);
          const { message, turn } = posted(post, MessageSequence.make(1), current.place);
          yield* insertMessage(message);
          yield* insertTurn(turn);
          return ConversationRecord.make({
            conversation: current,
            messages: [message],
            turns: [turn],
          });
        }).pipe(transaction, Effect.catchTag("SqlError", failure("create a conversation")));
      }),
      upload: Effect.fn("ConversationStore.upload")(function* (conversation, file) {
        yield* Effect.annotateCurrentSpan({ conversation, attachment: file.reference.id });
        yield* Effect.gen(function* () {
          const [exists] =
            yield* sql`SELECT id FROM usine_conversations WHERE id = ${conversation}`;
          if (exists === undefined) return yield* ConversationNotFound.make({ conversation });
          yield* insertAttachment(conversation, file, 0);
          yield* checkBudget(conversation);
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("upload an attachment")),
        );
      }),
      attachment: Effect.fn("ConversationStore.attachment")(function* (conversation, id) {
        yield* Effect.annotateCurrentSpan({ conversation, attachment: id });
        return yield* sql`SELECT value FROM usine_conversation_attachments WHERE conversation_id = ${conversation} AND id = ${id}`.pipe(
          Effect.flatMap(decodeValues(AttachmentJson)),
          Effect.map(([file]) => Option.fromUndefinedOr(file)),
          Effect.catch(failure("read an attachment")),
        );
      }),
      followUp: Effect.fn("ConversationStore.followUp")(function* (post) {
        yield* Effect.annotateCurrentSpan({
          conversation: post.conversation,
          reports: post.reports,
        });
        return yield* Effect.gen(function* () {
          const conversation = yield* loadConversation(post.conversation);
          if (conversation === undefined)
            return yield* ConversationNotFound.make({ conversation: post.conversation });
          const [queued] =
            yield* sql`SELECT id FROM usine_conversation_turns WHERE id = ${followUpOf(post.reports)}`;
          if (queued !== undefined) return Option.none<Turn>();
          const sequence = yield* nextMessage(post.conversation);
          const { message, turn } = followedUp(post, sequence);
          yield* insertMessage(message);
          yield* insertTurn(turn);
          return Option.some<Turn>(turn);
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("queue a follow-up turn")),
        );
      }),
      post: Effect.fn("ConversationStore.post")(function* (post) {
        yield* Effect.annotateCurrentSpan({ conversation: post.conversation });
        return yield* Effect.gen(function* () {
          const conversation = yield* loadConversation(post.conversation);
          if (conversation === undefined)
            return yield* ConversationNotFound.make({ conversation: post.conversation });
          if (isAttachedMessage(post.body)) {
            for (const { id } of post.body.attachments) {
              const updated = yield* sql`UPDATE usine_conversation_attachments SET uses = uses + 1
                WHERE conversation_id = ${post.conversation} AND id = ${id} RETURNING id`;
              if (updated.length === 0) return yield* missingUpload(post.conversation, id);
            }
            yield* checkBudget(post.conversation);
          }
          const sequence = yield* nextMessage(post.conversation);
          const current = placed(conversation, post);
          if (current !== conversation) {
            const value = yield* encode(ConversationJson)(current);
            yield* sql`UPDATE usine_conversations SET ${sql.update({ value })} WHERE id = ${conversation.id}`;
          }
          const { message, turn } = posted(post, sequence, current.place);
          yield* insertMessage(message);
          yield* insertTurn(turn);
          return Posted.make({ message, turn });
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("post a message")),
        );
      }),
      get: Effect.fn("ConversationStore.get")(function* (id) {
        yield* Effect.annotateCurrentSpan({ conversation: id });
        // One transaction, so the three reads can't straddle a commit.
        return yield* load(id).pipe(
          sql.withTransaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("read a conversation")),
        );
      }),
      list: Effect.fn("ConversationStore.list")(function* (key, reader) {
        // Without a reader, no member has ID 0, so `unread` and `archived` are computed and then
        // dropped.
        const member = Option.getOrElse(reader, () => 0);
        const lastTurn = sql`(SELECT t.value FROM usine_conversation_turns t WHERE t.conversation_id = c.id ORDER BY t.message_sequence DESC LIMIT 1)`;
        const running = sql`EXISTS (SELECT 1 FROM usine_conversation_turns t WHERE t.conversation_id = c.id AND t.state = 'Running')`;
        const lastMessage = sql`(SELECT m.value FROM usine_conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.sequence DESC LIMIT 1)`;
        const { reads, unread } = unreadActivity(member);
        const { archives, archived } = archivedFor(member);
        const summaries = sql`SELECT c.value AS value, ${lastTurn} AS "lastTurn", ${running} AS running, ${lastMessage} AS "lastMessage", ${unread} AS unread, ${archived} AS archived FROM usine_conversations c ${reads} ${archives}`;
        const rows = yield* Option.match(key, {
          onNone: () => sql`${summaries} ORDER BY c.created_at DESC, c.id DESC`,
          onSome: (anchor) =>
            sql`${summaries} WHERE c.anchor_key = ${anchor} ORDER BY c.created_at DESC, c.id DESC`,
        }).pipe(Effect.catchTag("SqlError", failure("list conversations")));
        const decoded = yield* decodeSummaries(rows).pipe(
          Effect.catchTag("SchemaError", failure("list conversations")),
        );
        return decoded.map((row) =>
          ConversationSummary.make({
            conversation: row.value,
            lastTurn: Option.fromNullOr(row.lastTurn),
            running: row.running === 1,
            lastMessage: Option.fromNullOr(row.lastMessage),
            unread: Option.map(reader, () => row.unread === 1),
            archived: Option.map(reader, () => row.archived === 1),
          }),
        );
      }),
      unreadCount: Effect.fn("ConversationStore.unreadCount")(function* (member, canRead) {
        yield* Effect.annotateCurrentSpan({ member });
        const { reads, unread } = unreadActivity(member);
        const counts = yield* sql`
          SELECT json_extract(c.value, '$.scope') AS scope, count(*) AS count
          FROM usine_conversations c ${reads}
          WHERE ${unread}
          GROUP BY scope
        `.pipe(
          Effect.flatMap(decodeUnreadCounts),
          Effect.catchTag(["SqlError", "SchemaError"], failure("count unread conversations")),
        );
        return counts.reduce(
          (total, { scope, count }) => (canRead(scope) ? total + count : total),
          0,
        );
      }),
      markRead: Effect.fn("ConversationStore.markRead")(function* (marker) {
        yield* Effect.annotateCurrentSpan({ conversation: marker.conversation });
        return yield* Effect.gen(function* () {
          const [exists] =
            yield* sql`SELECT id FROM usine_conversations WHERE id = ${marker.conversation}`;
          if (exists === undefined)
            return yield* ConversationNotFound.make({ conversation: marker.conversation });
          return yield* moveMarker(marker);
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("mark a conversation read")),
        );
      }),
      archive: Effect.fn("ConversationStore.archive")(function* (conversation, member, at) {
        yield* Effect.annotateCurrentSpan({ conversation, member });
        return yield* Effect.gen(function* () {
          const through = yield* lastSequence(conversation);
          if (through === null) return yield* ConversationNotFound.make({ conversation });
          yield* sql`INSERT INTO usine_conversation_archives ${sql.insert({
            conversation_id: conversation,
            member_id: member,
            through,
            archived_at: DateTime.formatIso(at),
          })} ON CONFLICT (conversation_id, member_id) DO UPDATE SET through = excluded.through, archived_at = excluded.archived_at`;
          yield* moveMarker(ReadMarker.make({ conversation, member, through, at }));
          return ConversationArchive.make({ conversation, member, through, at });
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("archive a conversation")),
        );
      }),
      unarchive: Effect.fn("ConversationStore.unarchive")(function* (conversation, member) {
        yield* Effect.annotateCurrentSpan({ conversation, member });
        const removed =
          yield* sql`DELETE FROM usine_conversation_archives WHERE conversation_id = ${conversation} AND member_id = ${member} RETURNING through`.pipe(
            transaction,
            Effect.catchTag("SqlError", failure("unarchive a conversation")),
          );
        if (removed.length === 0) yield* logUnarchiveSkipped(conversation, member);
      }),
      transition: Effect.fn("ConversationStore.transition")(function* (from, to) {
        yield* Effect.annotateCurrentSpan({ turn: from.id, from: from.state._tag });
        return yield* replaceTurn(from, to).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("change a turn's state")),
        );
      }),
      cancel: Effect.fn("ConversationStore.cancel")(function* (turn, by) {
        yield* Effect.annotateCurrentSpan({ conversation: turn.conversation, turn: turn.id });
        return yield* Effect.gen(function* () {
          const stored = yield* loadTurn(turn.id);
          if (stored === undefined || !isRunning(stored))
            return yield* TurnConflict.make({ turn: turn.id, expected: "Running" });
          const canceling = requestCancel(stored, by);
          yield* replaceTurn(turn, canceling);
          return canceling;
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("cancel a turn")),
        );
      }),
      answer: Effect.fn("ConversationStore.answer")(function* (from, to, reply) {
        yield* Effect.annotateCurrentSpan({ turn: from.id });
        return yield* Effect.gen(function* () {
          const stored = yield* replaceTurn(from, to);
          if (stored.state._tag === "Succeeded") {
            const sequence = yield* nextMessage(to.conversation);
            yield* insertMessage(replied(to, reply, sequence));
          }
          return stored;
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("store a turn's answer")),
        );
      }),
      append: Effect.fn("ConversationStore.append")(function* (turn, events) {
        yield* Effect.annotateCurrentSpan({ turn: turn.id, events: events.length });
        return yield* Effect.gen(function* () {
          const { last } =
            yield* sql`SELECT max(sequence) AS last FROM usine_conversation_turn_events WHERE conversation_id = ${turn.conversation}`.pipe(
              Effect.flatMap(([row]) => Schema.decodeUnknownEffect(LastRow)(row)),
            );
          const added = numbered(turn, events, EventSequence.make((last ?? 0) + 1));
          for (const event of added) {
            const value = yield* encode(EventJson)(event);
            yield* sql`INSERT INTO usine_conversation_turn_events ${sql.insert({ conversation_id: event.conversation, sequence: event.sequence, turn_id: event.turn, value })}`;
          }
          return added;
        }).pipe(
          transaction,
          Effect.catchTag(["SqlError", "SchemaError"], failure("append turn events")),
        );
      }),
      events: Effect.fn("ConversationStore.events")(function* (conversation, after, limit) {
        yield* Effect.annotateCurrentSpan({ conversation, after, limit });
        return yield* sql`SELECT value FROM usine_conversation_turn_events WHERE conversation_id = ${conversation} AND sequence > ${after} ORDER BY sequence LIMIT ${limit}`.pipe(
          Effect.flatMap(decodeValues(EventJson)),
          Effect.catchTag(["SqlError", "SchemaError"], failure("read turn events")),
        );
      }),
      open: sql`SELECT value FROM usine_conversation_turns WHERE state IN ('Queued', 'Waiting', 'Running')`.pipe(
        Effect.flatMap(decodeValues(TurnJson)),
        Effect.map((turns) =>
          turns
            .filter(isOpen)
            .sort(
              (left, right) =>
                DateTime.toEpochMillis(left.queuedAt) - DateTime.toEpochMillis(right.queuedAt),
            ),
        ),
        Effect.catchTag(["SqlError", "SchemaError"], failure("read open turns")),
        Effect.withSpan("ConversationStore.open"),
      ),
    });
  }),
);
