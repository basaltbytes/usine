import {
  ArrowsInIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
} from "@phosphor-icons/react";
import { Background, Panel, ReactFlow, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { useRef } from "react";
import { labelTextColor } from "~/components/label-badge";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import type { FlowLabel, LabelNote } from "~/features/configuration/lib/flow/graph";
import type { FlowLayout } from "~/features/configuration/lib/flow/layout";
import { labelNodeId, loopNodeId, type Focus } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { useFlow } from "./context";
import { LabelNode, type LabelNodeType } from "./label-node";
import { LineEdge, type LineEdgeType } from "./line-edge";
import { LoopNode, type LoopNodeData, type LoopNodeType } from "./loop-node";
import { REVEAL_MARGIN } from "./reveal";

const nodeTypes = { label: LabelNode, loop: LoopNode };
const edgeTypes = { line: LineEdge };

type FlowNode = LabelNodeType | LoopNodeType;

const focusOf = (node: FlowNode): Focus =>
  node.type === "label"
    ? { kind: "label", name: node.data.label.name }
    : { kind: "loop", name: node.data.loop.name };

const MIN_ZOOM = 0.4;

/** The viewport that the canvas opens at: zoom 1, or the zoom that fits `width` in `pane`. */
const openingViewport = (width: number, pane: number) => ({
  x: REVEAL_MARGIN,
  y: 2 * REVEAL_MARGIN,
  zoom: Math.max(MIN_ZOOM, Math.min(1, (pane - 2 * REVEAL_MARGIN) / width)),
});

const lineColor = (label: FlowLabel | undefined) =>
  label?.color === null || label?.color === undefined
    ? "var(--muted-foreground)"
    : labelTextColor(label.color);

type FlowCanvasProps = {
  readonly layout: FlowLayout;
  readonly row: ReadonlyArray<FlowLabel & { readonly note: LabelNote | null }>;
  /** The data of each loop node, by loop name. */
  readonly loops: ReadonlyMap<string, LoopNodeData>;
};

/**
 * The canvas of the Flow view: labels in a row, loops under them, and the lines between. It pans
 * and zooms with xyflow; the nodes keep the positions of `layout`.
 */
export const FlowCanvas = ({ layout, row, loops }: FlowCanvasProps) => {
  const { hover, select } = useFlow();
  const flow = useReactFlow();
  const root = useRef<HTMLDivElement>(null);
  const labelNodes = layout.labels.flatMap((rect, index): ReadonlyArray<LabelNodeType> => {
    const label = row[index];
    if (label === undefined) return [];
    const { note, ...data } = label;
    return [
      {
        id: labelNodeId(label.name),
        type: "label",
        position: { x: rect.x, y: rect.y },
        width: rect.width,
        height: rect.height,
        data: { label: data, note },
      },
    ];
  });
  const loopNodes = layout.loops.flatMap((rect): ReadonlyArray<LoopNodeType> => {
    const data = loops.get(rect.id);
    return data === undefined
      ? []
      : [
          {
            id: loopNodeId(rect.id),
            type: "loop",
            position: { x: rect.x, y: rect.y },
            width: rect.width,
            height: rect.height,
            data,
          },
        ];
  });
  const nodes: Array<FlowNode> = [...labelNodes, ...loopNodes];
  const edges: Array<LineEdgeType> = layout.lines.flatMap((line) => {
    const label = row[line.target];
    return label === undefined
      ? []
      : [
          {
            id: line.id,
            type: "line",
            source: loopNodeId(line.loop),
            target: labelNodeId(label.name),
            data: { points: line.points, color: lineColor(label) },
          },
        ];
  });
  return (
    <ReactFlow<FlowNode, LineEdgeType>
      ref={root}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      aria-label={flowCopy.canvas}
      defaultViewport={openingViewport(layout.width, Infinity)}
      // A layout wider than the pane opens zoomed out to fit its width.
      onInit={(instance) => {
        const pane = root.current?.clientWidth ?? 0;
        if (pane > 0) void instance.setViewport(openingViewport(layout.width, pane));
      }}
      minZoom={MIN_ZOOM}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      disableKeyboardA11y
      panOnScroll
      zoomOnScroll={false}
      zoomOnDoubleClick={false}
      onNodeMouseEnter={(_, node) => hover(focusOf(node))}
      onNodeMouseLeave={() => hover(null)}
      onEdgeMouseEnter={(_, edge) => hover({ kind: "line", id: edge.id })}
      onEdgeMouseLeave={() => hover(null)}
      onEdgeClick={(_, edge) => select({ kind: "line", id: edge.id })}
      onPaneClick={() => select(null)}
    >
      <Background gap={24} size={1} />
      <Panel position="bottom-left" className="flex gap-1">
        {[
          { label: flowCopy.zoomIn, icon: <MagnifyingGlassPlusIcon />, run: () => flow.zoomIn() },
          {
            label: flowCopy.zoomOut,
            icon: <MagnifyingGlassMinusIcon />,
            run: () => flow.zoomOut(),
          },
          {
            label: flowCopy.fit,
            icon: <ArrowsInIcon />,
            run: () => flow.fitView({ padding: 0.08 }),
          },
        ].map(({ label, icon, run }) => (
          <TextTooltip key={label} text={label} repeats>
            <Button variant="outline" size="icon-sm" aria-label={label} onClick={() => void run()}>
              {icon}
            </Button>
          </TextTooltip>
        ))}
      </Panel>
    </ReactFlow>
  );
};
