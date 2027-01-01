import type { ConfigurationEntityKind } from "@usine/core/configuration";
import {
  type BrainDraft,
  type EffortMode,
  type ModelCatalog,
  withEffort,
} from "@usine/core/agent/model-catalog";
import type { Schema } from "effect";
import { fieldValue, stringValue, withField } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";

/** The path of the supervisor's brain in the form JSON of the settings. */
export const SUPERVISOR = "settings.supervisor";

/** Returns the brain of `value`, an agent or the supervisor as form JSON. */
export const brainOf = (value: Schema.Json | undefined): BrainDraft => {
  const { harness, model, effort } = objectValue(value);
  return { harness: stringValue(harness), model: stringValue(model), effort: stringValue(effort) };
};

/**
 * Returns `value`, the form JSON of an entity of `kind`, as the member sees and saves it: while the
 * model chooses the effort of its brain, with the default one of `catalog`.
 */
export const withBrainEffort = (
  catalog: ModelCatalog,
  kind: ConfigurationEntityKind,
  value: Schema.JsonObject,
  mode: EffortMode,
): Schema.JsonObject => {
  const agent = kind === "agent";
  const brain = agent ? value : kind === "settings" ? fieldValue(value, SUPERVISOR) : undefined;
  if (mode === "explicit" || brain === undefined) return value;
  const { effort } = withEffort(catalog, brainOf(brain), mode);
  return withField(value, agent ? "effort" : `${SUPERVISOR}.effort`, effort);
};
