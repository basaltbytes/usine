import type { BrainDraft } from "@usine/core/agent/model-catalog";
import type { Schema } from "effect";
import { stringValue } from "~/features/configuration/lib/forms";
import { objectValue } from "~/lib/configuration/json";

/** The path of the supervisor's brain in the form JSON of the settings. */
export const SUPERVISOR = "settings.supervisor";

/** Returns the brain of `value`, an agent or the supervisor as form JSON. */
export const brainOf = (value: Schema.Json | undefined): BrainDraft => {
  const { harness, model, effort } = objectValue(value);
  return {
    harness: stringValue(harness),
    model: stringValue(model),
    effort: effort === undefined ? undefined : stringValue(effort),
  };
};
