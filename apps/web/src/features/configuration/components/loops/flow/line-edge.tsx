import type { Edge, EdgeProps } from "@xyflow/react";
import { flowSizes, roundedPath, type Point } from "~/features/configuration/lib/flow/layout";
import { cn } from "~/lib/utils";
import { useFlow } from "./context";

type LineEdgeData = {
  readonly points: ReadonlyArray<Point>;
  /** The CSS color of the label at the line's end. */
  readonly color: string;
  /**
   * `adds` is a line from a row into a label that usine adds then; `start` is a connector from a
   * label that the loop starts on into the loop's header.
   */
  readonly kind: "adds" | "start";
};

export type LineEdgeType = Edge<LineEdgeData, "line">;

/** The length of the arrowhead at a line's end, in pixels. */
const ARROW = 7;

/** Returns the unit vector from `from` toward `to`, or down when they are the same point. */
const direction = ([fromX, fromY]: Point, [toX, toY]: Point): Point => {
  const length = Math.hypot(toX - fromX, toY - fromY);
  return length === 0 ? [0, 1] : [(toX - fromX) / length, (toY - fromY) / length];
};

/**
 * A line in its label's color, with an arrowhead at its end. A line that usine adds a label with
 * is solid and ends in the label; a connector from a start label is dashed, starts at a dot on the
 * label, and ends in the loop. It ignores xyflow's handle positions: the layout routed it.
 */
export const LineEdge = ({ id, data }: EdgeProps<LineEdgeType>) => {
  const { lit } = useFlow();
  if (data === undefined) return null;
  const end = data.points.at(-1);
  const before = data.points.at(-2);
  const start = data.points[0];
  if (end === undefined || before === undefined || start === undefined) return null;
  const [x, y] = end;
  const [dx, dy] = direction(before, end);
  // The stroke stops inside the arrowhead, so that its square end doesn't show past the tip.
  const path = roundedPath(
    [...data.points.slice(0, -1), [x - dx * (ARROW - 1), y - dy * (ARROW - 1)]],
    flowSizes.radius,
  );
  const base = [x - dx * ARROW, y - dy * ARROW] as const;
  const arrow = `M ${x} ${y} L ${base[0] - dy * 4} ${base[1] + dx * 4} L ${base[0] + dy * 4} ${base[1] - dx * 4} Z`;
  return (
    <g
      style={{ "--line": data.color }}
      data-kind={data.kind}
      className={cn(
        "transition-opacity duration-(--duration-fast) ease-out",
        lit !== null && !lit.has(id) && "opacity-15",
      )}
    >
      <path
        d={path}
        strokeWidth={1.5}
        strokeDasharray={data.kind === "start" ? "5 3" : undefined}
        className="fill-none stroke-(--line)"
      />
      {data.kind === "start" && (
        <circle cx={start[0]} cy={start[1]} r={3} className="fill-(--line)" />
      )}
      <path d={arrow} className="fill-(--line)" />
      <path d={path} strokeWidth={16} className="fill-none stroke-transparent" />
    </g>
  );
};
