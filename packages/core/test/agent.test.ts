import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { Agent, DecisionBrain } from "../src/agent/agent.ts";
import {
  BrainOptions,
  BrainSpec,
  BrainView,
  Effort,
  Harness,
  ModelId,
  StoredBrain,
} from "../src/agent/brain.ts";

describe("Agent", () => {
  it.effect("decodes a stored Agent that has the removed parent and coordinator keys", () =>
    Effect.gen(function* () {
      // Runs, queued Events, and RunSpecs that earlier versions stored keep these keys.
      const stored = yield* Schema.decodeUnknownEffect(Agent)({
        name: "developer",
        brain: { harness: "codex", model: "gpt-5.6-sol", effort: "xhigh" },
        parentModel: "openai-codex/gpt-5.6-terra",
        parentEffort: "high",
        coordinator: "session",
        decision: { model: "gpt-5.6-terra", effort: "low" },
        persona: "Implement the issue.",
      });
      expect(stored.decision).toEqual(
        Option.some(
          DecisionBrain.make({
            model: ModelId.make("gpt-5.6-terra"),
            options: { effort: Effort.make("low") },
          }),
        ),
      );
      expect(stored.brain.options).toEqual({ effort: "xhigh" });
      // What this version writes next has the options, and reads back the same.
      const written = yield* Schema.encodeEffect(Agent)(stored);
      expect(written).toMatchObject({
        brain: { harness: "codex", model: "gpt-5.6-sol", options: { effort: "xhigh" } },
        decision: { model: "gpt-5.6-terra", options: { effort: "low" } },
      });
      const again = yield* Schema.decodeEffect(Agent)(written);
      expect(again).toEqual(stored);
    }),
  );

  // Catches a store read that dies on a damaged row instead of failing with what is wrong in it.
  it.effect("refuses a stored decision brain without an effort in either place", () =>
    Effect.gen(function* () {
      for (const decision of [
        { model: "gpt-5.6-terra", effort: "" },
        { model: "gpt-5.6-terra", options: {} },
      ]) {
        const refused = yield* Schema.decodeUnknownEffect(Agent)({
          name: "developer",
          brain: { harness: "codex", model: "gpt-5.6-sol", effort: "xhigh" },
          decision,
          persona: "Implement the issue.",
        }).pipe(Effect.flip);
        expect(refused.message).toContain("effort");
      }
    }),
  );
});

describe("BrainSpec", () => {
  const stored = {
    harness: "codex",
    model: "gpt-5.6-sol",
    options: { effort: "high", fast: true, tier: "flex" },
  };

  it.effect("keeps every option in a stored record, and shows only the effort in a view", () =>
    Effect.gen(function* () {
      const brain = yield* Schema.decodeEffect(StoredBrain)(stored);
      const written = yield* Schema.encodeEffect(StoredBrain)(brain);
      expect(written).toEqual(stored);
      const view = yield* Schema.encodeEffect(BrainView)(brain);
      expect(view).toEqual({ harness: "codex", model: "gpt-5.6-sol", effort: "high" });
      const shown = yield* Schema.decodeEffect(BrainView)(view);
      expect(shown).toEqual(
        BrainSpec.make({
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-5.6-sol"),
          options: { effort: Effort.make("high") },
        }),
      );
      expect(shown.effort).toBe("high");
    }),
  );

  it.effect("refuses options without an effort, and an option that is no text or switch", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(BrainOptions);
      const missing = yield* decode({ fast: true }).pipe(Effect.flip);
      expect(missing.message).toContain('["effort"]');
      const number = yield* decode({ effort: "high", budget: 3 }).pipe(Effect.flip);
      expect(number.message).toContain('["budget"]');
    }),
  );
});

describe("Effort", () => {
  it.effect.each(["x", "😀"])("accepts at most 64 characters of %s", (character) =>
    Effect.gen(function* () {
      const longest = yield* Schema.decodeEffect(Effort)(character.repeat(64));
      expect(longest).toBe(character.repeat(64));
      const tooLong = yield* Schema.decodeEffect(Effort)(character.repeat(65)).pipe(Effect.flip);
      expect(tooLong.message).toContain("Expected an effort of at most 64 characters");
    }),
  );

  it.effect("refuses a blank effort with a message that names the problem", () =>
    Effect.gen(function* () {
      const blank = yield* Schema.decodeEffect(Effort)(" ").pipe(Effect.flip);
      expect(blank.message).toContain("Expected a non-empty effort");
    }),
  );
});
