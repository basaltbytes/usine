import type { Edge, EdgeProps } from "@xyflow/react";
import { flowSizes, roundedPath, type Point } from "~/features/configuration/lib/flow/layout";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";

type LineEdgeData = {
  readonly points: ReadonlyArray<Point>;
  /** The CSS color of the label the line leads to. */
  readonly color: string;
};

export type LineEdgeType = Edge<LineEdgeData, "line">;

/** The length of the arrowhead at a line's end, in pixels. */
const ARROW = 7;

/**
 * A line from a row to the label that usine adds then, in the label's color, with an arrowhead
 * into the label's bottom edge. It ignores xyflow's handle positions: the layout routed it.
 */
export const LineEdge = ({ id, data }: EdgeProps<LineEdgeType>) => {
  const { lit } = useFlow();
  if (data === undefined) return null;
  const end = data.points.at(-1);
  if (end === undefined) return null;
  const [x, y] = end;
  const path = roundedPath([...data.points.slice(0, -1), [x, y + ARROW - 1]], flowSizes.radius);
  return (
    <g
      style={{ "--line": data.color }}
      className={cn(
        "transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(id) && "opacity-15",
      )}
    >
      <path d={path} strokeWidth={1.5} className="fill-none stroke-(--line)" />
      <path
        d={`M ${x} ${y} L ${x - 4} ${y + ARROW} L ${x + 4} ${y + ARROW} Z`}
        className="fill-(--line)"
      />
      <path d={path} strokeWidth={16} className="fill-none stroke-transparent" />
    </g>
  );
};
