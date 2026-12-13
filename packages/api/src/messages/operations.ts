import type { MessageEntry } from "@usine/core/message";
import { Schema } from "effect";
import { entries } from "./entry.ts";

// The outcomes and refusals of the core's operations that their typed endpoints' errors don't
// cover, and the label of each operation: the catalog entry whose code is the operation's name,
// which the server renders as the text of the operation's button.

const NoData = Schema.Struct({});

/** The data of the outcomes and refusals of the core's operations, by code. */
const operationOutcomeData = {
  "operation.completed": Schema.Struct({
    operation: Schema.String,
    /** The operation's label, as its button shows it, such as "Reset cycle budget". */
    label: Schema.String,
  }),
  "operation.cycle_budget_reset": Schema.Struct({
    /** The blocked CI fix events that the reset replayed. */
    replayedCiFixEventIds: Schema.Array(Schema.String),
    /** The number of events in `replayedCiFixEventIds`. */
    replayedCiFixes: Schema.Int,
  }),
  "run.cycle_blocked": Schema.Struct({
    runId: Schema.String,
    /** The open cycle budget ask that a member resets before the item runs again. */
    askId: Schema.String,
  }),
};

/** The data of the labels of the core's operations, by operation name. */
const operationLabelData = {
  "usine.approve": NoData,
  "usine.retry": NoData,
  "usine.retry_with_current_agent": NoData,
  "usine.resolve_failure": Schema.Struct({
    /** Whether the failure is a question of the agent, which a member answers. */
    question: Schema.Boolean,
  }),
  "usine.retry_effect": Schema.Struct({ labels: Schema.Boolean }),
  "usine.rerun_workflow": Schema.Struct({ workflowRunId: Schema.String }),
  "usine.apply_ci_labels": NoData,
  "usine.pick_outcome": Schema.Struct({ outcome: Schema.String }),
  "usine.run_again": NoData,
  "usine.reset_cycle_budget": NoData,
  "usine.unpause": NoData,
  "usine.check_github_access": NoData,
  "usine.discard_leftovers": NoData,
};

/** The data of the outcomes, the refusals, and the labels of the core's operations, by code. */
export const operationData = { ...operationOutcomeData, ...operationLabelData };

/** A code of an outcome, a refusal, or the label of a core operation. */
export type OperationMessageCode = keyof typeof operationData;

/** The name of one of the core's operations, such as `usine.retry`: the code of its label. */
export type CoreOperationName = keyof typeof operationLabelData;

/** The names of the core's operations. */
export const coreOperationNames: ReadonlySet<string> = new Set(Object.keys(operationLabelData));

/** The catalog entries of the outcome and of the labels of the core's operations, one per code. */
export const operationEntries: {
  readonly [Code in OperationMessageCode]: MessageEntry<(typeof operationData)[Code]["Type"]>;
} = entries(operationData, {
  "operation.completed": { template: "Done: {label}." },
  "operation.cycle_budget_reset": {
    template:
      "Done: Reset cycle budget.{replayedCiFixes, plural, =0 {} one { Replayed # CI fix.} other { Replayed # CI fixes.}}",
  },
  "run.cycle_blocked": {
    template:
      "No run opened: the item's cycle budget is used up. Reset it in Needs attention, then run it again.",
  },
  "usine.approve": { template: "Approve" },
  "usine.retry": { template: "Retry" },
  "usine.retry_with_current_agent": { template: "Retry with current agent" },
  "usine.resolve_failure": {
    template: "{question, select, true {Mark answered} other {Mark resolved}}",
  },
  "usine.retry_effect": {
    template: "{labels, select, true {Retry label change} other {Send again}}",
  },
  "usine.rerun_workflow": { template: "Rerun {workflowRunId}" },
  "usine.apply_ci_labels": { template: "Apply CI labels" },
  "usine.pick_outcome": { template: "Pick {outcome}" },
  "usine.run_again": { template: "Run again" },
  "usine.reset_cycle_budget": { template: "Reset cycle budget" },
  "usine.unpause": { template: "Resume" },
  "usine.check_github_access": { template: "Check GitHub access again" },
  "usine.discard_leftovers": { template: "Discard leftovers" },
});
