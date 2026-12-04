import {
  ArrowsInIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
} from "@phosphor-icons/react";
import { Panel, ReactFlow, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { TextTooltip } from "~/components/text-tooltip";
import { Button } from "~/components/ui/button";
import type { FlowLabel, LabelNote } from "~/features/configuration/lib/flow/graph";
import type { ItemKind } from "~/features/configuration/lib/flow/model";
import type { FlowLayout, Point, Rect } from "~/features/configuration/lib/flow/layout";
import { labelNodeId, loopNodeId, type Focus } from "~/features/configuration/lib/flow/trace";
import { flowCopy } from "~/features/configuration/strings";
import { useFlow } from "./context";
import {
  accentColor,
  LabelNode,
  NewLabelNode,
  type LabelNodeType,
  type SlotNodeType,
} from "~/features/configuration/components/loops/flow/label/node";
import { LineEdge, type LineEdgeType } from "./line-edge";
import { LoopNode, type LoopNodeData, type LoopNodeType } from "./loop-node";
import { REVEAL_MARGIN, ZOOM } from "./reveal";

const nodeTypes = { label: LabelNode, loop: LoopNode, slot: NewLabelNode };
const edgeTypes = { line: LineEdge };

type FlowNode = LabelNodeType | LoopNodeType | SlotNodeType;

const focusOf = (node: FlowNode): Focus | null => {
  switch (node.type) {
    case "label":
      return { kind: "label", name: node.data.label.name };
    case "loop":
      return { kind: "loop", name: node.data.loop.name };
    default:
      return null;
  }
};

/**
 * The viewport that the canvas opens at: zoom 1, or the zoom that fits `width` in `pane`. A pane
 * without a width, such as a hidden one, opens at zoom 1.
 */
const openingViewport = (width: number, pane: number) => {
  if (pane <= 0) return { x: REVEAL_MARGIN, y: REVEAL_MARGIN, zoom: 1 };
  const zoom = Math.max(ZOOM.min, Math.min(1, (pane - 2 * REVEAL_MARGIN) / width));
  return {
    // A layout narrower than the pane is centered in it.
    x: Math.max(REVEAL_MARGIN, (pane - width * zoom) / 2),
    y: REVEAL_MARGIN,
    zoom,
  };
};

type FlowCanvasProps = {
  readonly layout: FlowLayout;
  readonly row: ReadonlyArray<
    FlowLabel & { readonly note: LabelNote | null; readonly items: ReadonlyArray<ItemKind> }
  >;
  /** The data of each loop node, by loop name. */
  readonly loops: ReadonlyMap<string, LoopNodeData>;
  /** The place of the slot of a new label, or `null` for none. */
  readonly slot: Rect | null;
  /** The width of the canvas's pane in pixels when the canvas mounts. */
  readonly paneWidth: number;
  /** Zooms and pans the canvas so that every node is in view. */
  readonly fit: () => void;
};

/**
 * The canvas of the Flow view: labels top to bottom, each with the loops that start on it below,
 * and the lines and connectors between. It pans and zooms with xyflow; the nodes keep the
 * positions of `layout`, and are in reading order, which is the keyboard's order: a label, its
 * loops, the next label.
 */
export const FlowCanvas = ({ layout, row, loops, slot, paneWidth, fit }: FlowCanvasProps) => {
  const { hover, select } = useFlow();
  const flow = useReactFlow();
  const labelNodes = layout.labels.flatMap((rect, index): ReadonlyArray<LabelNodeType> => {
    const label = row[index];
    if (label === undefined) return [];
    const { note, items, ...data } = label;
    return [
      {
        id: labelNodeId(label.name),
        type: "label",
        position: { x: rect.x, y: rect.y },
        width: rect.width,
        height: rect.height,
        data: { label: data, note, items },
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
  const loopsUnder = (home: number | null) =>
    loopNodes.filter((_, index) => layout.loops[index]?.home === home);
  const nodes: Array<FlowNode> = [
    ...labelNodes.flatMap((node, index) => [node, ...loopsUnder(index)]),
    ...loopsUnder(null),
    ...(slot === null
      ? []
      : [
          {
            id: "new-label",
            type: "slot",
            position: { x: slot.x, y: slot.y },
            width: slot.width,
            height: slot.height,
            data: {},
          } as const,
        ]),
  ];
  const edge = (
    line: { readonly id: string; readonly loop: string; readonly points: ReadonlyArray<Point> },
    target: number,
    kind: "adds" | "start",
  ): ReadonlyArray<LineEdgeType> => {
    const label = row[target];
    return label === undefined
      ? []
      : [
          {
            id: line.id,
            type: "line",
            source: loopNodeId(line.loop),
            target: labelNodeId(label.name),
            data: { points: line.points, color: accentColor(label), kind },
          },
        ];
  };
  const edges: Array<LineEdgeType> = [
    ...layout.starts.flatMap((start) => edge(start, start.label, "start")),
    ...layout.lines.flatMap((line) => edge(line, line.target, "adds")),
  ];
  return (
    <ReactFlow<FlowNode, LineEdgeType>
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      aria-label={flowCopy.canvas}
      // A layout wider than the pane opens zoomed out to fit its width.
      defaultViewport={openingViewport(layout.width, paneWidth)}
      minZoom={ZOOM.min}
      maxZoom={ZOOM.max}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      elementsSelectable={false}
      disableKeyboardA11y
      // The page scrolls under the pointer; dragging pans the canvas and pinching zooms it.
      preventScrolling={false}
      zoomOnScroll={false}
      zoomOnPinch
      zoomOnDoubleClick={false}
      onNodeMouseEnter={(_, node) => hover(focusOf(node))}
      onNodeMouseLeave={() => hover(null)}
      onEdgeMouseEnter={(_, edge) => hover({ kind: "line", id: edge.id })}
      onEdgeMouseLeave={() => hover(null)}
      onEdgeClick={(_, edge) => select({ kind: "line", id: edge.id })}
      onPaneClick={() => select(null)}
    >
      <Panel position="top-left" className="flex gap-1">
        {[
          { label: flowCopy.zoomIn, icon: <MagnifyingGlassPlusIcon />, run: () => flow.zoomIn() },
          {
            label: flowCopy.zoomOut,
            icon: <MagnifyingGlassMinusIcon />,
            run: () => flow.zoomOut(),
          },
          { label: flowCopy.fit, icon: <ArrowsInIcon />, run: fit },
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
