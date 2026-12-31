import { assert, describe, it } from "@effect/vitest";
import { Exit, Schema } from "effect";
import {
  changeBrain,
  effortChoices,
  effortLabel,
  ModelCatalog,
  modelCatalog,
  suggestedModels,
} from "../src/agent/model-catalog.ts";
import cases from "./fixtures/model-options.json" with { type: "json" };

const decode = Schema.decodeUnknownExit(ModelCatalog);

const effort = (choices: ReadonlyArray<{ id: string; label: string; default?: boolean }>) => ({
  id: "effort",
  label: "Effort",
  kind: "select",
  choices,
});
const low = { id: "low", label: "Low", default: true };
const high = { id: "high", label: "High", default: true };
const model = (options: ReadonlyArray<object>) => ({ id: "gpt-next", label: "GPT Next", options });

describe("ModelCatalog", () => {
  // Catches an edit of model-catalog.json that leaves a harness without choices for an unlisted
  // model, or a model without a default. Decoding the file fails the import for any other mistake.
  it("has options for each harness, and one default effort for each listed model", () => {
    for (const [harness, { models }] of Object.entries(modelCatalog)) {
      assert.isNotEmpty(effortChoices(modelCatalog, { harness, model: "unlisted" }), harness);
      for (const { id } of models) {
        const choices = effortChoices(modelCatalog, { harness, model: id });
        assert.lengthOf(
          choices.filter((choice) => choice.default === true),
          1,
          id,
        );
      }
    }
  });

  // Catches a schema that lets a later data change through with an ambiguous model or default.
  it.each([
    ["two defaults", { options: [], models: [model([effort([low, high])])] }],
    [
      "the same choice twice",
      { options: [effort([low, { id: "low", label: "Low" }])], models: [] },
    ],
    ["a select without choices", { options: [effort([])], models: [] }],
    ["the same option twice", { options: [effort([low]), effort([high])], models: [] }],
    ["the same model twice", { options: [], models: [model([]), model([])] }],
  ])("refuses %s", (_, codex) => {
    assert.isTrue(Exit.isFailure(decode({ codex })));
  });
});

describe("the shared cases of the effort and model controls", () => {
  const exit = decode(cases.catalog);
  assert(Exit.isSuccess(exit));
  const catalog = exit.value;

  it.each(cases.controls)("offers the choices of $name", ({ brain, models, shown, choices }) => {
    const offered = effortChoices(catalog, brain);
    assert.deepStrictEqual(
      offered.map((choice) => ({
        id: choice.id,
        label: choice.label,
        description: choice.description ?? null,
        default: choice.default === true,
      })),
      choices,
    );
    assert.strictEqual(effortLabel(offered, brain.effort), shown);
    assert.deepStrictEqual(
      suggestedModels(catalog, brain.harness).map(({ id }) => id),
      models,
    );
  });

  it.each(cases.changes)("$name", ({ brain, change, effortSet, effort }) => {
    assert.deepStrictEqual(changeBrain(catalog, brain, change, effortSet), {
      ...brain,
      ...change,
      effort,
    });
  });
});
