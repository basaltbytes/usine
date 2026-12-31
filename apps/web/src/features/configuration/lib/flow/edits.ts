import type { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { Option, Result, Schema } from "effect";
import { includesLabel } from "./graph";
import {
  noChange,
  uniqueLabels,
  type FlowLabels,
  type FlowLoop,
  type FlowOutcome,
  type LabelChange,
  type Labels,
  type MomentRef,
} from "./model";

/** A list of labels of a loop that the Flow view edits. */
export type LabelSlot =
  | { readonly kind: "trigger"; readonly key: "label" | "without" }
  | { readonly kind: "moment"; readonly moment: MomentRef; readonly key: "add" | "remove" };

/** An outcome name and `when` text that the outcome form parsed. */
export type ParsedOutcome = { readonly name: OutcomeName; readonly when: string };

/** One label edit of a loop in the Flow view, which the loop's draft applies at once. */
export type LoopEdit =
  | { readonly _tag: "AddLabel"; readonly slot: LabelSlot; readonly label: GitHubLabelName }
  | { readonly _tag: "RemoveLabel"; readonly slot: LabelSlot; readonly label: GitHubLabelName }
  | { readonly _tag: "AddOutcome"; readonly outcome: ParsedOutcome }
  | { readonly _tag: "RenameOutcome"; readonly name: OutcomeName; readonly to: OutcomeName }
  | { readonly _tag: "DescribeOutcome"; readonly name: OutcomeName; readonly when: string }
  | { readonly _tag: "RemoveOutcome"; readonly name: OutcomeName }
  /** Gives label `from` the name `to` wherever the loop's trigger and label changes have it. */
  | { readonly _tag: "RenameLabel"; readonly from: GitHubLabelName; readonly to: GitHubLabelName };

/** Returns the edit that adds `label` to `slot` when `present`, and else takes it out. */
export const labelEdit = (slot: LabelSlot, label: GitHubLabelName, present: boolean): LoopEdit =>
  present ? { _tag: "AddLabel", slot, label } : { _tag: "RemoveLabel", slot, label };

const noLabels: FlowLabels = {
  onStart: null,
  onQuestion: null,
  onBlocked: null,
  onGreen: null,
  outcomes: [],
};

const withLabel = (labels: Labels, label: GitHubLabelName): Labels =>
  includesLabel(labels, label) ? labels : [...labels, label];

const withoutLabel = (labels: Labels, label: GitHubLabelName): Labels =>
  labels.filter((other) => !includesLabel([other], label));

/** A moment without a change declares none, as a file that leaves the key out. */
const declared = (change: LabelChange): LabelChange | null =>
  change.add.length + change.remove.length === 0 ? null : change;

/** The `labels` key of each moment that a loop can declare or leave out. */
const optionalMoments = { start: "onStart", question: "onQuestion", blocked: "onBlocked" } as const;

/**
 * Returns `loop` with `update` applied to the change of `moment`. A moment that the loop doesn't
 * have, such as an outcome that another revision removed, leaves `loop` as it is.
 */
const updateChange = (
  loop: FlowLoop,
  moment: MomentRef,
  update: (change: LabelChange) => LabelChange,
): FlowLoop => {
  const labels = loop.labels ?? noLabels;
  const green = labels.onGreen;
  const next = (current: LabelChange) => {
    const { add, remove } = update(current);
    return { add, remove };
  };
  switch (moment.kind) {
    case "start":
    case "question":
    case "blocked": {
      const key = optionalMoments[moment.kind];
      return { ...loop, labels: { ...labels, [key]: declared(next(labels[key] ?? noChange)) } };
    }
    case "green":
      return green === null
        ? loop
        : { ...loop, labels: { ...labels, onGreen: { ...green, ...next(green) } } };
    case "green-pr":
      return green === null
        ? loop
        : {
            ...loop,
            labels: {
              ...labels,
              onGreen: { ...green, pullRequest: declared(next(green.pullRequest ?? noChange)) },
            },
          };
    case "outcome":
      return {
        ...loop,
        labels: {
          ...labels,
          outcomes: labels.outcomes.map((outcome) =>
            outcome.name === moment.outcome ? { ...outcome, ...next(outcome) } : outcome,
          ),
        },
      };
  }
};

/**
 * Returns `loop` with `label` added to or removed from `slot`. A label that a moment adds leaves
 * that moment's `remove` list and the other way round, and a start label leaves `without` and the
 * other way round, so that no label is in both lists.
 */
const setLabel = (
  loop: FlowLoop,
  slot: LabelSlot,
  label: GitHubLabelName,
  present: boolean,
): FlowLoop => {
  const into = (labels: Labels) =>
    present ? withLabel(labels, label) : withoutLabel(labels, label);
  const outOf = (labels: Labels) => (present ? withoutLabel(labels, label) : labels);
  if (slot.kind === "trigger") {
    const other = slot.key === "label" ? "without" : "label";
    return { ...loop, [slot.key]: into(loop[slot.key]), [other]: outOf(loop[other]) };
  }
  return updateChange(loop, slot.moment, (change) =>
    slot.key === "add"
      ? { add: into(change.add), remove: outOf(change.remove) }
      : { add: outOf(change.add), remove: into(change.remove) },
  );
};

const withOutcomes = (
  loop: FlowLoop,
  change: (outcomes: ReadonlyArray<FlowOutcome>) => ReadonlyArray<FlowOutcome>,
): FlowLoop => {
  const labels = loop.labels ?? noLabels;
  return { ...loop, labels: { ...labels, outcomes: change(labels.outcomes) } };
};

const hasOutcome = (loop: FlowLoop, name: OutcomeName) =>
  (loop.labels?.outcomes ?? []).some((outcome) => outcome.name === name);

/** Returns the name that `edit` gives an outcome, or `null` when it gives none. */
const newName = (edit: LoopEdit): OutcomeName | null => {
  switch (edit._tag) {
    case "AddOutcome":
      return edit.outcome.name;
    case "RenameOutcome":
      return edit.to === edit.name ? null : edit.to;
    default:
      return null;
  }
};

/** Whether `edit` gives an outcome a name that another outcome of `loop` already has. */
const takesName = (loop: FlowLoop, edit: LoopEdit): boolean => {
  const name = newName(edit);
  return name !== null && hasOutcome(loop, name);
};

const updateOutcome = (
  loop: FlowLoop,
  name: OutcomeName,
  update: (outcome: FlowOutcome) => FlowOutcome,
): FlowLoop =>
  withOutcomes(loop, (outcomes) =>
    outcomes.map((outcome) => (outcome.name === name ? update(outcome) : outcome)),
  );

/** Returns `labels` with `from` named `to`, once, where `from` was. */
const renamedIn = (labels: Labels, from: GitHubLabelName, to: GitHubLabelName): Labels => {
  if (!includesLabel(labels, from)) return labels;
  return uniqueLabels(labels.map((label) => (includesLabel([label], from) ? to : label)));
};

/**
 * Returns `loop` with label `from` named `to` in its start and skip labels, in every label change,
 * and in its `github.labels` effects. The trigger's condition and the prompt keep their text.
 */
const renameLabel = (loop: FlowLoop, from: GitHubLabelName, to: GitHubLabelName): FlowLoop => {
  const rename = (labels: Labels) => renamedIn(labels, from, to);
  const change = <C extends LabelChange>(current: C): C => ({
    ...current,
    add: rename(current.add),
    remove: rename(current.remove),
  });
  const optional = (current: LabelChange | null) => (current === null ? null : change(current));
  const labels = loop.labels;
  return {
    ...loop,
    label: rename(loop.label),
    without: rename(loop.without),
    labels:
      labels === null
        ? null
        : {
            onStart: optional(labels.onStart),
            onQuestion: optional(labels.onQuestion),
            onBlocked: optional(labels.onBlocked),
            onGreen:
              labels.onGreen === null
                ? null
                : { ...change(labels.onGreen), pullRequest: optional(labels.onGreen.pullRequest) },
            outcomes: labels.outcomes.map(change),
          },
    effects: loop.effects.map(change),
  };
};

/**
 * Returns `loop` after `edit`. An edit that the loop no longer allows leaves it as it is: a change
 * of a moment or an outcome it doesn't have, and an outcome added or renamed to a name it already
 * has.
 */
export const applyEdit = (loop: FlowLoop, edit: LoopEdit): FlowLoop => {
  if (takesName(loop, edit)) return loop;
  switch (edit._tag) {
    case "AddLabel":
      return setLabel(loop, edit.slot, edit.label, true);
    case "RemoveLabel":
      return setLabel(loop, edit.slot, edit.label, false);
    case "AddOutcome":
      return withOutcomes(loop, (outcomes) => [...outcomes, { ...edit.outcome, ...noChange }]);
    case "RenameOutcome":
      return updateOutcome(loop, edit.name, (outcome) => ({ ...outcome, name: edit.to }));
    case "DescribeOutcome":
      return updateOutcome(loop, edit.name, (outcome) => ({ ...outcome, when: edit.when }));
    case "RemoveOutcome":
      return withOutcomes(loop, (outcomes) =>
        outcomes.filter((outcome) => outcome.name !== edit.name),
      );
    case "RenameLabel":
      return renameLabel(loop, edit.from, edit.to);
  }
};

/**
 * Whether `loop` can declare outcomes in `labels`: an issue loop with a CI policy can't, nor can a
 * loop that declares outcomes beside `labels`.
 */
export const canDeclareOutcomes = (loop: FlowLoop): boolean =>
  loop.outcomes.length === 0 && (loop.kind === "pr" || (loop.labels?.onGreen ?? null) === null);

/**
 * Whether `loop` can take a CI policy on a stream that lists `ci`: outcomes and CI go together only
 * on a pull request.
 */
export const canWaitForCi = (loop: FlowLoop): boolean =>
  loop.kind === "pr" || (loop.outcomes.length === 0 && (loop.labels?.outcomes ?? []).length === 0);

/** Whether removing one of `loop`'s start labels leaves a trigger that still selects items. */
export const canRemoveStartLabel = (loop: FlowLoop): boolean =>
  loop.condition || loop.label.length > 1;

/** Returns the labels of `declared` that are in none of `taken`. */
export const labelChoices = (declared: Labels, ...taken: ReadonlyArray<Labels>): Labels =>
  declared.filter((name) => !taken.some((labels) => includesLabel(labels, name)));

/** The outcome form's fields, as the member typed them. */
export type OutcomeDraft = { readonly name: string; readonly when: string };

export type OutcomeProblem = "name" | "taken" | "when";

const decodeOutcomeName = Schema.decodeUnknownOption(OutcomeName);

/**
 * Parses `draft` into an outcome of `loop`, or fails with what keeps it from being one. `current`
 * is the name of the outcome being edited, or `null` for a new one.
 */
export const parseOutcome = (
  loop: FlowLoop,
  draft: OutcomeDraft,
  current: OutcomeName | null,
): Result.Result<ParsedOutcome, OutcomeProblem> => {
  const name = decodeOutcomeName(draft.name.trim());
  if (Option.isNone(name)) return Result.fail("name");
  if (name.value !== current && hasOutcome(loop, name.value)) return Result.fail("taken");
  const when = draft.when.trim();
  return when === "" ? Result.fail("when") : Result.succeed({ name: name.value, when });
};

/**
 * Returns the edits that save `draft` from the outcome form, or fails with what keeps it from being
 * an outcome. A new outcome (`current` is `null`) is one `AddOutcome`. For an existing outcome, the
 * edits are a `RenameOutcome` when the name changed and a `DescribeOutcome` of the new name when
 * the `when` changed; `current.when` is compared trimmed, as the draft is read, so a stored block
 * scalar that the member didn't change records no edit.
 */
export const outcomeEdits = (
  loop: FlowLoop,
  draft: OutcomeDraft,
  current: FlowOutcome | null,
): Result.Result<ReadonlyArray<LoopEdit>, OutcomeProblem> =>
  Result.map(parseOutcome(loop, draft, current?.name ?? null), (outcome): ReadonlyArray<LoopEdit> =>
    current === null
      ? [{ _tag: "AddOutcome", outcome }]
      : [
          ...(outcome.name === current.name
            ? []
            : [{ _tag: "RenameOutcome", name: current.name, to: outcome.name } as const]),
          ...(outcome.when === current.when.trim()
            ? []
            : [{ _tag: "DescribeOutcome", name: outcome.name, when: outcome.when } as const]),
        ],
  );
