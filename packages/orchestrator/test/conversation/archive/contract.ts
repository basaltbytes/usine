import { onInstance } from "../../support/ran-on.ts";
import { assert, describe, it } from "@effect/vitest";
import { GitHubUserId } from "@usine/core/access";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import {
  cancelTurn,
  ConversationId,
  failTurn,
  Interrupted,
  MessageBody,
  MessageSequence,
  Reply,
  startTurn,
  succeedTurn,
  TurnMember,
} from "@usine/core/conversation";
import { Effect, Fiber, Logger, Option, References } from "effect";
import { ReadMarker } from "../../../src/conversation/model.ts";
import type { ConversationStore } from "../../../src/conversation/store.ts";
import {
  at,
  conversationOf,
  member,
  other,
  postTo,
  queuedOf,
  spent,
  type StoreAdapter,
  storeRunner,
} from "../contract.ts";

/** How every conversation store adapter archives a conversation for a member. */
export const conversationArchiveContract = (adapter: StoreAdapter) =>
  describe(`ConversationStore archives: ${adapter.name}`, () => {
    const withStore = storeRunner(adapter);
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
    /** Collects the details that the store logs at Info when it skips a write. */
    const skippedWrites = () => {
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
          const running = startTurn(queued, at(2), onInstance);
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
          yield* store.transition(running, cancelTurn(running, at(4), other.login, Option.none()));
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
          const running = startTurn(queued, at(4), onInstance);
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
      const { skipped, logged } = skippedWrites();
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
      const { skipped, logged } = skippedWrites();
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

    it.effect("keeps the archive and the later read time when both are written at once", () =>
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
              const id = GitHubUserId.make(100 * (order + 1) + offset);
              const reader = TurnMember.make({ ...other, id });
              const reading = store.markRead(readThrough(1, readAt, id));
              const archiving = store.archive(conversation.id, id, at(archivedAt));
              yield* Effect.all(
                [Effect.andThen(after(offset), reading), Effect.andThen(after(-offset), archiving)],
                { concurrency: "unbounded" },
              );
              const pass = `archived at ${archivedAt}, offset ${offset}`;
              const seen = yield* seenBy(store, reader);
              assert.deepStrictEqual(seen, [true, false, 0], pass);
              const retained = yield* store.markRead(readThrough(1, 2, id));
              assert.deepStrictEqual(retained.at, at(4), pass);
            }
        }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
      ),
    );

    it.effect("keeps an archive that another member makes during an unarchive", () =>
      withConversation((store) =>
        Effect.gen(function* () {
          for (let offset = -20; offset <= 20; offset++) {
            yield* store.archive(conversation.id, member.id, at(3));
            yield* store.unarchive(conversation.id, other.id);
            yield* Effect.all(
              [
                Effect.andThen(after(offset), store.unarchive(conversation.id, member.id)),
                Effect.andThen(after(-offset), store.archive(conversation.id, other.id, at(4))),
              ],
              { concurrency: "unbounded" },
            );
            const archives = yield* Effect.all([
              archivedBy(store, member),
              archivedBy(store, other),
            ]);
            assert.deepStrictEqual(archives, [[], [conversation.id]], `offset ${offset}`);
          }
        }).pipe(Effect.provideService(References.MaxOpsBeforeYield, 1)),
      ),
    );

    it.effect("skips and logs an unarchive that has no archive to remove", () => {
      const { skipped, logged } = skippedWrites();
      return withConversation((store) =>
        Effect.gen(function* () {
          const absent = ConversationId.make("absent");
          yield* store.archive(conversation.id, member.id, at(3));
          yield* Effect.all([
            store.unarchive(absent, member.id),
            store.unarchive(conversation.id, other.id),
          ]).pipe(logged);
          const unread = yield* seenBy(store, other);
          assert.deepStrictEqual(unread, [false, true, 1], "skipping doesn't mark as read");
          yield* store.markRead(readThrough(1, 4, other.id));
          yield* store.unarchive(conversation.id, other.id).pipe(logged);
          const read = yield* seenBy(store, other);
          assert.deepStrictEqual(read, [false, false, 0]);
          const kept = yield* archivedBy(store, member);
          assert.deepStrictEqual(kept, [conversation.id]);
          yield* store.unarchive(conversation.id, member.id).pipe(logged);
          assert.deepStrictEqual(skipped, [
            { conversation: absent, member: member.id },
            { conversation: conversation.id, member: other.id },
            { conversation: conversation.id, member: other.id },
          ]);
          const listed = yield* store.list(Option.none(), Option.none());
          assert.deepStrictEqual(
            listed.map(({ conversation: { id } }) => id),
            [conversation.id],
          );
        }),
      );
    });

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
