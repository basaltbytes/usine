import { type Brand, Schema, SchemaTransformation } from "effect";

/** A provider model name, which the harness checks when the session starts. */
export const ModelId = Schema.String.check(
  Schema.isPattern(/\S/u, { message: "Expected a non-blank model ID" }),
).pipe(Schema.brand("ModelId"));
export type ModelId = typeof ModelId.Type;

/** A coding-agent CLI ID. Configuration validates membership in the harness catalog. */
export const Harness = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u, {
    message: "Expected a kebab-case harness ID",
  }),
).pipe(Schema.brand("Harness"));
export type Harness = typeof Harness.Type;

/** The requested reasoning level, which the harness interprets. Decoding trims it. */
export const Effort = Schema.Trim.check(
  Schema.isMinLength(1, { message: "Expected a non-empty effort" }),
  Schema.isMaxCodePoints(64, { message: "Expected an effort of at most 64 characters" }),
).pipe(
  // Stryker disable next-line StringLiteral: The brand distinguishes types at compile time. The checks validate the effort.
  Schema.brand("Effort"),
);
export type Effort = typeof Effort.Type;

/** The ID of the option that holds the effort. */
export const EFFORT_OPTION = "effort";

/**
 * The options of a brain by their IDs, with the effort among them. An option that the harness has
 * no use for is kept and ignored; nothing is checked against the model catalog.
 */
export const BrainOptions = Schema.StructWithRest(Schema.Struct({ effort: Effort }), [
  Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
]);
export type BrainOptions = typeof BrainOptions.Type;

/** The harness, model, and options selected for an agent session. */
export class BrainSpec extends Schema.Class<
  BrainSpec,
  Brand.Brand<"@usine/core/agent/brain/BrainSpec">
>("Agent/BrainSpec")({
  /** The coding-agent CLI that runs the session. */
  harness: Harness,
  /** The provider model name checked by the harness at startup. */
  model: ModelId,
  /** The options requested from the selected harness and model. */
  options: BrainOptions,
}) {
  /** The reasoning level among `options`. */
  get effort(): Effort {
    return this.options.effort;
  }
}

/**
 * A brain as API views and session events have it: with its `effort` in place of its `options`.
 * Encoding leaves out the other options.
 */
export const BrainView = Schema.Struct({
  harness: Harness,
  model: ModelId,
  effort: Effort,
}).pipe(
  Schema.decodeTo(
    Schema.toType(BrainSpec),
    SchemaTransformation.transform({
      decode: ({ effort, ...brain }) => BrainSpec.make({ ...brain, options: { effort } }),
      encode: ({ harness, model, options }) => ({ harness, model, effort: options.effort }),
    }),
  ),
);

/** A brain in a stored record. Reads the `effort` of an earlier version too; writes `options`. */
export const StoredBrain = Schema.Union([BrainSpec, BrainView]);
