import { onInstance } from "../support/ran-on.ts";
import { assert, describe, it } from "@effect/vitest";
import { InstanceScope, ProjectScope, GitHubUserId } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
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
import { ComputerId, ComputerName, ComputerPlace, instancePlace } from "@usine/core/computer";
import {
  type Anchor,
  awaitComputer,
  moveToInstance,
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
  posted,
  Reply,
  restartTurn,
  requeueTurn,
  startTurn,
  succeedTurn,
  type RunningTurn,
  type Turn,
  TurnError,
  PostedWithSession,
  TurnId,
  TurnMember,
  TurnSource,
} from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DateTime, Effect, Exit, Layer, Option, References, type Scope } from "effect";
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

export const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 17, 9, minute));
export const member = TurnMember.make({
  id: GitHubUserId.make(7),
  login: OperatorLogin.make("ada"),
});
export const other = TurnMember.make({
  id: GitHubUserId.make(8),
  login: OperatorLogin.make("grace"),
});
const session = RoleSession.make({
  id: AgentSessionId.make("conversation-1"),
  role: RoleName.make("supervisor"),
  agent: AgentName.make("supervisor"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-5-5"),
    options: { effort: Effort.make("low") },
  }),
});
export const spent = (tokens: number) =>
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

export const queuedOf = (turn: Turn | undefined) =>
  turn !== undefined && isQueued(turn)
    ? Effect.succeed(turn)
    : Effect.die(new Error("Expected a queued turn"));

/** Waits for `turns` scheduler turns, so that a test meets another fiber between its steps. */
export const after = (turns: number) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < turns; turn++) yield* Effect.yieldNow;
  });

const ends = ["answer", "failure"] as const;
/** Ends `running` in `store` at minute 3, after 120 tokens. An answer replies "late". */
const endLate = (
  store: ConversationStore["Service"],
  running: RunningTurn,
  end: (typeof ends)[number],
) => {
  const saved = HarnessSession.make({
    id: HarnessSessionId.make("saved-conversation"),
    cwd: "/conversation",
  });
  const failure = TurnError.make({ message: "The model is gone" });
  return end === "answer"
    ? store.answer(
        running,
        succeedTurn(running, at(3), saved, spent(120)),
        Reply.make({ body: MessageBody.make("late"), at: at(3) }),
      )
    : store.transition(running, failTurn(running, at(3), failure, spent(120)));
};

/** Returns a function that runs a test on a new store of `adapter`. */
export const storeRunner =
  (adapter: StoreAdapter) =>
  <A, E>(
    use: (store: ConversationStore["Service"], fixture: StoreFixture) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const fixture = yield* adapter.fixture;
      return yield* Effect.service(ConversationStore).pipe(
        Effect.flatMap((store) => use(store, fixture)),
        Effect.provide(fixture.open),
      );
    }).pipe(Effect.scoped);

/** The behavior that every conversation store adapter must have. */
export const conversationStoreContract = (adapter: StoreAdapter) =>
  describe(`ConversationStore: ${adapter.name}`, () => {
    const withStore = storeRunner(adapter);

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
            const running = startTurn(queued, at(2), onInstance);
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
              place: running.place,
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

    it.effect("keeps a cancellation when an earlier record of the running turn is written", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const queued = yield* queuedOf(created.turns[0]);
          const running = startTurn(queued, at(2), onInstance);
          const early = yield* store.cancel(running, member.login).pipe(Effect.flip);
          assert.strictEqual(early._tag, "TurnConflict", "a queued turn has no run to stop");
          yield* store.transition(queued, running);
          yield* store.transition(running, restartTurn(running, "starting"));
          yield* store.cancel(running, member.login);
          const canceling = yield* store.cancel(running, other.login);
          assert.strictEqual(canceling.state.canceledBy, member.login, "the first member counts");
          assert.strictEqual(canceling.restarted, "starting");
          yield* store.transition(running, restartTurn(running, "replayed"));
          const [turn] = yield* store.open;
          assert(turn?.state._tag === "Running");
          assert.strictEqual(turn.state.canceledBy, member.login);
          assert.strictEqual(turn.restarted, "replayed");
        }),
      ),
    );

    it.effect("queues no canceled run again, and ends it for no other member", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const queued = yield* queuedOf(created.turns[0]);
          const running = startTurn(queued, at(2), onInstance);
          yield* store.transition(queued, running);
          const canceling = yield* store.cancel(running, member.login);
          const byOther = cancelTurn(running, at(3), other.login, Option.none());
          for (const to of [requeueTurn(running), byOther]) {
            const refused = yield* store.transition(running, to).pipe(Effect.flip);
            assert.strictEqual(refused._tag, "TurnConflict");
          }
          const open = yield* store.open;
          assert.deepStrictEqual(open, [canceling], "the cancellation stays stored");
        }),
      ),
    );

    it.effect("refuses the writes of a run after which the turn ran again", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const conversation = conversationOf("c1", 1);
          const created = yield* store.create(
            conversation,
            postTo(conversation, "t1", 1, "first"),
            [],
          );
          const queued = yield* queuedOf(created.turns[0]);
          const first = startTurn(queued, at(2), onInstance);
          yield* store.transition(queued, first);
          const again = requeueTurn(first);
          yield* store.transition(first, again);
          // Both runs can start in the same millisecond.
          const second = startTurn(again, at(2), onInstance);
          yield* store.transition(again, second);
          const late = yield* Effect.all([
            Effect.flip(store.cancel(first, member.login)),
            Effect.flip(
              store.transition(first, cancelTurn(first, at(3), member.login, Option.none())),
            ),
            Effect.flip(endLate(store, first, "answer")),
          ]);
          assert.deepStrictEqual(
            late.map(({ _tag }) => _tag),
            ["TurnConflict", "TurnConflict", "TurnConflict"],
          );
          const open = yield* store.open;
          assert.deepStrictEqual(open, [second]);
          const stopped = yield* store.cancel(second, member.login);
          assert.strictEqual(stopped.state.canceledBy, member.login);
        }),
      ),
    );

    it.effect.each(ends)(
      "ends a canceled turn as canceled when its %s arrives after the cancellation",
      (end) =>
        Effect.gen(function* () {
          const { open } = yield* adapter.fixture;
          const conversation = conversationOf("c1", 1);
          const canceled = yield* Effect.gen(function* () {
            const store = yield* ConversationStore;
            const post = postTo(conversation, "t1", 1, "first");
            const queued = yield* queuedOf((yield* store.create(conversation, post, [])).turns[0]);
            const running = startTurn(queued, at(2), onInstance);
            yield* store.transition(queued, running);
            yield* store.cancel(running, other.login);
            const late = endLate(store, running, end);
            const stored = yield* late;
            assert.deepStrictEqual(
              stored,
              cancelTurn(running, at(3), other.login, spent(120)),
              "the member and the usage stay",
            );
            const again = yield* late.pipe(Effect.flip);
            assert.strictEqual(again._tag, "TurnConflict", "the turn ends once");
            return stored;
          }).pipe(Effect.provide(open));
          const record = yield* Effect.service(ConversationStore).pipe(
            Effect.flatMap((store) => store.get(conversation.id)),
            Effect.provide(open),
          );
          assert(Option.isSome(record));
          assert.deepStrictEqual(record.value.turns, [canceled]);
          assert.deepStrictEqual<ReadonlyArray<unknown>>(
            record.value.messages.map(({ body }) => body),
            ["first"],
            "no late reply",
          );
        }).pipe(Effect.scoped),
    );

    it.effect.each(ends)(
      "lets either the %s or the cancellation win when both are written at once",
      (end) =>
        Effect.gen(function* () {
          const { open } = yield* adapter.fixture;
          // The passes start the two writes apart by each small number of scheduler turns, so that
          // the cancellation meets each step of the other write.
          const passes = yield* Effect.gen(function* () {
            const store = yield* ConversationStore;
            return yield* Effect.forEach(
              Array.from({ length: 61 }, (_, index) => index - 30),
              Effect.fnUntraced(function* (offset) {
                const conversation = conversationOf(`c${offset}`, 1);
                const post = postTo(conversation, `t${offset}`, 1, "first");
                const created = yield* store.create(conversation, post, []);
                const queued = yield* queuedOf(created.turns[0]);
                const running = startTurn(queued, at(2), onInstance);
                yield* store.transition(queued, running);
                const [ended, canceling] = yield* Effect.all(
                  [
                    Effect.andThen(after(offset), endLate(store, running, end)),
                    Effect.andThen(after(-offset), Effect.exit(store.cancel(running, other.login))),
                  ],
                  { concurrency: "unbounded" },
                );
                const canceled = Exit.isSuccess(canceling);
                const won = end === "answer" ? "Succeeded" : "Failed";
                assert.strictEqual(
                  ended.state._tag,
                  canceled ? "Canceled" : won,
                  `offset ${offset}`,
                );
                return { offset, conversation, ended, canceled };
              }),
            );
          }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1), Effect.provide(open));
          assert.strictEqual(
            new Set(passes.map(({ canceled }) => canceled)).size,
            2,
            "each write wins in some pass",
          );
          yield* Effect.gen(function* () {
            const store = yield* ConversationStore;
            for (const { offset, conversation, ended } of passes) {
              const record = yield* store.get(conversation.id);
              assert(Option.isSome(record));
              assert.deepStrictEqual(record.value.turns, [ended], `offset ${offset}`);
              assert.deepStrictEqual<ReadonlyArray<unknown>>(
                record.value.messages.map(({ body }) => body),
                ended.state._tag === "Succeeded" ? ["first", "late"] : ["first"],
                `offset ${offset}`,
              );
            }
          }).pipe(Effect.provide(open));
        }).pipe(Effect.scoped),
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
          const running = startTurn(queued, at(3), onInstance);
          const expectRunning = (running: boolean, when: string) =>
            Effect.map(store.list(Option.none(), Option.none()), (all) => {
              assert.deepStrictEqual(
                all.map((summary) => summary.running),
                [running],
                when,
              );
            });
          yield* expectRunning(false, "both turns wait");
          yield* store.transition(queued, running);
          yield* expectRunning(true, "a turn runs while a later one waits");
          const stale = yield* store
            .transition(queued, startTurn(queued, at(4), onInstance))
            .pipe(Effect.flip);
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
          assert.strictEqual(answer.state._tag, "Succeeded");
          yield* expectRunning(false, "the later turn still waits");
          const repeated = yield* store
            .answer(
              running,
              succeedTurn(running, at(6), saved, spent(130)),
              Reply.make({ body: MessageBody.make("Twice"), at: at(6) }),
            )
            .pipe(Effect.flip);
          assert.strictEqual(repeated._tag, "TurnConflict");
          const tooLate = yield* store.cancel(running, member.login).pipe(Effect.flip);
          assert.strictEqual(tooLate._tag, "TurnConflict", "the answer came first");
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
                ...(message.role === "supervisor"
                  ? [message.sequence, message.turn, message.sources]
                  : []),
              ]),
            })),
            Option.some({
              turns: ["Succeeded", "Canceled"],
              messages: [
                ["member", "first"],
                ["member", "second"],
                ["supervisor", "Nothing needs you.", 3, running.id, [source]],
              ],
            }),
          );
          const remaining = yield* store.open;
          assert.deepStrictEqual(remaining, []);
        }),
      ),
    );

    it.effect("keeps a conversation's place, and a waiting turn open until it moves", () =>
      Effect.gen(function* () {
        const { open } = yield* adapter.fixture;
        const place = ComputerPlace.make({
          computer: ComputerId.make("laptop"),
          name: ComputerName.make("ada-laptop"),
          member: member.id,
          brain: session.brain,
        });
        const conversation = conversationOf("c1", 1);
        const waiting = yield* Effect.gen(function* () {
          const store = yield* ConversationStore;
          const created = yield* store.create(conversation, postTo(conversation, "t1", 1, "a"), []);
          assert.deepStrictEqual(created.conversation.place, instancePlace);
          const placed = yield* store.post(
            MemberPost.make({
              ...postTo(conversation, "t2", 2, "b"),
              place: Option.some(place),
            }),
          );
          assert.deepStrictEqual(placed.turn.place, place);
          const queued = yield* queuedOf(placed.turn);
          const waiting = awaitComputer(
            queued,
            { computer: place.computer, name: place.name, full: false },
            at(3),
          );
          yield* store.transition(queued, waiting);
          return waiting;
        }).pipe(Effect.provide(open));
        yield* Effect.gen(function* () {
          const store = yield* ConversationStore;
          const stored = yield* store.get(conversation.id);
          assert(Option.isSome(stored));
          assert.deepStrictEqual(stored.value.conversation.place, place);
          const later = yield* store.post(postTo(conversation, "t3", 4, "c"));
          assert.deepStrictEqual(later.turn.place, place, "a later message keeps the place");
          const others = yield* store.post(postTo(conversation, "t4", 5, "d", other));
          assert.deepStrictEqual(others.turn.place, instancePlace);
          const states = (yield* store.open).map(({ id, state }) => [id, state._tag]);
          assert.deepStrictEqual(states, [
            ["t1", "Queued"],
            ["t2", "Waiting"],
            ["t3", "Queued"],
            ["t4", "Queued"],
          ]);
          yield* store.transition(waiting, moveToInstance(waiting));
          const moved = yield* store.get(conversation.id);
          assert(Option.isSome(moved));
          const [, second] = moved.value.turns;
          assert.deepStrictEqual([second?.state._tag, second?.place], ["Queued", instancePlace]);
          assert.deepStrictEqual(moved.value.conversation.place, place);
        }).pipe(Effect.provide(open));
      }).pipe(Effect.scoped),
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

    it.effect("refuses events of an unknown conversation with a store error", () =>
      withStore((store) =>
        Effect.gen(function* () {
          const post = postTo(conversationOf("absent", 1), "t1", 1, "first");
          const { turn } = posted(post, MessageSequence.make(1));
          const refused = yield* store.append(turn, [text("lost")]).pipe(Effect.flip);
          assert.strictEqual(refused._tag, "ConversationStoreError");
          assert.strictEqual(refused.operation, "append turn events");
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
            const running = startTurn(queued, at(3), onInstance);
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
            const runningAgain = startTurn(queuedAgain, at(9), onInstance);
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
          const running = startTurn(queued, at(2), onInstance);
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
