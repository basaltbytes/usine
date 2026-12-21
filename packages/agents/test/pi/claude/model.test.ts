import { assert, it } from "@effect/vitest";
import { EFFORTS } from "@usine/core/agent/brain";
import { Effect, Layer, Schema } from "effect";
import {
  ClaudeSdk,
  type ClaudeQueryOptions,
  type ClaudeUserMessage,
} from "../../../src/harness/claude/claude.ts";
import { ChildBackend, UnknownModelError, UnsupportedEffortError } from "../../../src/runtime.ts";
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

const opus = {
  value: "claude-opus-5-6",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  supportsThinkingOff: false,
};
const sonnet = {
  value: "sonnet",
  resolvedModel: "claude-sonnet-4-6",
  supportedEffortLevels: ["low", "medium", "high"],
  supportsThinkingOff: true,
};

it.effect.each([
  {
    model: opus.value,
    models: [{ value: "default", resolvedModel: opus.value, supportsThinkingOff: true }, opus],
    effort: "off",
    supported: opus.supportedEffortLevels,
  },
  {
    model: sonnet.resolvedModel,
    models: [sonnet, { value: "default", resolvedModel: sonnet.resolvedModel }],
    effort: "max",
    supported: ["low", "medium", "high", "off"],
  },
] as const)(
  "rejects $effort for $model before sending the prompt",
  ({ model, models, effort, supported }) => {
    let input: AsyncIterator<ClaudeUserMessage> | undefined;
    const sdk = Layer.succeed(ClaudeSdk)({
      open: (messages) => {
        input = messages[Symbol.asyncIterator]();
        return scripted([], models);
      },
    });
    return Effect.gen(function* () {
      const backend = yield* ChildBackend;
      const error = yield* Effect.flip(backend.launch(request(model, { effort })));
      const matchesError = Schema.is(UnsupportedEffortError)(error);
      assert(matchesError);
      assert.strictEqual(error.model, model);
      assert.strictEqual(error.effort, effort);
      assert.deepStrictEqual(error.supported, supported);
      const messages = input;
      assert(messages !== undefined);
      const first = yield* Effect.promise(() => messages.next());
      assert.isTrue(first.done);
    }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
  },
);

it.effect.each([
  { model: opus.value, entry: opus, effort: "high", sent: "high" },
  { model: sonnet.resolvedModel, entry: sonnet, effort: "minimal", sent: "low" },
  {
    model: "haiku",
    entry: { value: "haiku", supportsEffort: false, supportedEffortLevels: [] },
    effort: "max",
    sent: "max",
  },
] as const)("launches $model with $effort and sends $sent", ({ model, entry, effort, sent }) => {
  let level: ClaudeQueryOptions["effort"];
  const sdk = Layer.succeed(ClaudeSdk)({
    open: (_input, options) => {
      level = options.effort;
      return scripted([rateLimitEvent], [entry]);
    },
  });
  return Effect.gen(function* () {
    yield* (yield* ChildBackend).launch(request(model, { effort }));
    assert.strictEqual(level, sent);
  }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
});

it.effect.each(EFFORTS)("allows %s when Claude omits effort capabilities", (effort) => {
  const sdk = Layer.succeed(ClaudeSdk)({ open: () => scripted([rateLimitEvent]) });
  return Effect.gen(function* () {
    yield* (yield* ChildBackend).launch(request("claude-sonnet-4-6", { effort }));
  }).pipe(Effect.scoped, Effect.provide(claudeChild.pipe(Layer.provide(sdk))));
});
