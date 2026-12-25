import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { Agent, DecisionBrain } from "../src/agent/agent.ts";
import { Effort, ModelId } from "../src/agent/brain.ts";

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
          DecisionBrain.make({ model: ModelId.make("gpt-5.6-terra"), effort: Effort.make("low") }),
        ),
      );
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
