import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { ClaudeSdk } from "../../../src/harness/claude/claude.ts";
import { ChildBackend } from "../../../src/runtime.ts";
import { claudeChild, request, scripted } from "./fixture.ts";

it.effect.each([
  { result: "a turn with an empty result", fields: { result: "", num_turns: 3 } },
  {
    result: "a notification's turn with a blank result",
    fields: { result: " \n", num_turns: 1, origin: { kind: "task-notification" } },
  },
])("fails a session that ends on $result", ({ fields }) => {
  const sdk = Layer.succeed(ClaudeSdk)({
    open: () => scripted([{ type: "result", subtype: "success", ...fields }]),
  });
  return Effect.scoped(
    Effect.gen(function* () {
      const session = yield* (yield* ChildBackend).launch(request());
      const failure = yield* Effect.flip(session.result);
      assert.strictEqual(failure._tag, "AgentResultError");
      assert.strictEqual(failure.message, "The agent session ended without an answer");
    }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
  );
});
