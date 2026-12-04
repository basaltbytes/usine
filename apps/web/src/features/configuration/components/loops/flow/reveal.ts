import { getNodesBounds, getViewportForBounds, useReactFlow } from "@xyflow/react";

/** The space kept between a node and the canvas's edge when the canvas pans or zooms to show it. */
export const REVEAL_MARGIN = 24;

/** The least and the greatest zoom of the canvas. */
export const ZOOM = { min: 0.4, max: 1.5 } as const;

/** Returns how far to move the span `start` to `end` so that it fits in `0` to `size`. */
const shift = (start: number, end: number, size: number) =>
  start < REVEAL_MARGIN || end - start > size - 2 * REVEAL_MARGIN
    ? REVEAL_MARGIN - start
    : end > size - REVEAL_MARGIN
      ? size - REVEAL_MARGIN - end
      : 0;

/**
 * Returns a function that pans the canvas in `pane`, at once, so that the node around `target` is
 * in view, clear of the `right` pixels of the pane that the loop drawer covers. Keyboard focus and
 * the drawer use it. It reads the node's place from the flow, not from the DOM, which the
 * browser's scroll to a focused element can shift for a moment.
 */
export const useReveal = () => {
  const flow = useReactFlow();
  return (pane: HTMLElement | null, target: Element | null, right = 0) => {
    const id = target?.closest(".react-flow__node")?.getAttribute("data-id");
    const node = id === null || id === undefined ? undefined : flow.getInternalNode(id);
    if (pane === null || node === undefined) return;
    const viewport = flow.getViewport();
    const { x: nodeX, y: nodeY } = node.internals.positionAbsolute;
    const left = nodeX * viewport.zoom + viewport.x;
    const top = nodeY * viewport.zoom + viewport.y;
    const width = (node.measured.width ?? node.width ?? 0) * viewport.zoom;
    const height = (node.measured.height ?? node.height ?? 0) * viewport.zoom;
    const x = shift(left, left + width, pane.clientWidth - right);
    const y = shift(top, top + height, pane.clientHeight);
    if (x === 0 && y === 0) return;
    void flow.setViewport({ ...viewport, x: viewport.x + x, y: viewport.y + y });
  };
};

/**
 * Returns a function that zooms and pans the canvas in `pane`, at once, so that every node is in
 * view, clear of the `right` pixels of the pane that the loop drawer covers. It reads the nodes'
 * places from the flow. xyflow's `fitView` waits until xyflow has measured the nodes, which it does
 * again after each render, and then fits only the nodes measured so far.
 */
export const useFit = () => {
  const flow = useReactFlow();
  return (pane: HTMLElement | null, right = 0) => {
    if (pane === null) return;
    void flow.setViewport(
      getViewportForBounds(
        getNodesBounds(flow.getNodes()),
        pane.clientWidth - right,
        pane.clientHeight,
        ZOOM.min,
        ZOOM.max,
        REVEAL_MARGIN,
      ),
    );
  };
};
