import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { Agent, DecisionBrain } from "../src/agent/agent.ts";
import {
  BrainOptions,
  BrainRecord,
  BrainSpec,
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

  // Catches a damaged row that is read as a brain without an effort, which hides the damage.
  it.effect("refuses a stored brain with an effort that isn't one", () =>
    Effect.gen(function* () {
      const sound = { harness: "codex", model: "gpt-5.6-sol", effort: "xhigh" };
      for (const damaged of [
        { brain: { ...sound, effort: "" } },
        { brain: sound, decision: { model: "gpt-5.6-terra", effort: "" } },
        { brain: sound, decision: { model: "gpt-5.6-terra", options: { effort: "" } } },
      ]) {
        const refused = yield* Schema.decodeEffect(Agent)({
          name: "developer",
          ...damaged,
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

  it.effect("keeps every option in a stored record, and only the effort in a session event", () =>
    Effect.gen(function* () {
      const brain = yield* Schema.decodeEffect(StoredBrain)(stored);
      const written = yield* Schema.encodeEffect(StoredBrain)(brain);
      expect(written).toEqual(stored);
      const record = yield* Schema.encodeEffect(BrainRecord)(brain);
      expect(record).toEqual({ harness: "codex", model: "gpt-5.6-sol", effort: "high" });
      const read = yield* Schema.decodeEffect(BrainRecord)(record);
      expect(read).toEqual(
        BrainSpec.make({
          harness: Harness.make("codex"),
          model: ModelId.make("gpt-5.6-sol"),
          options: { effort: Effort.make("high") },
        }),
      );
    }),
  );

  // Catches a write that turns an unset effort into an empty text, or that leaves a key behind.
  it.effect("writes a brain without options as its harness and model alone", () =>
    Effect.gen(function* () {
      const unset = { harness: "codex", model: "gpt-5.6-sol" };
      for (const schema of [BrainSpec, StoredBrain, BrainRecord]) {
        const brain = yield* Schema.decodeEffect(schema)(unset);
        expect(brain.options).toEqual({});
        const written = yield* Schema.encodeEffect(schema)(brain);
        expect(written).toEqual(unset);
      }
    }),
  );

  it.effect("accepts options without an effort, and refuses one that is no text or switch", () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(BrainOptions);
      const unset = yield* decode({ fast: true });
      expect(unset).toEqual({ fast: true });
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
