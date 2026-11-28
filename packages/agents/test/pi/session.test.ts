import { assert, describe, it } from "@effect/vitest";
import { ToolFinished, ToolStarted } from "@usine/core/agent/session";
import { Effect, Queue } from "effect";
import { sessionChannel } from "../../src/harness/session.ts";
import { child } from "./conversation/fixture.ts";

describe("the session channel's tool calls in flight", () => {
  it.effect("records the calls that started and haven't finished, in start order", () =>
    Effect.gen(function* () {
      const session = child("in-flight");
      const channel = yield* sessionChannel({ sessionId: session.id, label: "Channel test" });
      const started = (callId: string, tool: string) =>
        ToolStarted.make({ session, callId, tool, input: null });
      const finished = (callId: string, tool: string) =>
        ToolFinished.make({ session, callId, tool, output: "ok", isError: false });
      const inFlight = channel.toolsInFlight.pipe(
        Effect.map((calls) => calls.map(({ callId, tool }) => `${callId}:${tool}`)),
      );

      yield* channel.restoreToolsInFlight([{ callId: "restored", tool: "bash" }]);
      const restored = yield* inFlight;
      assert.deepStrictEqual(restored, ["restored:bash"]);

      yield* channel.emit(started("call-1", "read"));
      assert.isTrue(channel.emitUnsafe(started("call-2", "edit")));
      const running = yield* inFlight;
      assert.deepStrictEqual(running, ["restored:bash", "call-1:read", "call-2:edit"]);

      yield* channel.emit(started("call-1", "search"));
      const renamed = yield* inFlight;
      assert.deepStrictEqual(
        renamed,
        ["restored:bash", "call-1:search", "call-2:edit"],
        "a second ToolStarted with the same call ID renames the call in place",
      );

      yield* channel.emit(finished("call-1", "read"));
      assert.isTrue(channel.emitUnsafe(finished("restored", "bash")));
      yield* channel.emit(finished("unknown-call", "bash"));
      const remaining = yield* inFlight;
      assert.deepStrictEqual(remaining, ["call-2:edit"]);

      const ended = yield* channel.endToolsInFlight;
      const after = yield* inFlight;
      assert.deepStrictEqual(ended, [{ callId: "call-2", tool: "edit" }]);
      assert.deepStrictEqual(after, []);

      const calls = yield* channel.toolCalls;
      const results = yield* channel.toolResults;
      const events = yield* Queue.clear(channel.events);
      assert.strictEqual(calls, 3, "a restored call emits no ToolStarted event");
      assert.strictEqual(results, 3);
      assert.deepStrictEqual(
        events.map((event) => event._tag),
        [
          "ToolStarted",
          "ToolStarted",
          "ToolStarted",
          "ToolFinished",
          "ToolFinished",
          "ToolFinished",
        ],
      );
    }),
  );
});
