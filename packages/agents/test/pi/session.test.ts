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

      yield* channel.restoreToolsInFlight([{ callId: "restored", tool: "bash" }]);
      assert.deepStrictEqual(yield* channel.toolsInFlight, [{ callId: "restored", tool: "bash" }]);
      assert.strictEqual(yield* channel.toolCalls, 0);

      yield* channel.emit(started("call-1", "read"));
      assert.isTrue(channel.emitUnsafe(started("call-2", "edit")));
      assert.deepStrictEqual(yield* channel.toolsInFlight, [
        { callId: "restored", tool: "bash" },
        { callId: "call-1", tool: "read" },
        { callId: "call-2", tool: "edit" },
      ]);

      yield* channel.emit(finished("call-1", "read"));
      assert.isTrue(channel.emitUnsafe(finished("restored", "bash")));
      yield* channel.emit(finished("unknown-call", "bash"));
      assert.deepStrictEqual(yield* channel.toolsInFlight, [{ callId: "call-2", tool: "edit" }]);

      assert.deepStrictEqual(yield* channel.endToolsInFlight, [{ callId: "call-2", tool: "edit" }]);
      assert.deepStrictEqual(yield* channel.toolsInFlight, []);
      assert.strictEqual(yield* channel.toolCalls, 2);
      assert.strictEqual(yield* channel.toolResults, 3);
      assert.deepStrictEqual(
        (yield* Queue.clear(channel.events)).map((event) => event._tag),
        ["ToolStarted", "ToolStarted", "ToolFinished", "ToolFinished", "ToolFinished"],
      );
    }),
  );
});
