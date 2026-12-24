import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The data of the warnings that a configuration view gives about an entity that loaded.

/** The data of the configuration's warnings, by code. */
export const warningData = {
  "usine.agent_model_not_offered": Schema.Struct({
    model: Schema.String,
    harness: Schema.String,
    /** The workers whose harness listed its models, separated by commas. */
    workers: Schema.String,
  }),
};

/** A code of a configuration warning. */
export type WarningCode = keyof typeof warningData;

/** The catalog entries of the configuration's warnings. */
export const warningEntries: {
  readonly [Code in WarningCode]: MessageEntry<(typeof warningData)[Code]["Type"]>;
} = entries(warningData, {
  "usine.agent_model_not_offered": {
    template: "No connected worker offers {model}. Checked: {workers}.",
  },
});
