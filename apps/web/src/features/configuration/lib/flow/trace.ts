import { canonicalLabelName, type GitHubLabelName } from "@usine/core/label";
import type { LoopName } from "@usine/core/loop";
import { includesLabel } from "./graph";
import type { FlowLine, FlowLoop, FlowStart } from "./model";

/** The label, loop, or line or connector that the pointer is on or that is selected. */
export type Focus =
  | { readonly kind: "label"; readonly name: GitHubLabelName }
  | { readonly kind: "loop"; readonly name: LoopName }
  | { readonly kind: "line"; readonly id: string };

export const labelNodeId = (name: string) => `label:${canonicalLabelName(name)}`;
export const loopNodeId = (name: string) => `loop:${name}`;

/**
 * Returns the ids of the nodes, lines, and connectors linked to `focus`. For a label: the loops
 * that start on it with their connectors, the lines into it and their loops, and the lines of
 * those loops with the labels they add. For a loop: its lines, the labels they lead to, and the
 * labels it starts on with their connectors. For a line or a connector: its loop and its label.
 */
export const linked = (
  focus: Focus,
  loops: ReadonlyArray<FlowLoop>,
  lines: ReadonlyArray<FlowLine>,
  starts: ReadonlyArray<FlowStart>,
): ReadonlySet<string> => {
  const withEnds = (line: FlowLine | FlowStart) => [
    line.id,
    loopNodeId(line.loop),
    labelNodeId(line.label),
  ];
  switch (focus.kind) {
    case "line": {
      const line = [...lines, ...starts].find(({ id }) => id === focus.id);
      return new Set(line === undefined ? [focus.id] : withEnds(line));
    }
    case "loop": {
      const loop = loops.find(({ name }) => name === focus.name);
      return new Set([
        loopNodeId(focus.name),
        ...(loop?.label ?? []).map(labelNodeId),
        ...[...lines, ...starts].filter((line) => line.loop === focus.name).flatMap(withEnds),
      ]);
    }
    case "label": {
      const starters = new Set(
        loops.filter((loop) => includesLabel(loop.label, focus.name)).map(({ name }) => name),
      );
      return new Set([
        labelNodeId(focus.name),
        ...[...starters].map(loopNodeId),
        ...lines
          .filter((line) => includesLabel([line.label], focus.name) || starters.has(line.loop))
          .flatMap(withEnds),
        ...starts.filter((start) => includesLabel([start.label], focus.name)).flatMap(withEnds),
      ]);
    }
  }
};
