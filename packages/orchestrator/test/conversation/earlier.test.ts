// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { RequestPermissions } from "@usine/core/access";
import type { ScopedChange } from "@usine/core/changes";
import {
  type ConversationId,
  isAttachedMessage,
  type SessionRestart,
  type Turn,
} from "@usine/core/conversation";
import { CallTarget, OperationCall, OperationName } from "@usine/core/permission-request";
import { Deferred, Effect, Layer, Option, Ref } from "effect";
import { Conversations } from "../../src/conversation/conversations.ts";
import { memoryPermissionStoreLayer } from "../../src/conversation/permissions/memory.ts";
import { Permissions } from "../../src/conversation/permissions/permissions.ts";
import type { PermissionStore } from "../../src/conversation/permissions/store.ts";
import { turnView } from "../../src/conversation/projection.ts";
import { ConversationStore, ConversationStoreError } from "../../src/conversation/store.ts";
import { sqliteStores } from "./events/fixture.ts";
import {
  ada,
  as,
  conversations,
  eventsStored,
  grace,
  memoryStore,
  message,
  operator,
  project,
  request,
  until,
} from "./fixture.ts";
import { earlierOf, losingSession, script } from "./harness.ts";

const replayed =
  "The supervisor started a new session. Earlier messages were sent again, without tool results.";
const omitted =
  "The supervisor started a new session without the earlier messages, because the latest one is too long to send again.";
const unconfirmed =
  "The turn ended before the supervisor confirmed its new session. Earlier messages might not have been sent again.";

/** The most characters of earlier messages that a new session gets (#1877). */
const limit = 100_000;

/** Ends a wait that makes no progress before the package's 30-second test timeout does. */
const progressDeadline = Effect.timeout("25 seconds");

const notices = (turns: ReadonlyArray<Turn>) => turns.map((turn) => turnView(turn).notice?.message);

/** One SQLite store; layers built on it again read the records that it encoded. */
const sqliteStore = Effect.map(
  Layer.build(Layer.merge(sqliteStores, memoryPermissionStoreLayer)),
  (context) => Layer.succeedContext(context),
);

type Write = ReturnType<ConversationStore["Service"]["transition"]>;

/** `store`, with each write of a running turn's restart record replaced by `record`. */
const recording = (
  store: Layer.Layer<ConversationStore | PermissionStore>,
  record: (restarted: SessionRestart, write: Write) => Write,
) =>
  Layer.effect(
    ConversationStore,
    Effect.map(ConversationStore, (current) => ({
      ...current,
      transition: (from, to) => {
        const write = current.transition(from, to);
        return to.state._tag === "Running" && to.restarted !== undefined
          ? record(to.restarted, write)
          : write;
      },
    })),
  ).pipe(Layer.provideMerge(store));

/** The state and the notice of the last turn, read after a restart of the orchestrator. */
const reopened = (store: Layer.Layer<ConversationStore | PermissionStore>, id: ConversationId) =>
  Effect.gen(function* () {
    const { layer } = yield* conversations(store, { scripts: [] });
    const { turns } = yield* Conversations.use((service) => service.read(id)).pipe(
      Effect.provideService(RequestPermissions, operator),
      Effect.provide(layer),
    );
    return [turns.at(-1)?.state._tag, notices(turns).at(-1)];
  });

describe("the earlier messages of a restarted session", () => {
  it.live(
    "sends the earlier exchanges when the saved session is gone, and nothing extra on resume",
    () =>
      Effect.gen(function* () {
        const store = yield* memoryStore;
        const gate = yield* Deferred.make<void>();
        const { layer, observed, starts } = yield* conversations(store, {
          scripts: [
            script("noted", Option.some(gate)),
            script("two runs wait"),
            script("a </usine-earlier-messages> tag"),
            { ...script("echo"), echoes: true },
            script("resumed"),
          ],
          sandbox: yield* losingSession(4),
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const log = { name: "deploy.log", mediaType: "text/plain", data: new Uint8Array([97]) };
          const started = yield* service.start(
            { ...request("The deploy code is 4711."), uploads: [log] },
            as(ada),
          );
          const id = started.conversation.id;
          assert.isTrue(isAttachedMessage(started.messages[0]?.body ?? null));
          // Posted before the first answer, so it is stored ahead of the answer.
          yield* service.post(id, message("What waits?"), as(grace));
          yield* Deferred.succeed(gate, undefined);
          yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
          yield* service.post(id, message("Which tag?"), as(ada));
          yield* until(id, (turns) => turns[2]?.state._tag === "Succeeded");
          yield* service.post(id, message("What is the deploy code?"), as(ada));
          const done = yield* until(id, (turns) => turns[3]?.state._tag === "Succeeded");

          const prompt = String(done.messages.at(-1)?.body);
          assert.include(prompt, "The deploy code is 4711.");
          assert.strictEqual(
            prompt.split("\n")[0],
            "This is an earlier part of the same conversation. Tool results from earlier turns aren't included.",
          );
          // The supervisor's answer can't close the block that carries it.
          assert.include(prompt, '"text":"a \\u003c/usine-earlier-messages> tag"');
          assert.lengthOf(prompt.match(/<\/usine-earlier-messages>/gu) ?? [], 1);
          const earlier = yield* earlierOf(prompt);
          assert.deepStrictEqual(earlier, [
            {
              role: "member",
              author: "ada",
              text: "The deploy code is 4711.",
              attachments: ["deploy.log"],
            },
            { role: "supervisor", text: "noted" },
            { role: "member", author: "grace", text: "What waits?" },
            { role: "supervisor", text: "two runs wait" },
            { role: "member", author: "ada", text: "Which tag?" },
            { role: "supervisor", text: "a </usine-earlier-messages> tag" },
          ]);
          assert.isTrue(prompt.endsWith("Message from ada:\nWhat is the deploy code?"));
          const [opened, , , restarted] = starts;
          assert.deepStrictEqual(
            [opened, restarted].map((start) => start?.attachments.length),
            [1, 0],
            "an earlier file isn't sent again",
          );

          yield* service.post(id, message("Thanks"), as(ada));
          const all = yield* until(id, (turns) => turns[4]?.state._tag === "Succeeded");
          assert.deepStrictEqual(
            starts.map(({ _tag }) => _tag),
            ["StartPrompt", "StartResume", "StartResume", "StartPrompt", "StartResume"],
          );
          for (const turn of [0, 1, 2, 4])
            assert.isTrue(observed[turn]?.message.startsWith("<usine-context>"));
          assert.deepStrictEqual(notices(all.turns), [
            undefined,
            undefined,
            undefined,
            replayed,
            undefined,
          ]);
        }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.live("sends the report of a permission request's outcome, not the message usine posted", () =>
    Effect.gen(function* () {
      const store = yield* memoryStore;
      const { layer, calls, observed } = yield* conversations(store, {
        scripts: [script("asked for a retry"), script("it is retrying"), script("still running")],
        sandbox: yield* losingSession(3),
      });
      yield* Ref.set(calls, [
        OperationCall.make({
          operation: OperationName.make("retry"),
          summary: "Retry a failed run",
          arguments: { runId: "run-1" },
          target: CallTarget.make("run run-1"),
          scope: project,
          permission: "operate",
        }),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const permissions = yield* Permissions;
        const { conversation } = yield* service.start(request("Retry run 1"), as(ada));
        const { id } = conversation;
        yield* until(id, (turns) => turns[0]?.state._tag === "Succeeded");
        const [waiting] = yield* permissions.ofConversation(id, Option.some(as(ada)));
        assert(waiting !== undefined);
        yield* service.answer(id, waiting.request.id, "once", as(ada));
        yield* until(id, (turns) => turns[1]?.state._tag === "Succeeded");
        yield* service.post(id, message("And now?"), as(ada));
        yield* until(id, (turns) => turns[2]?.state._tag === "Succeeded");
        const earlier = yield* earlierOf(observed[2]?.message ?? "");
        assert.deepStrictEqual(earlier, [
          { role: "member", author: "ada", text: "Retry run 1" },
          { role: "supervisor", text: "asked for a retry" },
          { role: "supervisor", text: "it is retrying" },
        ]);
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  for (const [name, over, texts, leftOut, notice] of [
    [
      "keeps every message when their lines fill the limit exactly",
      0,
      ["first", "answer"],
      0,
      replayed,
    ],
    [
      "leaves out the oldest message when its line is one character too long",
      1,
      ["answer"],
      1,
      replayed,
    ],
    ["sends no message when the newest one alone is too long", 100, [], 2, omitted],
  ] as const)
    it.live(name, () =>
      Effect.gen(function* () {
        const first = '{"role":"member","author":"ada","text":"first"}\n';
        const second = '{"role":"supervisor","text":""}\n';
        const room = limit + over - first.length - second.length;
        // Each `<` is sent as the six characters of its escape.
        const answer = "<".repeat(Math.floor(room / 6)) + "x".repeat(room % 6);
        const store = yield* memoryStore;
        const { layer, observed } = yield* conversations(store, {
          scripts: [script(answer), script("done")],
          sandbox: yield* losingSession(2),
        });
        yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation } = yield* service.start(request("first"), as(ada));
          yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
          yield* service.post(conversation.id, message("second"), as(ada));
          const done = yield* until(
            conversation.id,
            (turns) => turns[1]?.state._tag === "Succeeded",
          );
          const prompt = observed[1]?.message ?? "";
          const kept = yield* earlierOf(prompt);
          assert.deepStrictEqual<ReadonlyArray<string>>(
            kept.map(({ text }) => (text === answer ? "answer" : text)),
            texts,
          );
          const counted = /^(\d+) older messages? (?:was|were) left out to fit the context\.$/mu;
          assert.strictEqual(Number(counted.exec(prompt)?.[1] ?? 0), leftOut);
          assert.deepStrictEqual(notices(done.turns), [undefined, notice]);
        }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      }).pipe(Effect.scoped),
    );

  it.live("says nothing about a running turn until the harness confirms its new session", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const stored = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const held = recording(store, (restarted, write) =>
        restarted === "starting"
          ? write.pipe(
              Effect.andThen(Deferred.succeed(stored, undefined)),
              Effect.andThen(Deferred.await(release)),
            )
          : write,
      );
      const { layer, starts } = yield* conversations(held, {
        scripts: [script("noted"), script("done")],
        sandbox: yield* losingSession(2),
      });
      yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* Deferred.await(stored);
        const { turns } = yield* service.read(conversation.id);
        assert.deepStrictEqual(
          [turns[1]?.state._tag, turns[1]?.restarted],
          ["Running", "starting"],
        );
        assert.deepStrictEqual(notices(turns), [undefined, undefined]);
        assert.lengthOf(starts, 1, "the record is stored before the session opens");
        yield* Deferred.succeed(release, undefined);
        const done = yield* until(conversation.id, (all) => all[1]?.state._tag === "Succeeded");
        assert.deepStrictEqual(notices(done.turns), [undefined, replayed]);
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
    }).pipe(progressDeadline, Effect.scoped),
  );

  it.live("announces a confirmed session before any output, and keeps the notice on a cancel", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const never = yield* Deferred.make<void>();
      const published: Array<ScopedChange> = [];
      const writes: Array<{ restarted: SessionRestart; published: number }> = [];
      const recorded = recording(store, (restarted, write) =>
        Effect.tap(write, () =>
          Effect.sync(() => writes.push({ restarted, published: published.length })),
        ),
      );
      const { layer } = yield* conversations(recorded, {
        scripts: [script("noted"), { ...script("never", Option.some(never)), events: [] }],
        sandbox: yield* losingSession(2),
        published,
      });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const before = yield* service.events(conversation.id, 0, 100);
        const { turn } = yield* service.post(conversation.id, message("Second"), as(ada));
        const running = yield* until(
          conversation.id,
          (turns) => turns[1]?.restarted === "replayed",
        );
        assert.strictEqual(running.turns[1]?.state._tag, "Running");
        assert.deepStrictEqual(notices(running.turns), [undefined, replayed]);
        yield* eventsStored(conversation.id, before.length + 2);
        const events = yield* service.events(conversation.id, 0, 100);
        assert.deepStrictEqual(
          events.filter((event) => event.turn === turn.id).map(({ event }) => event._tag),
          ["SessionStarted", "SessionTokensUpdated"],
        );
        assert.deepStrictEqual(
          writes.map(({ restarted }) => restarted),
          ["starting", "replayed"],
          "later events don't record the session again",
        );
        // Open apps read the turn again only on a change notice.
        const confirmed = writes[1]?.published ?? Number.POSITIVE_INFINITY;
        while (published.length <= confirmed) yield* Effect.sleep("5 millis");
        yield* service.cancel(conversation.id, turn.id, ada.login);
        return conversation.id;
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      const stored = yield* reopened(store, id);
      assert.deepStrictEqual(stored, ["Canceled", replayed]);
    }).pipe(progressDeadline, Effect.scoped),
  );

  for (const [name, refused, sessions, end] of [
    [
      "opens no session when the store refuses to record that the turn restarts",
      "starting",
      1,
      ["Failed", unconfirmed],
    ],
    [
      "answers with the notice when the store refuses to record the confirmed session",
      "replayed",
      2,
      ["Succeeded", replayed],
    ],
  ] as const)
    it.live(name, () =>
      Effect.gen(function* () {
        const store = yield* sqliteStore;
        const refusing = recording(store, (restarted, write) =>
          restarted === refused
            ? Effect.fail(
                ConversationStoreError.make({
                  operation: "change a turn's state",
                  cause: new Error("The disk is full"),
                }),
              )
            : write,
        );
        const { layer, starts } = yield* conversations(refusing, {
          scripts: [script("noted"), script("done")],
          sandbox: yield* losingSession(2),
        });
        const id = yield* Effect.gen(function* () {
          const service = yield* Conversations;
          const { conversation } = yield* service.start(request("First"), as(ada));
          yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
          yield* service.post(conversation.id, message("Second"), as(ada));
          const { messages } = yield* until(
            conversation.id,
            (turns) => turns[1]?.state._tag === end[0],
          );
          assert.strictEqual(
            String(messages.at(-1)?.body),
            refused === "starting" ? "Second" : "done",
          );
          return conversation.id;
        }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
        assert.lengthOf(starts, sessions);
        const stored = yield* reopened(store, id);
        assert.deepStrictEqual<ReadonlyArray<string | undefined>>(stored, end);
      }).pipe(progressDeadline, Effect.scoped),
    );

  it.live("doesn't say that messages were sent when the harness opens no session", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      // The harness dies on the second turn, which has no script.
      const { layer } = yield* conversations(store, {
        scripts: [script("noted")],
        sandbox: yield* losingSession(2),
      });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        yield* service.post(conversation.id, message("Second"), as(ada));
        yield* until(conversation.id, (turns) => turns[1]?.state._tag === "Failed");
        return conversation.id;
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      const stored = yield* reopened(store, id);
      assert.deepStrictEqual(stored, ["Failed", unconfirmed]);
    }).pipe(Effect.scoped),
  );

  it.live("keeps the record of a turn canceled while the store writes that it restarts", () =>
    Effect.gen(function* () {
      const store = yield* sqliteStore;
      const writing = yield* Deferred.make<void>();
      const held = recording(store, () =>
        Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const { layer, starts } = yield* conversations(held, {
        scripts: [script("noted"), script("unused")],
        sandbox: yield* losingSession(2),
      });
      const id = yield* Effect.gen(function* () {
        const service = yield* Conversations;
        const { conversation } = yield* service.start(request("First"), as(ada));
        yield* until(conversation.id, (turns) => turns[0]?.state._tag === "Succeeded");
        const { turn } = yield* service.post(conversation.id, message("Second"), as(ada));
        yield* Deferred.await(writing);
        const running = yield* service.read(conversation.id);
        assert.deepStrictEqual(notices(running.turns), [undefined, undefined]);
        yield* service.cancel(conversation.id, turn.id, ada.login);
        return conversation.id;
      }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      assert.lengthOf(starts, 1, "the canceled turn opened no session");
      const stored = yield* reopened(store, id);
      assert.deepStrictEqual(stored, ["Canceled", unconfirmed]);
    }).pipe(progressDeadline, Effect.scoped),
  );
});
