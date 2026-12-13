import { RepairAction } from "@usine/core/plugin";
import { MessageCode } from "@usine/core/message";
import { Context, type Effect, Layer, Option, Schema } from "effect";

/**
 * Something that a preflight found to fix, such as a token that the tool refuses: a code of the
 * plugin's catalog, with a title, and its data, from which the server builds the sentence.
 */
export const PreflightFinding = Schema.Struct({
  code: MessageCode,
  data: Schema.JsonObject,
  /** A source failure that the next report from the running source replaces. */
  source: Schema.optionalKey(
    Schema.Struct({
      key: Schema.NonEmptyString,
      repairs: RepairAction.pipe(Schema.toType, Schema.Array),
    }),
  ),
});

export type PreflightFinding = typeof PreflightFinding.Type;

/**
 * How a plugin's preflight ended: `Passed`; `Degraded`, when the plugin can run with the findings;
 * or `Failed`, when it can't run until they are fixed.
 */
export const PluginPreflight = Schema.Union([
  Schema.TaggedStruct("Passed", {}),
  Schema.TaggedStruct("Degraded", { findings: Schema.NonEmptyArray(PreflightFinding) }),
  Schema.TaggedStruct("Failed", { findings: Schema.NonEmptyArray(PreflightFinding) }),
]);

export type PluginPreflight = typeof PluginPreflight.Type;

/**
 * The optional handler service of a plugin's preflight, which checks that the plugin can reach
 * its tool with its settings and secrets. The server runs `check` for at most 60 seconds before
 * it starts the plugin's source, after a change of its settings or secrets, and on demand. What
 * is wrong in the settings themselves is the settings check's. A layer that doesn't provide it
 * has no preflight.
 */
export const Preflight: Context.Reference<{
  readonly check: Option.Option<Effect.Effect<PluginPreflight>>;
}> = Context.Reference("@usine/plugin/preflight/Preflight", {
  defaultValue: () => ({ check: Option.none() }),
});

/** Provides `check` as the preflight of a plugin's layer. */
export const preflight = (check: Effect.Effect<PluginPreflight>): Layer.Layer<never> =>
  Layer.succeed(Preflight, { check: Option.some(check) });
