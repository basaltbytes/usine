import { Option, Record, Result, Schema } from "effect";
import { Effort, Harness, ModelId } from "./brain.ts";
import entries from "./model-catalog.json" with { type: "json" };

/** The ID of the option that a brain stores as its effort. */
const EFFORT = "effort";

/** A value that a `select` option suggests. */
export const ModelOptionChoice = Schema.Struct({
  /** The value that the harness gets. */
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.NonEmptyString),
  /** Whether the harness uses this value when it gets none. */
  default: Schema.optionalKey(Schema.Boolean),
});
export type ModelOptionChoice = typeof ModelOptionChoice.Type;

const optionFields = {
  id: Schema.NonEmptyString,
  label: Schema.NonEmptyString,
  /** What the option controls, for a client that treats that differently. */
  role: Schema.optionalKey(Schema.Literal("reasoning")),
};

const unique = <A>(key: (item: A) => string, message: string) =>
  Schema.makeFilter(
    (items: ReadonlyArray<A>) => new Set(items.map(key)).size === items.length || message,
  );

const isEffort = Schema.is(Effort);

/** An option with suggested values. It accepts any other text. */
export const SelectModelOption = Schema.Struct({
  ...optionFields,
  kind: Schema.Literal("select"),
  choices: Schema.NonEmptyArray(ModelOptionChoice).check(
    unique(({ id }) => id, "Expected each choice once"),
    Schema.makeFilter(
      (choices) =>
        choices.filter((choice) => choice.default === true).length <= 1 ||
        "Expected at most one default choice",
    ),
  ),
}).check(
  Schema.makeFilter(({ id, choices }) =>
    choices.flatMap((choice, index) =>
      id !== EFFORT || isEffort(choice.id)
        ? []
        : [{ path: ["choices", index, "id"], issue: "Expected an effort that an agent can have" }],
    ),
  ),
);
export type SelectModelOption = typeof SelectModelOption.Type;

/** An option that is on or off. */
export const BooleanModelOption = Schema.Struct({
  ...optionFields,
  kind: Schema.Literal("boolean"),
});
export type BooleanModelOption = typeof BooleanModelOption.Type;

export const ModelOption = Schema.Union([SelectModelOption, BooleanModelOption]);
export type ModelOption = typeof ModelOption.Type;

const ModelOptions = Schema.Array(ModelOption).check(
  unique(({ id }) => id, "Expected each option once"),
);

/** A model that the catalog knows, and its options. */
export const CatalogModel = Schema.Struct({
  id: ModelId,
  label: Schema.NonEmptyString,
  options: ModelOptions,
});
export type CatalogModel = typeof CatalogModel.Type;

/** The models of one harness. `options` are those of a model that `models` doesn't list. */
export const HarnessModels = Schema.Struct({
  options: ModelOptions,
  models: Schema.Array(CatalogModel).check(unique(({ id }) => id, "Expected each model once")),
});
export type HarnessModels = typeof HarnessModels.Type;

/**
 * The models and options to suggest, by harness. A client suggests them and accepts any other text:
 * nothing is checked against the catalog.
 */
export const ModelCatalog = Schema.Record(Harness, HarnessModels).annotate(
  // Stryker disable next-line ObjectLiteral,StringLiteral: The title names the schema in API documents, not in its values.
  { title: "ModelCatalog" },
);
export type ModelCatalog = typeof ModelCatalog.Type;

/** Decodes a catalog that usine maintains, and refuses a key that the schema doesn't have. */
export const decodeModelCatalog = /* @__PURE__ */ Schema.decodeUnknownResult(ModelCatalog, {
  onExcessProperty: "error",
});

/** The catalog of `model-catalog.json`, which usine maintains. */
export const modelCatalog: ModelCatalog = /* @__PURE__ */ Result.getOrThrow(
  decodeModelCatalog(entries),
);

/** A harness, a model, and an effort as typed in a form, valid or not. */
export type BrainDraft = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
};

const harnessModels = (catalog: ModelCatalog, harness: string) =>
  Record.get<string, HarnessModels>(catalog, harness);

/** Returns the models to suggest for `harness`, or none for a harness that isn't in `catalog`. */
export const suggestedModels = (
  catalog: ModelCatalog,
  harness: string,
): ReadonlyArray<CatalogModel> =>
  Option.match(harnessModels(catalog, harness), {
    onNone: () => [],
    onSome: ({ models }) => models,
  });

/** Returns the efforts to suggest for a model: its own, or those of its harness if it's unlisted. */
export const effortChoices = (
  catalog: ModelCatalog,
  { harness, model }: Pick<BrainDraft, "harness" | "model">,
): ReadonlyArray<ModelOptionChoice> =>
  Option.match(harnessModels(catalog, harness), {
    onNone: () => [],
    onSome: ({ models, options }) =>
      (models.find(({ id }) => id === model.trim())?.options ?? options).flatMap((option) =>
        option.id === EFFORT && option.kind === "select" ? option.choices : [],
      ),
  });

const OTHER_EFFORT = Effort.make("medium");

/** Returns the default effort of a model, or `medium` if the catalog doesn't name one. */
export const defaultEffort = (
  catalog: ModelCatalog,
  brain: Pick<BrainDraft, "harness" | "model">,
): Effort => {
  const choice = effortChoices(catalog, brain).find((choice) => choice.default === true);
  return choice === undefined ? OTHER_EFFORT : Effort.make(choice.id);
};

/** Who chooses the effort of a brain: its model, by its default one, or the member. */
export type EffortMode = "automatic" | "explicit";

/** Returns `brain` as its form shows and saves it: with the default effort of its model, or its own. */
export const withEffort = (
  catalog: ModelCatalog,
  brain: BrainDraft,
  mode: EffortMode,
): BrainDraft =>
  mode === "automatic" ? { ...brain, effort: defaultEffort(catalog, brain) } : brain;

/**
 * Returns `brain` with `harness`. Its model becomes the first one that `catalog` lists for `harness`,
 * or an empty text if there is none, unless the member typed a model that `catalog` doesn't list for
 * the previous harness.
 */
export const withHarness = (
  catalog: ModelCatalog,
  brain: BrainDraft,
  harness: string,
): BrainDraft => {
  if (harness === brain.harness) return brain;
  const model = brain.model.trim();
  const replaced =
    model === "" || suggestedModels(catalog, brain.harness).some(({ id }) => id === model);
  return {
    ...brain,
    harness,
    model: replaced ? (suggestedModels(catalog, harness)[0]?.id ?? "") : brain.model,
  };
};
