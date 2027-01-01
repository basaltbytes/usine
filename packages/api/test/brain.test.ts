import { assert, describe, it } from "@effect/vitest";
import { type BrainOptions, BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { decodeModelCatalog } from "@usine/core/agent/model-catalog";
import { Result } from "effect";
import { brainView } from "../src/brain.ts";

const catalog = Result.getOrThrow(
  decodeModelCatalog({
    codex: {
      options: [
        { id: "effort", label: "Effort", kind: "select", choices: [{ id: "low", label: "Low" }] },
      ],
      models: [
        {
          id: "gpt-deep",
          label: "GPT Deep",
          options: [
            {
              id: "effort",
              label: "Effort",
              kind: "select",
              choices: [
                { id: "low", label: "Light", default: true },
                { id: "persistent", label: "Persistent" },
              ],
            },
            { id: "fast", label: "Fast mode", kind: "boolean" },
          ],
        },
      ],
    },
  }),
);

const optionsOf = (model: string, options: BrainOptions) =>
  brainView(
    BrainSpec.make({ harness: Harness.make("codex"), model: ModelId.make(model), options }),
    catalog,
  ).options;

describe("brainView", () => {
  // Catches a view that shows the default of the catalog as if the agent had set it.
  it("lists no option for an effort that isn't set", () => {
    assert.deepStrictEqual(optionsOf("gpt-deep", {}), []);
  });

  it("labels an effort with the choice of its model, or of its harness for an unlisted model", () => {
    const low = { effort: Effort.make("low") };
    assert.deepStrictEqual(optionsOf("gpt-deep", low), [
      { id: "effort", label: "Effort", value: "low", valueLabel: "Light" },
    ]);
    assert.deepStrictEqual(optionsOf("gpt-next", low), [
      { id: "effort", label: "Effort", value: "low", valueLabel: "Low" },
    ]);
  });

  // Catches a view that drops what the catalog doesn't list, or that has no text for it.
  it("labels an unlisted value or option with its ID", () => {
    assert.deepStrictEqual(
      optionsOf("gpt-deep", { effort: Effort.make("Very deep"), fast: true, tier: "flex" }),
      [
        { id: "effort", label: "Effort", value: "Very deep", valueLabel: "Very deep" },
        { id: "fast", label: "Fast mode", value: true, valueLabel: "true" },
        { id: "tier", label: "tier", value: "flex", valueLabel: "flex" },
      ],
    );
  });
});
