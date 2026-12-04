import { OutcomeName } from "@usine/core/loop";
import { Schema } from "effect";
import { includesLabel } from "./graph";
import type { FlowLabels, FlowLoop, FlowOutcome, LabelChange, Labels, MomentId } from "./model";

const noLabels: FlowLabels = {
  onStart: null,
  onQuestion: null,
  onBlocked: null,
  onGreen: null,
  outcomes: [],
};

const outcomeOf = (id: MomentId) => (id.startsWith("outcome:") ? id.slice(8) : null);

/** Returns `loop` with the label change of moment `id` replaced by `next`. */
export const setChange = (loop: FlowLoop, id: MomentId, next: LabelChange): FlowLoop => {
  const labels = loop.labels ?? noLabels;
  const change = { add: next.add, remove: next.remove };
  // A moment without a change declares none, as a file that leaves the key out.
  const declared = change.add.length + change.remove.length === 0 ? null : change;
  const green = labels.onGreen;
  const name = outcomeOf(id);
  return {
    ...loop,
    labels:
      name !== null
        ? {
            ...labels,
            outcomes: labels.outcomes.map((outcome) =>
              outcome.name === name ? { ...outcome, ...change } : outcome,
            ),
          }
        : id === "start"
          ? { ...labels, onStart: declared }
          : id === "question"
            ? { ...labels, onQuestion: declared }
            : id === "blocked"
              ? { ...labels, onBlocked: declared }
              : green === null
                ? labels
                : {
                    ...labels,
                    onGreen:
                      id === "green-pr"
                        ? { ...green, pullRequest: declared }
                        : { ...green, ...change },
                  },
  };
};

/** Returns `loop` with its trigger's `key` list set to `labels`. */
export const setTriggerLabels = (
  loop: FlowLoop,
  key: "label" | "without",
  labels: Labels,
): FlowLoop => ({ ...loop, [key]: labels });

/** Whether `loop` can declare outcomes: an issue loop with a CI policy can't. */
export const canDeclareOutcomes = (loop: FlowLoop): boolean =>
  loop.stream === "pr" || (loop.labels?.onGreen ?? null) === null;

/** Whether removing one of `loop`'s start labels leaves a trigger that still selects items. */
export const canRemoveStartLabel = (loop: FlowLoop): boolean =>
  loop.condition || loop.label.length > 1;

/** Returns the labels of `declared` that are in none of `taken`. */
export const labelChoices = (declared: Labels, ...taken: ReadonlyArray<Labels>): Labels =>
  declared.filter((name) => !taken.some((labels) => includesLabel(labels, name)));

export type OutcomeDraft = { readonly name: string; readonly when: string };

export type OutcomeProblem = "name" | "taken" | "when";

/**
 * Returns what keeps `draft` from being an outcome of `loop`, or `null`. `current` is the name of
 * the outcome being edited, or `null` for a new one.
 */
export const outcomeProblem = (
  loop: FlowLoop,
  draft: OutcomeDraft,
  current: string | null,
): OutcomeProblem | null => {
  if (!Schema.is(OutcomeName)(draft.name)) return "name";
  const taken = (loop.labels?.outcomes ?? []).some(
    ({ name }) => name === draft.name && name !== current,
  );
  if (taken) return "taken";
  return draft.when.trim() === "" ? "when" : null;
};

const withOutcomes = (
  loop: FlowLoop,
  change: (outcomes: ReadonlyArray<FlowOutcome>) => ReadonlyArray<FlowOutcome>,
): FlowLoop => {
  const labels = loop.labels ?? noLabels;
  return { ...loop, labels: { ...labels, outcomes: change(labels.outcomes) } };
};

export const addOutcome = (loop: FlowLoop, draft: OutcomeDraft): FlowLoop =>
  withOutcomes(loop, (outcomes) => [
    ...outcomes,
    { name: draft.name, when: draft.when.trim(), add: [], remove: [] },
  ]);

/** Returns `loop` with outcome `name` renamed and its `when` text replaced, in place. */
export const editOutcome = (loop: FlowLoop, name: string, draft: OutcomeDraft): FlowLoop =>
  withOutcomes(loop, (outcomes) =>
    outcomes.map((outcome) =>
      outcome.name === name ? { ...outcome, name: draft.name, when: draft.when.trim() } : outcome,
    ),
  );

export const removeOutcome = (loop: FlowLoop, name: string): FlowLoop =>
  withOutcomes(loop, (outcomes) => outcomes.filter((outcome) => outcome.name !== name));
