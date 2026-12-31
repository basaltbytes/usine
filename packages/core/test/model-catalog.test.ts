import { assert, describe, it } from "@effect/vitest";
import { Cause, Exit, Schema } from "effect";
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

const effort = (choices: ReadonlyArray<object>) => ({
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

  // Catches a schema that lets a later data change through with an ambiguous model or default, or
  // that refuses it without naming the mistake.
  it.each([
    [
      "two defaults",
      { options: [], models: [model([effort([low, high])])] },
      "Expected at most one default choice",
    ],
    [
      "the same choice twice",
      { options: [effort([low, { id: "low", label: "Low" }])], models: [] },
      "Expected each choice once",
    ],
    ["a select without choices", { options: [effort([])], models: [] }, '["choices"]'],
    [
      "a choice without a label",
      { options: [effort([{ id: "low" }])], models: [] },
      '["choices"][0]["label"]',
    ],
    [
      "the same option twice",
      { options: [effort([low]), effort([high])], models: [] },
      "Expected each option once",
    ],
    [
      "the same model twice",
      { options: [], models: [model([]), model([])] },
      "Expected each model once",
    ],
  ])("refuses %s", (_, codex, reason) => {
    const exit = decode({ codex });
    assert(Exit.isFailure(exit));
    assert.include(Cause.pretty(exit.cause), reason);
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
