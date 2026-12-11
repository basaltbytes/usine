import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The outcome of the core's operations, and the label of each one: the catalog entry whose code is
// the operation's name, which the server renders as the text of the operation's button.

const NoData = Schema.Struct({});

/** The data of the outcome and of the labels of the core's operations, by code. */
export const operationData = {
  "operation.completed": Schema.Struct({
    operation: Schema.String,
    /** The operation's label, as its button shows it, such as "Reset cycle budget". */
    label: Schema.String,
  }),
  "usine.approve": NoData,
  "usine.retry": NoData,
  "usine.retry_with_current_agent": NoData,
  "usine.resolve_failure": Schema.Struct({
    /** Whether the failure is a question of the agent, which a member answers. */
    question: Schema.Boolean,
  }),
  "usine.apply_ci_labels": NoData,
  "usine.pick_outcome": Schema.Struct({ outcome: Schema.String }),
  "usine.run_again": NoData,
  "usine.reset_cycle_budget": NoData,
  "usine.unpause": NoData,
  "usine.check_github_access": NoData,
  "usine.discard_leftovers": NoData,
};

/** A code of the outcome or of the label of a core operation. */
export type OperationMessageCode = keyof typeof operationData;

/** The catalog entries of the outcome and of the labels of the core's operations, one per code. */
export const operationEntries: {
  readonly [Code in OperationMessageCode]: MessageEntry<(typeof operationData)[Code]["Type"]>;
} = entries(operationData, {
  "operation.completed": { template: "Done: {label}." },
  "usine.approve": { template: "Approve" },
  "usine.retry": { template: "Retry" },
  "usine.retry_with_current_agent": { template: "Retry with current agent" },
  "usine.resolve_failure": {
    template: "{question, select, true {Mark answered} other {Mark resolved}}",
  },
  "usine.apply_ci_labels": { template: "Apply CI labels" },
  "usine.pick_outcome": { template: "Pick {outcome}" },
  "usine.run_again": { template: "Run again" },
  "usine.reset_cycle_budget": { template: "Reset cycle budget" },
  "usine.unpause": { template: "Resume" },
  "usine.check_github_access": { template: "Check GitHub access again" },
  "usine.discard_leftovers": { template: "Discard leftovers" },
});
