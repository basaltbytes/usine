import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { assert, it } from "@effect/vitest";
import { Effect, Layer, Queue, Stream } from "effect";
import { collectLogs } from "../logs.ts";
import type { CodexNotification } from "../../src/harness/codex/app-server.ts";
import { codexChildLayer } from "../../src/harness/codex/codex.ts";
import { sessionChannel, subscribePiSession } from "../../src/harness/session.ts";
import { ChildBackend, ChildSessionJournal } from "../../src/runtime.ts";
import { connectionLayer, request, successfulResponses } from "./codex/fixture.ts";
import { child } from "./conversation/fixture.ts";

it.effect("keeps Pi thinking separate from the answer and logs redacted and blank skips", () => {
  const logs = collectLogs(["Info"]);
  return Effect.gen(function* () {
    const session = child("pi");
    const channel = yield* sessionChannel({ sessionId: session.id, label: "Pi test" });
    const message = fauxAssistantMessage([
      { type: "thinking", thinking: "Check the task.\n" },
      { type: "thinking", thinking: "hidden", redacted: true },
      { type: "thinking", thinking: " \n " },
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
    assert.deepStrictEqual(
      logs.records.flatMap(({ message }) =>
        Array.isArray(message) && message[0] === "Skipping a Pi thinking block" ? [message[1]] : [],
      ),
      [
        { sessionId: session.id, reason: "redacted" },
        { sessionId: session.id, reason: "no text" },
      ],
    );
  }).pipe(Effect.provide(logs.layer));
});

const codexChild = codexChildLayer.pipe(Layer.provideMerge(ChildSessionJournal.layerNoop));

it.effect(
  "records completed reasoning content or its available summary without replacing the answer",
  () => {
    const logs = collectLogs(["Info"]);
    const notifications: ReadonlyArray<CodexNotification> = [
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "reasoning", id: "r1" },
        },
      },
      ...[
        { type: "agentMessage", id: "answer", text: "Done." },
        { type: "reasoning", id: "r1", content: ["First.", "Second.\n"], summary: ["Short."] },
        { type: "reasoning", id: "r2", content: [], summary: ["Summary.", "More."] },
        { type: "reasoning", id: "r3" },
        { type: "reasoning", id: "r4", content: [], summary: [] },
        { type: "reasoning", id: "r5", content: [" \n "], summary: ["Fallback."] },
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
        const childRequest = request();
        const running = yield* (yield* ChildBackend).launch(childRequest);
        const [events, result] = yield* Effect.all([
          Stream.runCollect(running.events),
          running.result,
        ]);
        assert.strictEqual(result.message, "Done.");
        assert.deepStrictEqual(
          events.flatMap((event) => (event._tag === "ReasoningOutput" ? [event.text] : [])),
          ["First.\nSecond.\n", "Summary.\nMore.", "Fallback."],
        );
        assert.isTrue(
          logs.records.some(({ annotations }) => annotations["itemType"] === "reasoning"),
        );
        assert.deepStrictEqual(
          logs.records.flatMap(({ message }) =>
            Array.isArray(message) && message[0] === "Skipping a Codex reasoning item"
              ? [message[1]]
              : [],
          ),
          [
            { sessionId: childRequest.session.id, reason: "no text" },
            { sessionId: childRequest.session.id, reason: "no text" },
          ],
          "both missing fields and empty arrays explain why no reasoning was recorded",
        );
      }).pipe(
        Effect.provide(codexChild.pipe(Layer.provideMerge(server), Layer.provideMerge(logs.layer))),
      ),
    );
  },
);
