import type { BrainSpec } from "@usine/core/agent/brain";
import type { GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import type { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import type { Schema } from "effect";
import { createContext, use } from "react";
import type { FlowLabel, LabelFields, RowKey } from "~/features/configuration/lib/flow/graph";
import type { FlowLane } from "~/features/configuration/lib/flow/lanes";
import type { LoopEdit } from "~/features/configuration/lib/flow/edits";
import type { FormProblem } from "~/features/configuration/lib/forms";
import { problemPlace, type FlowLoop, type Labels } from "~/features/configuration/lib/flow/model";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import type { Focus } from "~/features/configuration/lib/flow/trace";

/** A loop's agent: its roster name, and its brain when the agent loaded. */
export type FlowAgent = {
  readonly name: string;
  readonly brain: Pick<BrainSpec, "harness" | "model"> | null;
};

/** A loop as the canvas and its drawer show it: with its draft, if it has one. */
export type ShownLoop = {
  readonly loop: FlowLoop;
  /** The loop's whole form JSON: the draft's, or the read's. */
  readonly value: Schema.JsonObject;
  /** The read that the draft began from, or the page's read without a draft. */
  readonly read: ConfigurationEntityView;
  readonly agent: FlowAgent;
  readonly paused: boolean;
  /** Whether the loop has a draft that Save would write. */
  readonly changed: boolean;
};

/** The label editing of the Flow view, for a member who can maintain the project. */
export type LabelEditor = {
  /**
   * Whether the member can add, rename, recolor, describe, declare, and delete labels, which only
   * an admin can; a maintainer changes a label's lane.
   */
  readonly declares: boolean;
  /** The declared labels as the page read them. */
  readonly stored: ReadonlyArray<LabelFields>;
  /** The declared labels, as edited. */
  readonly declared: ReadonlyArray<LabelFields>;
  /** The project's lanes, as edited. */
  readonly lanes: ReadonlyArray<FlowLane>;
  /** The loops, as edited. */
  readonly loops: ReadonlyArray<FlowLoop>;
  /**
   * Applies the label form: the label named `from`, or a new one for `null`, takes `fields`, and
   * the project takes `lanes`. A new name changes the loops that use the label too.
   */
  readonly apply: (
    from: GitHubLabelName | null,
    fields: LabelFields,
    lanes: ReadonlyArray<FlowLane>,
  ) => void;
  /** Deletes the declaration of label `name` and takes it out of its lane. */
  readonly remove: (name: GitHubLabelName) => void;
};

export type FlowState = {
  /** Whether the member can edit the project's loops; otherwise the view has no editing control. */
  readonly editable: boolean;
  /** The label editing, or `null` where the member can't change labels. */
  readonly labelEditor: LabelEditor | null;
  /** Whether the form of a new label is open on the slot after the last label. */
  readonly creating: boolean;
  readonly setCreating: (open: boolean) => void;
  /** The labels that a change can add, remove, or start on. */
  readonly declared: Labels;
  readonly labels: ReadonlyArray<FlowLabel>;
  /** The ids linked to the hovered or selected element, or `null` when nothing is. */
  readonly lit: ReadonlySet<string> | null;
  readonly selected: Focus | null;
  readonly failures: ReadonlyMap<LoopName, DraftFailure>;
  /** The row whose label changes are open in a popover. */
  readonly open: RowKey | null;
  readonly setOpen: (row: RowKey | null) => void;
  readonly select: (focus: Focus | null) => void;
  readonly hover: (focus: Focus | null) => void;
  readonly edit: (loop: LoopName, edit: LoopEdit) => void;
  /** Sets the field at `path` of the loop's form JSON, such as `body` or `trigger.if`. */
  readonly setField: (loop: LoopName, path: string, value: Schema.Json | undefined) => void;
};

/** Returns the messages of `problems` that `problemPlace` places at `place`, each once. */
export const messagesAt = (
  problems: ReadonlyArray<FormProblem>,
  place: ReturnType<typeof problemPlace>,
): ReadonlyArray<string> => [
  ...new Set(
    problems.filter(({ path }) => problemPlace(path) === place).map(({ message }) => message),
  ),
];

/** Returns the messages of the server's validation problems that `failure` places at `place`. */
export const problemsAt = (
  failure: DraftFailure | undefined,
  place: ReturnType<typeof problemPlace>,
): ReadonlyArray<string> =>
  failure?._tag === "Invalid" ? messagesAt(failure.problems, place) : [];

export const FlowContext = createContext<FlowState | null>(null);

export const useFlow = (): FlowState => {
  const state = use(FlowContext);
  if (state === null) throw new Error("A Flow view component rendered outside FlowContext");
  return state;
};
