import { type Brand, Effect, Option, Schema } from "effect";
import { Harness, ModelId } from "./brain.ts";
import { ModelProviderId } from "./provider/provider.ts";

/**
 * What a harness lacks to run a brain on a Worker; a missing prerequisite is never retried.
 *
 * - `binary`: a command that the harness needs is missing or doesn't run.
 * - `version`: usine doesn't support the installed release of the harness.
 * - `login`: the harness has no usable credential.
 * - `admission`: the harness can't run the brain where the Worker runs it, whatever is installed
 *   there, such as a model of a provider that the harness doesn't have.
 */
export const HarnessCapability = Schema.Literals(["binary", "version", "login", "admission"]);
export type HarnessCapability = typeof HarnessCapability.Type;

/** An error for a Worker that is missing `capability` for `harness`. */
export class HarnessUnavailableError extends Schema.TaggedError<
  HarnessUnavailableError,
  Brand.Brand<"@usine/core/agent/capability/HarnessUnavailableError">
>()("HarnessUnavailableError", {
  /** The coding-agent CLI that failed preflight. */
  harness: Harness,
  /** The missing or unsupported prerequisite that the operator must provision. */
  capability: HarnessCapability,
  /** The diagnostic describing how the prerequisite failed verification. */
  message: Schema.NonEmptyString,
}) {}

/** The models of one provider that a harness offers on a Worker. */
export class HarnessModels extends Schema.Class<
  HarnessModels,
  Brand.Brand<"@usine/core/agent/capability/HarnessModels">
>(
  // Stryker disable next-line StringLiteral: The identifier only names the schema. The fields validate the list.
  "@usine/core/HarnessModels",
)({
  /** The coding-agent CLI that listed the models. */
  harness: Harness,
  /** The provider whose models the harness listed; it lists other providers separately. */
  provider: ModelProviderId,
  /** Every model name that a launch of the harness accepts, aliases included. */
  models: Schema.Array(ModelId),
}) {}

/** The result of a verify-only probe that found the harness available on the Worker. */
export class HarnessReady extends Schema.TaggedClass<
  HarnessReady,
  Brand.Brand<"@usine/core/agent/capability/HarnessReady">
>()(
  "HarnessReady",
  Schema.Struct({
    /** The coding-agent CLI whose prerequisites passed verification. */
    harness: Harness,
    /** The models that the harness offers, or `None` if the probe read no list. */
    models: Schema.Option(HarnessModels).pipe(
      Schema.withConstructorDefault(Effect.succeedNone),
      Schema.withDecodingDefaultKey(Effect.succeedNone),
    ),
  }).check(
    Schema.makeFilter(
      ({ harness, models }) => Option.isNone(models) || models.value.harness === harness,
      { message: "Expected the model list of the harness itself" },
    ),
  ),
) {}

/** The result of a harness preflight, without credentials or account identity. */
export const HarnessReadiness = Schema.Union([HarnessReady, HarnessUnavailableError]);
export type HarnessReadiness = typeof HarnessReadiness.Type;
