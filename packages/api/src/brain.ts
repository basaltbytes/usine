import { type BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { modelCatalog, modelOptions, type ModelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";

/** An option that a brain sets, with its labels from the model catalog. */
export const BrainOptionView = Schema.Struct({
  /** The ID of the option, such as `effort`. */
  id: Schema.String,
  /** The option's label, or its ID for an option that the catalog doesn't list for the model. */
  label: Schema.String,
  value: Schema.Union([Schema.String, Schema.Boolean]),
  /** The value's label, or the value as text if the catalog doesn't list it. */
  valueLabel: Schema.String,
});
export type BrainOptionView = typeof BrainOptionView.Type;

/** The fields of a view that has the harness, model, and options of a brain. */
export const brainFields = {
  /** The coding-agent CLI that runs the sessions. */
  harness: Harness,
  /** The model ID supplied to the harness. */
  model: ModelId,
  /** The options that the brain sets. One that it leaves to the harness, such as an unset effort, isn't listed. */
  options: Schema.Array(BrainOptionView),
};

/** A brain as clients show it. */
export const BrainView = Schema.Struct(brainFields).annotate({
  identifier: "@usine/api/BrainView",
  title: "Brain",
});
export type BrainView = typeof BrainView.Type;

/** Returns the view of a brain, with the labels of `catalog`. */
export const brainView = (
  { harness, model, options }: Pick<BrainSpec, "harness" | "model" | "options">,
  catalog: ModelCatalog = modelCatalog,
): BrainView => {
  const listed = modelOptions(catalog, { harness, model });
  return {
    harness,
    model,
    options: Object.entries(options).map(([id, value]) => {
      const option = listed.find((candidate) => candidate.id === id);
      const choice =
        option?.kind === "select" ? option.choices.find((item) => item.id === value) : undefined;
      return { id, label: option?.label ?? id, value, valueLabel: choice?.label ?? String(value) };
    }),
  };
};
