import type { LoopName } from "@usine/core/loop";
import { createContext, use } from "react";
import type { FlowLabel, RowKey } from "~/features/configuration/lib/flow/graph";
import type { LoopEdit } from "~/features/configuration/lib/flow/edits";
import { problemPlace, type Labels } from "~/features/configuration/lib/flow/model";
import type { DraftFailure } from "~/features/configuration/lib/flow/save";
import type { Focus } from "~/features/configuration/lib/flow/trace";

export type FlowState = {
  /** Whether the member can edit the project's loops; otherwise the view has no editing control. */
  readonly editable: boolean;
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
};

/** Returns the messages of the server's validation problems that `failure` places at `place`. */
export const problemsAt = (
  failure: DraftFailure | undefined,
  place: ReturnType<typeof problemPlace>,
): ReadonlyArray<string> =>
  failure?._tag === "Invalid"
    ? failure.problems
        .filter(({ path }) => problemPlace(path) === place)
        .map(({ message }) => message)
    : [];

export const FlowContext = createContext<FlowState | null>(null);

export const useFlow = (): FlowState => {
  const state = use(FlowContext);
  if (state === null) throw new Error("A Flow view component rendered outside FlowContext");
  return state;
};
