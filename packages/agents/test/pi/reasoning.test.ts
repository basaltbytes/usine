import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Queue, Stream } from "effect";
import { sessionEventsFrom } from "../../src/harness/claude/codec.ts";
import type { CodexNotification } from "../../src/harness/codex/app-server.ts";
import { codexChildLayer } from "../../src/harness/codex/codex.ts";
import { sessionChannel, subscribePiSession } from "../../src/harness/session.ts";
import { ChildBackend, ChildSessionJournal } from "../../src/runtime.ts";
import { connectionLayer, request, successfulResponses } from "./codex/fixture.ts";
import { child } from "./conversation/fixture.ts";

it("keeps Claude's assistant thinking in block order and skips redacted blocks", () => {
  const session = child("claude");
  const thinking = "Check the lane.\nThen the task.\n";
  const content = [
    { type: "thinking", thinking, signature: "signature" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "text", text: "Done." },
  ];
  const events = sessionEventsFrom({ type: "assistant", message: { content } }, session, []);
  assert.deepStrictEqual(
    events.map((event) => event._tag),
    ["ReasoningOutput", "TextOutput"],
  );
  assert.strictEqual(events.find((event) => event._tag === "ReasoningOutput")?.text, thinking);
  assert.isEmpty(sessionEventsFrom({ type: "user", message: { content } }, session, []));
});

it.effect("keeps Pi thinking separate from the answer and omits redacted content", () =>
  Effect.gen(function* () {
    const session = child("pi");
    const channel = yield* sessionChannel({ sessionId: session.id, label: "Pi test" });
    const message = fauxAssistantMessage([
      { type: "thinking", thinking: "Check the task.\n" },
      { type: "thinking", thinking: "hidden", redacted: true },
      { type: "text", text: "Done." },
    ]);
    const subscription = yield* subscribePiSession(
      {
        messages: [message],
        subscribe: (listener) => {
          listener({ type: "message_end", message });
          return () => undefined;
        },
        abort: () => Promise.resolve(),
        dispose: () => undefined,
        prompt: () => Promise.resolve(),
        steer: () => Promise.resolve(),
      },
      session,
      channel,
    );
    const events = yield* Queue.clear(channel.events);
    assert.deepStrictEqual(
      events.flatMap((event) => (event._tag === "ReasoningOutput" ? [event.text] : [])),
      ["Check the task.\n"],
    );
    assert.strictEqual(subscription.lastText(), "Done.");
  }),
);

const codexChild = codexChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop));

it.effect(
  "records completed reasoning content or its available summary without replacing the answer",
  () => {
    const notifications: ReadonlyArray<CodexNotification> = [
      ...[
        { type: "agentMessage", id: "answer", text: "Done." },
        { type: "reasoning", id: "r1", content: ["First.", "Second.\n"], summary: ["Short."] },
        { type: "reasoning", id: "r2", content: [], summary: ["Summary.", "More."] },
        { type: "reasoning", id: "r3" },
      ].map((item) => ({
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item },
      })),
      {
        method: "turn/completed",
        params: { turn: { id: "turn-1", status: "completed", error: null } },
      },
    ];
    const server = connectionLayer(
      successfulResponses([{ id: "gpt-5.6-terra", model: "gpt-5.6-terra" }]),
      notifications,
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const running = yield* (yield* ChildBackend).launch(request());
        const [events, result] = yield* Effect.all([
          Stream.runCollect(running.events),
          running.result,
        ]);
        assert.strictEqual(result.message, "Done.");
        assert.deepStrictEqual(
          events.flatMap((event) => (event._tag === "ReasoningOutput" ? [event.text] : [])),
          ["First.\nSecond.\n", "Summary.\nMore."],
        );
      }).pipe(Effect.provide(codexChild.pipe(Layer.provideMerge(server)))),
    );
  },
);
