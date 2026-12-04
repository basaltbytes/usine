import { useReactFlow } from "@xyflow/react";

/** The space kept between a node and the edge of the canvas when the canvas pans to show it. */
export const REVEAL_MARGIN = 24;

/** Returns how far to move the span `start` to `end` so that it fits in `from` to `to`. */
const shift = (start: number, end: number, from: number, to: number) =>
  start < from + REVEAL_MARGIN || end - start > to - from - 2 * REVEAL_MARGIN
    ? from + REVEAL_MARGIN - start
    : end > to - REVEAL_MARGIN
      ? to - REVEAL_MARGIN - end
      : 0;

/**
 * Returns a function that pans the canvas in `pane`, at once, so that the node around `target` is
 * in view. Keyboard focus and the side panel, which narrows the canvas, use it.
 */
export const useReveal = () => {
  const flow = useReactFlow();
  return (pane: Element | null, target: Element | null) => {
    const box = pane?.getBoundingClientRect();
    const node = target?.closest(".react-flow__node")?.getBoundingClientRect();
    if (box === undefined || node === undefined) return;
    const x = shift(node.left, node.right, box.left, box.right);
    const y = shift(node.top, node.bottom, box.top, box.bottom);
    if (x === 0 && y === 0) return;
    const viewport = flow.getViewport();
    void flow.setViewport({ ...viewport, x: viewport.x + x, y: viewport.y + y });
  };
};
