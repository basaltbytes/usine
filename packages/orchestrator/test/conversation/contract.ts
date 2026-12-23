import { assert, describe, it } from "@effect/vitest";
import { InstanceScope, ProjectScope, GitHubUserId } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleName,
  RoleSession,
  SessionTokensUpdated,
  TextOutput,
  TokenCount,
} from "@usine/core/agent/session";
import {
  type Anchor,
  AttachmentId,
  StoredAttachment,
  anchorOf,
  AnchorKind,
  AnchorReference,
  Conversation,
  ConversationId,
  ConversationTitle,
  cancelTurn,
  defaultFormat,
  EventSequence,
  failTurn,
  FollowUpPost,
  followUpOf,
  Interrupted,
  isQueued,
  MemberPost,
  MessageBody,
  MessageSequence,
  Reply,
  startTurn,
  succeedTurn,
  type Turn,
  PostedWithSession,
  TurnId,
  TurnMember,
  TurnSource,
} from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DateTime, Effect, Fiber, Layer, Logger, Option, References, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { ConversationStore } from "../../src/conversation/store.ts";
import { ReadMarker } from "../../src/conversation/model.ts";

export interface StoreFixture {
  /** Opens the same store in a fresh scope, preserving committed records. */
  readonly open: Layer.Layer<ConversationStore>;
}

export interface StoreAdapter {
  readonly name: string;
  /** Allocates isolated storage and removes it after the test. */
  readonly fixture: Effect.Effect<StoreFixture, never, Scope.Scope>;
}

/** The source that the answered turn read. */
const source = TurnSource.make({
  repository: RepositoryName.make("acme/app"),
  revision: CommitSha.make("0123456789abcdef0123456789abcdef01234567"),
});

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 17, 9, minute));
export const member = TurnMember.make({
  id: GitHubUserId.make(7),
  login: OperatorLogin.make("ada"),
});
const other = TurnMember.make({ id: GitHubUserId.make(8), login: OperatorLogin.make("grace") });
const session = RoleSession.make({
  id: AgentSessionId.make("conversation-1"),
  role: RoleName.make("supervisor"),
  agent: AgentName.make("supervisor"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-5-5"),
    effort: "low",
  }),
});
const spent = (tokens: number) =>
  Option.some(SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(tokens) }));
const text = (value: string) => TextOutput.make({ session, text: value });

export const conversationOf = (id: string, minute: number, anchor = Option.none<Anchor>()) =>
  Conversation.make({
    id: ConversationId.make(id),
    title: ConversationTitle.make(`Conversation ${id}`),
    scope: ProjectScope.make({ project: ProjectId.make("factory") }),
    anchor,
    createdBy: member.login,
    createdAt: at(minute),
  });

export const postTo = (
  conversation: Conversation,
  turn: string,
  minute: number,
  body: string,
  author = member,
) =>
  MemberPost.make({
    conversation: conversation.id,
    turn: TurnId.make(turn),
    member: author,
    credential: PostedWithSession.make({}),
    format: defaultFormat,
    body: MessageBody.make(body),
    reply: defaultFormat,
    at: at(minute),
  });

const upload = (index: number, size: number) =>
  StoredAttachment.make({
    reference: {
      id: AttachmentId.make(`e292dc19-8749-4bf8-8112-${String(index).padStart(12, "0")}`),
      name: "trace.bin",
      mediaType: "application/octet-stream",
      size,
    },
    data: new Uint8Array(size),
  });

const postFile = (conversation: Conversation, turn: string, file: StoredAttachment) =>
  MemberPost.make({
    ...postTo(conversation, turn, 1, "Read"),
    body: MessageBody.make({ text: "Read", attachments: [file.reference] }),
  });

const queuedOf = (turn: Turn | undefined) =>
  turn !== undefined && isQueued(turn)
    ? Effect.succeed(turn)
    : Effect.die(new Error("Expected a queued turn"));

/** The behavior that every conversation store adapter must have. */
export const conversationStoreContract = (adapter: StoreAdapter) =>
  describe(`ConversationStore: ${adapter.name}`, () => {
    const withStore = <A, E>(
      use: (store: ConversationStore["Service"], fixture: StoreFixture) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        return yield* Effect.service(ConversationStore).pipe(
          Effect.flatMap((store) => use(store, fixture)),
          Effect.provide(fixture.open),
        );
      }).pipe(Effect.scoped);

    it.effect(
      "rejects uploads to missing conversations and isolates the first and later files",
      () =>
        withStore((store) =>
          Effect.gen(function* () {
            const first = conversationOf("first", 1);
            const other = conversationOf("other", 2);
            const file = (id: string) => ({
              reference: {
                id: AttachmentId.make(id),
                name: "trace.bin",
                mediaType: "application/octet-stream",
                size: 3,
              },
              data: new Uint8Array([0, 255, 31]),
            });
            const initial = file("c96f9856-8992-4625-9605-b51f7649aef9");
            const later = file("e292dc19-8749-4bf8-8112-000000000001");
            const missing = yield* store.upload(first.id, initial).pipe(Effect.flip);
            assert.strictEqual(missing._tag, "ConversationNotFound");
            yield* store.create(first, postTo(first, "t1", 1, "Read"), [initial]);
            yield* store.create(other, postTo(other, "t2", 2, "Hello"), []);
            yield* store.upload(first.id, later);
            for (const item of [initial, later]) {
              const stored = yield* store.attachment(first.id, item.reference.id);
              const foreign = yield* store.attachment(other.id, item.reference.id);
              assert.deepStrictEqual(stored, Option.some(item));
              assert.deepStrictEqual(foreign, Option.none());
            }
          }),
        ),
    );

    it.effect(
      "counts the first message, pending uploads and repeated references against 12 MiB",
      () =>
        withStore((store) =>
          Effect.gen(function* () {
            const conversation = conversationOf("files", 1);
            const full = upload(1, 2 * 1024 ** 2);
            yield* store.create(conversation, postFile(conversation, "t1", full), [full]);
            for (let i = 2; i <= 5; i++) yield* store.post(postFile(conversation, `t${i}`, full));
            const pending = upload(2, 2 * 1024 ** 2);
            yield* store.upload(conversation.id, pending);
            const extra = upload(3, 1);
            const refused = yield* store.upload(conversation.id, extra).pipe(Effect.flip);
            assert(refused._tag === "InvalidAttachment");
            assert.include(refused.message, "12 MiB");
            const missing = yield* store.attachment(conversation.id, extra.reference.id);
            assert.deepStrictEqual(missing, Option.none());
            yield* store.post(postFile(conversation, "t6", pending));
            const repeat = yield* store
              .post(postFile(conversation, "t7", pending))
              .pipe(Effect.flip);
            assert.strictEqual(repeat._tag, "InvalidAttachment");
            const other = conversationOf("other", 2);
            yield* store.create(other, postTo(other, "t8", 2, "Hello"), []);
            yield* store.upload(other.id, extra);
          }),
        ),
    );

    it.effect("expires only unused uploads and releases their slots even without new traffic", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("files", 1);
          const first = upload(1, 1);
          const posted = upload(2, 1);
          const abandoned = upload(3, 0);
          yield* store.create(conversation, postFile(conversation, "t1", first), [first]);
          yield* store.upload(conversation.id, posted);
          yield* store.post(postFile(conversation, "t2", posted));
          for (let i = 3; i <= 64; i++) yield* store.upload(conversation.id, upload(i, 0));
          const next = upload(65, 0);
          const refused = yield* store.upload(conversation.id, next).pipe(Effect.flip);
          assert(refused._tag === "InvalidAttachment");
          assert.include(refused.message, "64");
          yield* TestClock.adjust("14 minutes");
          const pending = yield* store.attachment(conversation.id, abandoned.reference.id);
          assert.deepStrictEqual(pending, Option.some(abandoned));
          yield* TestClock.adjust("2 minutes");
          const expired = yield* store.attachment(conversation.id, abandoned.reference.id);
          assert.deepStrictEqual(expired, Option.none());
          const stale = yield* store
            .post(postFile(conversation, "t3", abandoned))
            .pipe(Effect.flip);
          assert.strictEqual(stale._tag, "InvalidAttachment");
          for (const file of [first, posted]) {
            const kept = yield* store.attachment(conversation.id, file.reference.id);
            assert.deepStrictEqual(kept, Option.some(file));
          }
          yield* store.upload(conversation.id, next);
        }),
      ),
    );

    it.effect("creates a conversation and returns an anchor of an unknown kind unchanged", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const anchor = yield* anchorOf(
            AnchorKind.make("map-pin/v9"),
            AnchorReference.make("tile 4:7 — « north ridge »"),
          );
          const conversation = conversationOf("c1", 1, Option.some(anchor));
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "What needs me?"),
            [],
          );
          assert.strictEqual(created.messages[0]?.sequence, 1);
          assert.strictEqual(created.turns[0]?.state._tag, "Queued");
          const read = yield* store.get(conversation.id);
          assert.deepStrictEqual(read, Option.some(created));
          assert.deepStrictEqual(
            Option.map(read, ({ conversation }) => conversation.anchor),
            Option.some(Option.some(anchor)),
          );
        }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      ),
    );

    it.effect(
      "retries a follow-up after a stop before reporting without a second message or turn",
      () =>
        withStore((store, fixture) =>
          Effect.gen(function* () {
            const conversation = conversationOf("c1", 1);
            const post = postTo(conversation, "t1", 1, "Retry run 1");
            const created = yield* store.create(conversation, post, []);
            const queued = yield* queuedOf(created.turns[0]);
            const running = startTurn(queued, at(2));
            yield* store.transition(queued, running);
            const saved = HarnessSession.make({
              id: HarnessSessionId.make("saved-conversation"),
              cwd: "/conversation",
            });
            yield* store.transition(running, succeedTurn(running, at(3), saved, spent(10)));
            const report = FollowUpPost.make({
              conversation: conversation.id,
              reports: running.id,
              member,
              credential: post.credential,
              reply: post.reply,
              body: MessageBody.make("Retry denied."),
              at: at(4),
            });
            yield* store.followUp(report);
            // The permission store still lists this turn as unreported at restart.
            yield* Effect.gen(function* () {
              const reopened = yield* ConversationStore;
              const retried = yield* reopened.followUp(FollowUpPost.make({ ...report, at: at(5) }));
              assert.isTrue(Option.isNone(retried));
              const record = yield* reopened.get(conversation.id);
              assert.deepStrictEqual(
                Option.map(record, ({ messages, turns }) => [
                  messages.map(({ role }) => role),
                  turns.map(({ id }) => id),
                ]),
                Option.some([
                  ["member", "usine"],
                  [running.id, followUpOf(running.id)],
                ]),
              );
            }).pipe(Effect.provide(fixture.open));
          }),
        ),
    );

    it.effect("appends member messages in order and refuses an unknown conversation", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          yield* store.create(conversation, postTo(conversation, "t1", 1, "first"), []);
          const second = yield* store.post(postTo(conversation, "t2", 2, "second"));
          assert.strictEqual(second.message.sequence, 2);
          assert.strictEqual(second.turn.message, 2);
          const missing = yield* store
            .post(postTo(conversationOf("absent", 3), "t3", 3, "lost"))
            .pipe(Effect.flip);
          assert.strictEqual(missing._tag, "ConversationNotFound");
          const read = yield* store.get(conversation.id);
          assert.deepStrictEqual<Option.Option<ReadonlyArray<unknown>>>(
            Option.map(read, ({ messages }) => messages.map(({ body }) => body)),
            Option.some(["first", "second"]),
          );
        }),
      ),
    );

    it.effect("lists conversations by anchor key, newest first, with the latest turn", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const anchor = yield* anchorOf(
            AnchorKind.make("walkthrough"),
            AnchorReference.make("pr-1#3"),
          );
          const other = yield* anchorOf(
            AnchorKind.make("walkthrough"),
            AnchorReference.make("pr-1#4"),
          );
          const older = conversationOf("c-older", 1, Option.some(anchor));
          const newer = conversationOf("c-newer", 2, Option.some(anchor));
          const elsewhere = conversationOf("c-other", 3, Option.some(other));
          const plain = conversationOf("c-plain", 4);
          for (const conversation of [older, newer, elsewhere, plain])
            yield* store.create(
              conversation,
              postTo(conversation, `t-${conversation.id}`, 1, "hi"),
              [],
            );
          const second = yield* store.post(postTo(plain, "t-plain-2", 2, "again"));
          const anchored = yield* store.list(Option.some(anchor.key), Option.none());
          assert.deepStrictEqual(
            anchored.map(({ conversation }) => conversation.id),
            [newer.id, older.id],
          );
          const all = yield* store.list(Option.none(), Option.none());
          assert.deepStrictEqual(
            all.map(({ conversation }) => conversation.id),
            [plain.id, elsewhere.id, newer.id, older.id],
          );
          assert.deepStrictEqual(
            Option.map(all[0]?.lastTurn ?? Option.none(), ({ id }) => id),
            Option.some(second.turn.id),
          );
        }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
      ),
    );

    it.effect("changes turn states only from the stored state and stores the answer", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = Conversation.make({
            ...conversationOf("c1", 1),
            scope: InstanceScope.make(),
          });
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const second = yield* store.post(postTo(conversation, "t2", 2, "second"));
          const queued = yield* queuedOf(created.turns[0]);
          const running = startTurn(queued, at(3));
          yield* store.transition(queued, running);
          const stale = yield* store.transition(queued, startTurn(queued, at(4))).pipe(Effect.flip);
          assert.strictEqual(stale._tag, "TurnConflict");
          assert.deepStrictEqual(
            (yield* store.open).map(({ id, state }) => [id, state._tag]),
            [
              [running.id, "Running"],
              [second.turn.id, "Queued"],
            ],
          );
          const saved = HarnessSession.make({
            id: HarnessSessionId.make("saved-conversation"),
            cwd: "/conversation",
          });
          const answer = yield* store.answer(
            running,
            succeedTurn(running, at(5), saved, spent(120)),
            Reply.make({
              body: MessageBody.make("Nothing needs you."),
              at: at(5),
              sources: [source],
            }),
          );
          assert.strictEqual(answer.sequence, 3);
          assert.strictEqual(answer.turn, running.id);
          const repeated = yield* store
            .answer(
              running,
              succeedTurn(running, at(6), saved, spent(130)),
              Reply.make({ body: MessageBody.make("Twice"), at: at(6) }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(repeated._tag, "TurnConflict");
          const nextQueued = yield* queuedOf(second.turn);
          yield* store.transition(
            nextQueued,
            cancelTurn(nextQueued, at(7), member.login, spent(120)),
          );
          const read = yield* store.get(conversation.id);
          assert.deepStrictEqual<Option.Option<unknown>>(
            Option.map(read, ({ turns, messages }) => ({
              turns: turns.map(({ state }) => state._tag),
              messages: messages.map((message) => [
                message.role,
                message.body,
                ...(message.role === "supervisor" ? [message.sources] : []),
              ]),
            })),
            Option.some({
              turns: ["Succeeded", "Canceled"],
              messages: [
                ["member", "first"],
                ["member", "second"],
                ["supervisor", "Nothing needs you.", [source]],
              ],
            }),
          );
          const remaining = yield* store.open;
          assert.deepStrictEqual(remaining, []);
        }),
      ),
    );

    it.effect("numbers events across turns and tails them by sequence", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const second = yield* store.post(postTo(conversation, "t2", 2, "second"));
          const firstTurn = yield* queuedOf(created.turns[0]);
          const first = yield* store.append(firstTurn, [text("one"), text("two")]);
          const later = yield* store.append(second.turn, [text("three")]);
          assert.deepStrictEqual(
            [...first, ...later].map(({ sequence, turn }) => [sequence, turn]),
            [
              [1, firstTurn.id],
              [2, firstTurn.id],
              [3, second.turn.id],
            ],
          );
          const tail = yield* store.events(conversation.id, EventSequence.make(1), 10);
          assert.deepStrictEqual(
            tail.map(({ event }) => (event._tag === "TextOutput" ? event.text : event._tag)),
            ["two", "three"],
          );
          assert.deepStrictEqual(
            (yield* store.events(conversation.id, 0, 1)).map(({ sequence }) => sequence),
            [1],
          );
          const none = yield* store.events(conversation.id, EventSequence.make(3), 10);
          assert.deepStrictEqual(none, []);
        }),
      ),
    );

    it.effect("keeps an automatic message unread for the member who saved the rule", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("automatic", 1);
          yield* store.create(
            conversation,
            MemberPost.make({ ...postTo(conversation, "event", 1, "Explain"), automatic: true }),
            [],
          );
          const unread = yield* store.unreadCount(member.id, () => true);
          assert.strictEqual(unread, 1);
          const [summary] = yield* store.list(Option.none(), Option.some(member.id));
          assert.deepStrictEqual(summary?.unread, Option.some(true));
        }),
      ),
    );

    it.effect("counts each unread conversation once within the selected scopes", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const first = conversationOf("c1", 1);
          const second = conversationOf("c2", 2);
          const instance = Conversation.make({
            ...conversationOf("c3", 3),
            scope: InstanceScope.make(),
          });
          yield* store.create(first, postTo(first, "t1", 1, "first"), []);
          yield* store.create(second, postTo(second, "t2", 2, "second"), []);
          yield* store.create(instance, postTo(instance, "t3", 3, "instance"), []);
          yield* store.post(postTo(first, "t4", 4, "again"));
          const all = yield* store.unreadCount(other.id, () => true);
          const projects = yield* store.unreadCount(other.id, (scope) => scope._tag === "Project");
          const own = yield* store.unreadCount(member.id, () => true);
          assert.strictEqual(all, 3);
          assert.strictEqual(projects, 2);
          assert.strictEqual(own, 0);
        }),
      ),
    );

    it.effect(
      "lists a conversation unread only for activity by someone else after the marker",
      () =>
        withStore((store, fixture) =>
          Effect.gen(function* () {
            const conversation = conversationOf("c1", 1);
            const created = yield* store.create(
              conversation,
              postTo(conversation, "t1", 1, "first"),
              [],
            );
            const expectUnread = (reader: TurnMember, expected: boolean) =>
              Effect.gen(function* () {
                const count = yield* store.unreadCount(reader.id, () => true);
                assert.strictEqual(count, expected ? 1 : 0);
                const all = yield* store.list(Option.none(), Option.some(reader.id));
                assert.deepStrictEqual(
                  all.map(({ unread }) => unread),
                  [Option.some(expected)],
                  reader.login,
                );
              });
            const marker = (reader: TurnMember, through: number, minute: number) =>
              ReadMarker.make({
                conversation: conversation.id,
                member: reader.id,
                through: MessageSequence.make(through),
                at: at(minute),
              });
            yield* expectUnread(member, false);
            yield* expectUnread(other, true);
            const unlisted = yield* store.list(Option.none(), Option.none());
            assert.deepStrictEqual(
              unlisted.map(({ unread }) => unread),
              [Option.none()],
            );
            assert.deepStrictEqual(
              unlisted.map(({ lastMessage }) => Option.map(lastMessage, ({ body }) => body)),
              [Option.some(MessageBody.make("first"))],
            );
            yield* store.markRead(marker(other, 1, 2));
            yield* expectUnread(other, false);
            const queued = yield* queuedOf(created.turns[0]);
            const running = startTurn(queued, at(3));
            yield* store.transition(queued, running);
            yield* store.answer(
              running,
              succeedTurn(
                running,
                at(4),
                HarnessSession.make({
                  id: HarnessSessionId.make("saved-conversation"),
                  cwd: "/conversation",
                }),
                spent(10),
              ),
              Reply.make({ body: MessageBody.make("Nothing."), at: at(4) }),
            );
            yield* expectUnread(member, true);
            yield* store.markRead(marker(member, 2, 5));
            const back = yield* store.markRead(marker(member, 1, 6));
            assert.strictEqual(back.through, 2);
            yield* expectUnread(member, false);
            const second = yield* store.post(postTo(conversation, "t2", 7, "again", other));
            yield* expectUnread(member, true);
            yield* expectUnread(other, true);
            yield* store.markRead(marker(member, 3, 8));
            yield* store.markRead(marker(other, 3, 8));
            yield* expectUnread(other, false);
            const queuedAgain = yield* queuedOf(second.turn);
            const runningAgain = startTurn(queuedAgain, at(9));
            yield* store.transition(queuedAgain, runningAgain);
            yield* store.transition(
              runningAgain,
              failTurn(runningAgain, at(10), Interrupted.make({}), Option.none()),
            );
            const reopened = yield* Effect.gen(function* () {
              const store = yield* Effect.service(ConversationStore);
              return yield* store.list(Option.none(), Option.some(member.id));
            }).pipe(Effect.provide(fixture.open));
            assert.deepStrictEqual(
              reopened.map(({ unread }) => unread),
              [Option.some(true)],
            );
            yield* expectUnread(member, true);
            yield* store.markRead(marker(member, 3, 11));
            yield* expectUnread(member, false);
            const missing = yield* store
              .markRead(
                ReadMarker.make({
                  ...marker(member, 1, 12),
                  conversation: ConversationId.make("absent"),
                }),
              )
              .pipe(Effect.flip);
            assert.strictEqual(missing._tag, "ConversationNotFound");
          }),
        ),
    );

    describe("archiving", () => {
      const conversation = conversationOf("c1", 1);
      /** What `reader` sees of the conversation: `[archived, unread, the unread count]`. */
      const seenBy = (store: ConversationStore["Service"], reader: TurnMember) =>
        Effect.gen(function* () {
          const [summary] = yield* store.list(Option.none(), Option.some(reader.id));
          const count = yield* store.unreadCount(reader.id, () => true);
          return [
            Option.getOrNull(summary?.archived ?? Option.none()),
            Option.getOrNull(summary?.unread ?? Option.none()),
            count,
          ];
        });
      /** The IDs of the conversations that `reader` archived, newest first. */
      const archivedBy = (store: ConversationStore["Service"], reader: TurnMember) =>
        store
          .list(Option.none(), Option.some(reader.id))
          .pipe(
            Effect.map((summaries) =>
              summaries
                .filter(({ archived }) => Option.getOrElse(archived, () => false))
                .map(({ conversation }) => conversation.id),
            ),
          );
      const readThrough = (through: number, minute: number, reader = member.id) =>
        ReadMarker.make({
          conversation: conversation.id,
          member: reader,
          through: MessageSequence.make(through),
          at: at(minute),
        });
      /** Collects what the store logs when it keeps a member's marker instead of the given one. */
      const skippedMarkers = () => {
        const skipped: Array<unknown> = [];
        const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
          if (logLevel === "Info" && Array.isArray(message)) skipped.push(message[1]);
        });
        return { skipped, logged: Effect.withLogger(logger) };
      };
      /** Waits for `turns` scheduler turns, so that a test meets another fiber between its steps. */
      const after = (turns: number) =>
        Effect.gen(function* () {
          for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
        });
      const withConversation = <A, E>(
        use: (
          store: ConversationStore["Service"],
          running: ReturnType<typeof startTurn>,
        ) => Effect.Effect<A, E>,
      ) =>
        withStore((store) =>
          Effect.gen(function* () {
            const post = postTo(conversation, "t1", 1, "first");
            const created = yield* store.create(conversation, post, []);
            const queued = yield* queuedOf(created.turns[0]);
            const running = startTurn(queued, at(2));
            yield* store.transition(queued, running);
            return yield* use(store, running);
          }),
        );

      it.effect("archives an unread conversation as read, for that member only", () =>
        withConversation((store) =>
          Effect.gen(function* () {
            const before = yield* seenBy(store, other);
            assert.deepStrictEqual(before, [false, true, 1]);
            const archive = yield* store.archive(conversation.id, other.id, at(3));
            assert.strictEqual(archive.through, 1);
            const archived = yield* seenBy(store, other);
            assert.deepStrictEqual(archived, [true, false, 0]);
            const author = yield* seenBy(store, member);
            assert.deepStrictEqual(author, [false, false, 0]);
            const [unlisted] = yield* store.list(Option.none(), Option.none());
            assert.deepStrictEqual(unlisted?.archived, Option.none());
            yield* store.unarchive(conversation.id, other.id);
            yield* store.unarchive(conversation.id, other.id);
            const returned = yield* seenBy(store, other);
            assert.deepStrictEqual(returned, [false, false, 0]);
            const missing = yield* store
              .archive(ConversationId.make("absent"), other.id, at(4))
              .pipe(Effect.flip);
            assert.strictEqual(missing._tag, "ConversationNotFound");
          }),
        ),
      );

      it.effect("returns the conversation unread when the supervisor answers later", () =>
        withConversation((store, running) =>
          Effect.gen(function* () {
            yield* store.archive(conversation.id, member.id, at(3));
            const saved = HarnessSession.make({
              id: HarnessSessionId.make("saved-conversation"),
              cwd: "/conversation",
            });
            yield* store.answer(
              running,
              succeedTurn(running, at(4), saved, spent(10)),
              Reply.make({ body: MessageBody.make("Nothing."), at: at(4) }),
            );
            const answered = yield* seenBy(store, member);
            assert.deepStrictEqual(answered, [false, true, 1]);
            yield* store.markRead(readThrough(2, 4));
            const read = yield* seenBy(store, member);
            assert.deepStrictEqual(read, [false, false, 0], "reading doesn't archive again");
            const again = yield* store.archive(conversation.id, member.id, at(5));
            assert.strictEqual(again.through, 2);
            const archived = yield* seenBy(store, member);
            assert.deepStrictEqual(archived, [true, false, 0]);
          }),
        ),
      );

      it.effect("returns the conversation read when the member posts later", () =>
        withConversation((store) =>
          Effect.gen(function* () {
            yield* store.archive(conversation.id, member.id, at(3));
            yield* store.post(postTo(conversation, "t2", 4, "again"));
            const posted = yield* seenBy(store, member);
            assert.deepStrictEqual(posted, [false, false, 0]);
          }),
        ),
      );

      it.effect("returns the conversation unread when a turn fails later", () =>
        withConversation((store, running) =>
          Effect.gen(function* () {
            yield* store.archive(conversation.id, member.id, at(3));
            yield* store.transition(
              running,
              failTurn(running, at(4), Interrupted.make({}), Option.none()),
            );
            const failed = yield* seenBy(store, member);
            assert.deepStrictEqual(failed, [false, true, 1]);
            yield* store.markRead(readThrough(1, 5));
            const read = yield* seenBy(store, member);
            assert.deepStrictEqual(read, [false, false, 0], "reading doesn't archive again");
            yield* store.archive(conversation.id, member.id, at(6));
            const archived = yield* seenBy(store, member);
            assert.deepStrictEqual(archived, [true, false, 0]);
          }),
        ),
      );

      it.effect("keeps an archive made at the instant that a turn failed", () =>
        withConversation((store, running) =>
          Effect.gen(function* () {
            yield* store.transition(
              running,
              failTurn(running, at(4), Interrupted.make({}), Option.none()),
            );
            yield* store.archive(conversation.id, member.id, at(4));
            const archived = yield* seenBy(store, member);
            assert.deepStrictEqual(archived, [true, false, 0]);
          }),
        ),
      );

      it.effect("keeps the archive when a turn is canceled later", () =>
        withConversation((store, running) =>
          Effect.gen(function* () {
            yield* store.archive(conversation.id, member.id, at(3));
            yield* store.transition(
              running,
              cancelTurn(running, at(4), other.login, Option.none()),
            );
            const canceled = yield* seenBy(store, member);
            assert.deepStrictEqual(canceled, [true, false, 0]);
          }),
        ),
      );

      it.effect("keeps the archives of other members and other conversations", () =>
        withConversation((store) =>
          Effect.gen(function* () {
            const neighbor = conversationOf("c2", 2);
            const created = yield* store.create(neighbor, postTo(neighbor, "t2", 2, "second"), []);
            for (const { id } of [conversation, neighbor])
              for (const reader of [member, other]) yield* store.archive(id, reader.id, at(3));
            yield* store.unarchive(conversation.id, other.id);
            const archives = Effect.all([archivedBy(store, member), archivedBy(store, other)]);
            const kept = yield* archives;
            assert.deepStrictEqual(kept, [[neighbor.id, conversation.id], [neighbor.id]]);
            const queued = yield* queuedOf(created.turns[0]);
            const running = startTurn(queued, at(4));
            yield* store.transition(queued, running);
            yield* store.transition(
              running,
              failTurn(running, at(5), Interrupted.make({}), Option.none()),
            );
            const afterFailure = yield* archives;
            assert.deepStrictEqual(afterFailure, [[conversation.id], []]);
          }),
        ),
      );

      it.effect("keeps each member's own position in each conversation", () => {
        const { skipped, logged } = skippedMarkers();
        return withConversation((store) =>
          Effect.gen(function* () {
            const neighbor = conversationOf("c2", 2);
            yield* store.create(neighbor, postTo(neighbor, "t2", 2, "second"), []);
            yield* store.post(postTo(neighbor, "t3", 2, "third"));
            yield* store.archive(conversation.id, member.id, at(2));
            yield* store.archive(conversation.id, other.id, at(5));
            yield* store.archive(neighbor.id, other.id, at(6));
            const archived = yield* archivedBy(store, other);
            assert.deepStrictEqual(archived, [neighbor.id, conversation.id]);
            const inNeighbor = (minute: number) =>
              ReadMarker.make({ ...readThrough(2, minute, other.id), conversation: neighbor.id });
            const retained = yield* Effect.all([
              store.markRead(readThrough(1, 3, other.id)),
              store.markRead(inNeighbor(3)),
            ]).pipe(logged);
            assert.deepStrictEqual(retained, [readThrough(1, 5, other.id), inNeighbor(6)]);
            const attempted = "2026-11-17T09:03:00.000Z";
            assert.deepStrictEqual(skipped, [
              {
                conversation: conversation.id,
                member: other.id,
                attempted: { through: 1, at: attempted },
                retained: { through: 1, at: "2026-11-17T09:05:00.000Z" },
              },
              {
                conversation: neighbor.id,
                member: other.id,
                attempted: { through: 2, at: attempted },
                retained: { through: 2, at: "2026-11-17T09:06:00.000Z" },
              },
            ]);
          }),
        );
      });

      it.effect("stays read when an earlier marker for the same message arrives later", () => {
        const { skipped, logged } = skippedMarkers();
        return withConversation((store, running) =>
          Effect.gen(function* () {
            yield* store.transition(
              running,
              failTurn(running, at(4), Interrupted.make({}), Option.none()),
            );
            yield* store.archive(conversation.id, member.id, at(5));
            const retained = yield* store.markRead(readThrough(1, 3)).pipe(logged);
            assert.deepStrictEqual(retained, readThrough(1, 5));
            const seen = yield* seenBy(store, member);
            assert.deepStrictEqual(seen, [true, false, 0]);
            assert.deepStrictEqual(skipped, [
              {
                conversation: conversation.id,
                member: member.id,
                attempted: { through: 1, at: "2026-11-17T09:03:00.000Z" },
                retained: { through: 1, at: "2026-11-17T09:05:00.000Z" },
              },
            ]);
          }),
        );
      });

      it.effect("keeps the later read time when an archive and a marker are written at once", () =>
        withConversation((store) =>
          Effect.gen(function* () {
            // The passes start the two writes apart by each small number of scheduler turns, so that
            // the steps of one meet the steps of the other.
            const orders = [
              { archivedAt: 3, readAt: 4 },
              { archivedAt: 4, readAt: 3 },
            ];
            for (const [order, { archivedAt, readAt }] of orders.entries())
              for (let offset = -20; offset <= 20; offset++) {
                const reader = GitHubUserId.make(100 * (order + 1) + offset);
                const reading = store.markRead(readThrough(1, readAt, reader));
                const archiving = store.archive(conversation.id, reader, at(archivedAt));
                yield* Effect.all(
                  [
                    Effect.andThen(after(offset), reading),
                    Effect.andThen(after(-offset), archiving),
                  ],
                  { concurrency: "unbounded" },
                );
                const retained = yield* store.markRead(readThrough(1, 2, reader));
                const pass = `archived at ${archivedAt}, offset ${offset}`;
                assert.deepStrictEqual(retained.at, at(4), pass);
              }
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
        ),
      );

      it.effect("never shows an archived conversation unread, even when the archive stops", () =>
        withConversation((store) =>
          Effect.gen(function* () {
            /** Starts an archive by a new reader, and lets it run for `turns` scheduler turns. */
            const started = Effect.fnUntraced(function* (id: number, turns: number) {
              const reader = TurnMember.make({ ...other, id: GitHubUserId.make(id) });
              const archiving = yield* store
                .archive(conversation.id, reader.id, at(3))
                .pipe(Effect.forkChild({ startImmediately: true }));
              yield* after(turns);
              return { reader, archiving };
            });
            for (let turns = 0; turns <= 30; turns++) {
              const { reader, archiving } = yield* started(100 + turns, turns);
              const [during] = yield* store.list(Option.none(), Option.some(reader.id));
              assert.notDeepEqual(
                [during?.archived, during?.unread],
                [Option.some(true), Option.some(true)],
                `read after ${turns} turns`,
              );
              yield* Fiber.join(archiving);
            }
            for (let turns = 0; turns <= 30; turns++) {
              const { reader, archiving } = yield* started(200 + turns, turns);
              yield* Fiber.interrupt(archiving);
              const [archived, unread, count] = yield* seenBy(store, reader);
              assert.deepStrictEqual(
                [unread, count],
                archived === true ? [false, 0] : [true, 1],
                `stopped after ${turns} turns`,
              );
            }
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
        ),
      );
    });

    it.effect("keeps a failed turn's interrupted marker after the store reopens", () =>
      withStore((store, fixture) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const queued = yield* queuedOf(created.turns[0]);
          const running = startTurn(queued, at(2));
          yield* store.transition(queued, running);
          yield* store.append(running, [text("partial")]);
          yield* store.transition(
            running,
            failTurn(running, at(3), Interrupted.make({}), spent(40)),
          );
          const { read, events } = yield* Effect.gen(function* () {
            const reopened = yield* Effect.service(ConversationStore);
            return {
              read: yield* reopened.get(conversation.id),
              events: yield* reopened.events(conversation.id, 0, 10),
            };
          }).pipe(Effect.provide(fixture.open));
          const state = Option.flatMap(read, ({ turns }) =>
            Option.fromUndefinedOr(turns[0]?.state),
          );
          assert.deepStrictEqual(
            Option.map(state, (value) =>
              value._tag === "Failed" ? [value.failure._tag, value.usage] : [value._tag],
            ),
            Option.some(["Interrupted", spent(40)]),
          );
          assert.strictEqual(events.length, 1);
        }),
      ),
    );
  });
