import { assert, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { ClaudeSdk, type ClaudeQueryOptions } from "../../../src/harness/claude/claude.ts";
import { ChildBackend, UnknownModelError } from "../../../src/runtime.ts";
import { claudeChild, rateLimitEvent, request, scripted } from "./fixture.ts";

it.effect("rejects an unknown model through the typed channel before sending the prompt", () => {
  let closed = false;
  const sdk = Layer.succeed(ClaudeSdk)({
    open: () => ({
      ...scripted([], [{ value: "haiku", resolvedModel: "claude-haiku-4-5" }]),
      close: () => {
        closed = true;
      },
    }),
  });

  return Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const backend = yield* ChildBackend;
        const error = yield* Effect.flip(backend.launch(request("claude-never-existed")));
        const matchesError = Schema.is(UnknownModelError)(error);
        assert(matchesError);
        assert.strictEqual(error.model, "claude-never-existed");
      }).pipe(Effect.provide(claudeChild.pipe(Layer.provideMerge(sdk)))),
    );
    assert.strictEqual(closed, true);
  });
});

it.effect.each([
  { effort: "persistent", sent: { effort: "persistent", thinking: { type: "adaptive" } } },
  { effort: "off", sent: { effort: undefined, thinking: { type: "disabled" } } },
] as const)("sends the effort $effort to Claude Code as $sent", ({ effort, sent }) => {
  let options: ClaudeQueryOptions | undefined;
  const sdk = Layer.succeed(ClaudeSdk)({
    open: (_input, opened) => {
      options = opened;
      return scripted([rateLimitEvent]);
    },
  });
  return Effect.gen(function* () {
    yield* (yield* ChildBackend).launch(request("claude-sonnet-4-6", { effort }));
    assert.deepStrictEqual<unknown>({ effort: options?.effort, thinking: options?.thinking }, sent);
  }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
});
