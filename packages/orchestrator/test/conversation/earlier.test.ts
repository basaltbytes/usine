// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { type SupervisorPlacementService, SupervisorSeat } from "@usine/agents/supervisor";
import { RequestPermissions } from "@usine/core/access";
import {
  ConversationId,
  defaultFormat,
  isAttachedMessage,
  MemberMessage,
  MessageBody,
  MessageSequence,
  SupervisorMessage,
  TurnId,
} from "@usine/core/conversation";
import { DateTime, Deferred, Effect, Option, Ref, Schema } from "effect";
import { Conversations } from "../../src/conversation/conversations.ts";
import { EARLIER_LIMIT, earlierPart } from "../../src/conversation/earlier.ts";
import { turnView } from "../../src/conversation/projection.ts";
import {
  ada,
  as,
  conversations,
  grace,
  memoryStore,
  message,
  operator,
  request,
  until,
} from "./fixture.ts";
import { available, script, seat } from "./harness.ts";

const Line = Schema.fromJsonString(
  Schema.Struct({
    role: Schema.String,
    author: Schema.optionalKey(Schema.String),
    text: Schema.String,
    attachments: Schema.String.pipe(Schema.Array, Schema.optionalKey),
  }),
);

/** The messages in the earlier part of `prompt`, oldest first. */
const earlierOf = (prompt: string) => {
  const lines = prompt.split("\n");
  return Effect.forEach(
    lines.slice(
      lines.indexOf("<usine-earlier-messages>") + 1,
      lines.indexOf("</usine-earlier-messages>"),
    ),
    (line) => Schema.decodeEffect(Line)(line),
  );
};

/** A placement whose saved session is missing at the turn numbered `lost`. */
const losingSession = (lost: number) =>
  Effect.gen(function* () {
    const opened = yield* Ref.make(0);
    return {
      ...available,
      open: () =>
        Ref.updateAndGet(opened, (count) => count + 1).pipe(
          Effect.map((count) => SupervisorSeat.make({ ...seat, restored: count !== lost })),
        ),
    } satisfies SupervisorPlacementService;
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
          assert.deepStrictEqual(
            all.turns.map((turn) => turnView(turn).notice?.message),
            [
              undefined,
              undefined,
              undefined,
              "The supervisor started a new session. Earlier messages were sent again, without tool results.",
              undefined,
            ],
          );
        }).pipe(Effect.provideService(RequestPermissions, operator), Effect.provide(layer));
      }).pipe(Effect.scoped),
  );

  it.effect("keeps the newest messages whole up to the limit and counts the ones left out", () =>
    Effect.gen(function* () {
      const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 24, 9));
      const fields = (sequence: number, text: string) => ({
        conversation: ConversationId.make("c1"),
        sequence: MessageSequence.make(sequence),
        turn: TurnId.make(`t${sequence}`),
        format: defaultFormat,
        body: MessageBody.make(text),
        createdAt: at,
      });
      const asked = (sequence: number, text: string) =>
        MemberMessage.make({ ...fields(sequence, text), role: "member", author: ada.login });
      const long = "x".repeat(60_000);
      const messages = [
        asked(1, "first"),
        SupervisorMessage.make({ ...fields(2, long), role: "supervisor" }),
        asked(3, long),
        asked(4, "last"),
      ];
      const part = yield* earlierPart(messages);
      assert(Option.isSome(part));
      const { text, sent, leftOut } = part.value;
      assert.deepStrictEqual([sent, leftOut], [2, 2]);
      assert.include(text, "\n2 older messages were left out to fit the context.\n");
      const kept = yield* earlierOf(text);
      assert.deepStrictEqual(
        kept.map((entry) => entry.text),
        [long, "last"],
      );
      assert.isBelow(text.length, EARLIER_LIMIT + 1_000);
    }),
  );
});
