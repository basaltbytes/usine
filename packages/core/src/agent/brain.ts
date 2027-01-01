import { type Brand, Effect, Option, Schema, SchemaGetter, SchemaTransformation } from "effect";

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
 * The options of a brain by their IDs, with the effort among them. Without an effort, the harness
 * uses its own default. An option that the harness has no use for is kept and ignored; nothing is
 * checked against the model catalog.
 */
export const BrainOptions = Schema.StructWithRest(
  Schema.Struct({ effort: Schema.optionalKey(Effort) }),
  [Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean]))],
);
export type BrainOptions = typeof BrainOptions.Type;

/** The `options` of a brain. An absent key means no options, which are written without the key. */
export const optionsField = Schema.optionalKey(BrainOptions).pipe(
  Schema.decodeTo(Schema.toType(BrainOptions), {
    decode: SchemaGetter.withDefault(Effect.succeed<BrainOptions>({})),
    encode: SchemaGetter.transformOptional(
      Option.filter((options) => Object.keys(options).length > 0),
    ),
  }),
  Schema.withConstructorDefault(Effect.succeed<BrainOptions>({})),
);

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
  options: optionsField,
}) {}

/** Returns the options that request `effort`, or none for the harness's default. */
export const effortOptions = (effort: Effort | undefined): BrainOptions =>
  effort === undefined ? {} : { effort };

/**
 * A brain as session events, places, and computer links have it: with its `effort`, if it has one,
 * in place of its `options`. Encoding leaves out the other options.
 */
export const BrainRecord = Schema.Struct({
  harness: Harness,
  model: ModelId,
  effort: Schema.optionalKey(Effort),
}).pipe(
  Schema.decodeTo(
    Schema.toType(BrainSpec),
    SchemaTransformation.transform({
      decode: ({ harness, model, effort }) =>
        BrainSpec.make({ harness, model, options: effortOptions(effort) }),
      encode: ({ harness, model, options: { effort } }) => ({
        harness,
        model,
        ...(effort === undefined ? {} : { effort }),
      }),
    }),
  ),
);

/**
 * The options of a brain in a stored record: in `options`, or in the `effort` of an earlier version.
 * A record with an `effort` that isn't one is refused, not read as a brain without an effort.
 */
export const storedOptions = {
  current: { options: optionsField, effort: Schema.optionalKey(Schema.Never) },
  earlier: { effort: Effort },
} as const;

/** A brain in a stored record. Reads the `effort` of an earlier version too; writes `options`. */
export const StoredBrain = Schema.Union([
  Schema.Struct({ harness: Harness, model: ModelId, ...storedOptions.current }),
  Schema.Struct({ harness: Harness, model: ModelId, ...storedOptions.earlier }),
]).pipe(
  Schema.decodeTo(
    Schema.toType(BrainSpec),
    SchemaTransformation.transform({
      decode: (stored) =>
        BrainSpec.make({
          harness: stored.harness,
          model: stored.model,
          options: stored.effort === undefined ? stored.options : effortOptions(stored.effort),
        }),
      encode: ({ harness, model, options }) => ({ harness, model, options }),
    }),
  ),
);
