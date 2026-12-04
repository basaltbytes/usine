/** A point on the canvas, in pixels: x to the right, y down. */
export type Point = readonly [number, number];

export type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** The sizes of the Flow view in pixels. The loop node's DOM uses the same heights. */
export const flowSizes = {
  /** The width of a column: one loop and the gutter beside it. */
  column: 268,
  /** The height of the corridor between the label row and the loops. */
  corridor: 76,
  row: 28,
  label: { width: 176, height: 60 },
  /**
   * `top` is the node's border, the rows' top border, and their padding above the first row;
   * `bottom` is the padding below the last row and the node's border.
   */
  loop: { width: 228, head: 54, chips: 26, top: 6, bottom: 5 },
  radius: 10,
} as const;

/** The space a line keeps from the nodes around the corridor and from another line's end. */
const MARGIN = 8;
const EXIT_SPACING = 4;
const TRACK_SPACING = 8;

export type LayoutLoop = {
  readonly id: string;
  /** The index in the label row of the label under which the loop is, or `null` for none. */
  readonly home: number | null;
  /** The number of header lines with label chips. */
  readonly chipLines: number;
  /** The rows in order, each with its lines to the labels at index `target` of the row. */
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly lines: ReadonlyArray<{ readonly id: string; readonly target: number }>;
  }>;
};

type LayoutNode = Rect & { readonly id: string };
type LayoutLoopNode = LayoutNode & { readonly rowsTop: number };

type LayoutLine = {
  readonly id: string;
  readonly loop: string;
  readonly row: string;
  readonly target: number;
  readonly points: ReadonlyArray<Point>;
};

export type FlowLayout = {
  /** In label row order. */
  readonly labels: ReadonlyArray<LayoutNode>;
  /** In reading order: by column, left to right. */
  readonly loops: ReadonlyArray<LayoutLoopNode>;
  readonly lines: ReadonlyArray<LayoutLine>;
  readonly width: number;
  readonly height: number;
};

const { column: COLUMN, corridor: CORRIDOR, row: ROW, label: LABEL, loop: LOOP } = flowSizes;
/** The space on each side of a loop in its column: half a gutter. */
const HALF_GUTTER = (COLUMN - LOOP.width) / 2;
const LOOPS_TOP = LABEL.height + CORRIDOR;

const loopHeight = (loop: LayoutLoop) =>
  LOOP.head +
  loop.chipLines * LOOP.chips +
  LOOP.top +
  Math.max(1, loop.rows.length) * ROW +
  LOOP.bottom;

/** Returns the x-range of the gutter left of column `index`. */
const gutter = (index: number): readonly [number, number] => [
  index * COLUMN - HALF_GUTTER,
  index * COLUMN + HALF_GUTTER,
];

type Exit = {
  readonly id: string;
  readonly loop: string;
  readonly row: string;
  readonly target: number;
  readonly side: "left" | "right";
  readonly gutter: number;
  readonly edge: number;
  readonly y: number;
};

/** Returns `count` x positions spread over `intervals`, left to right, ends excluded. */
const spread = (intervals: ReadonlyArray<readonly [number, number]>, count: number) => {
  const total = intervals.reduce((sum, [from, to]) => sum + to - from, 0);
  return Array.from({ length: count }, (_, index) => {
    let distance = ((index + 1) * total) / (count + 1);
    for (const [from, to] of intervals) {
      if (distance <= to - from) return from + distance;
      distance -= to - from;
    }
    return intervals.at(-1)?.[1] ?? 0;
  });
};

/** Returns `[from, to]` without the parts that `holes` cover. */
const without = (
  [from, to]: readonly [number, number],
  holes: ReadonlyArray<readonly [number, number]>,
): ReadonlyArray<readonly [number, number]> =>
  holes
    .filter(([start, end]) => end > from && start < to)
    .sort(([left], [right]) => left - right)
    .reduce<ReadonlyArray<readonly [number, number]>>(
      (parts, [start, end]) => {
        const last = parts.at(-1);
        if (last === undefined) return parts;
        const [lastFrom, lastTo] = last;
        return [
          ...parts.slice(0, -1),
          ...(start > lastFrom ? [[lastFrom, Math.min(start, lastTo)] as const] : []),
          ...(end < lastTo ? [[Math.max(end, lastFrom), lastTo] as const] : []),
        ];
      },
      [[from, to]],
    );

/**
 * Places the label row in `labels` order and each loop under the label at its `home`, side by side
 * when several share a label, then routes each line: sideways out of its row, up the gutter beside
 * the loop, along the corridor under the labels, and up into the label. Each line has its own track
 * in its gutter and its own point under its label; lines whose runs along the corridor overlap take
 * different tracks there. No line crosses a node. A node's position depends only on the label order
 * and on which loops are under which label, never on a loop's rows.
 */
export const layoutFlow = (
  labels: ReadonlyArray<string>,
  loops: ReadonlyArray<LayoutLoop>,
): FlowLayout => {
  const byId = (left: LayoutLoop, right: LayoutLoop) => left.id.localeCompare(right.id);
  const groups = labels.map((_, index) => loops.filter(({ home }) => home === index).sort(byId));
  const unlabelled = loops.filter(({ home }) => home === null || home >= labels.length);
  let column = 0;
  const labelNodes: Array<LayoutNode> = [];
  const placed: Array<{ readonly loop: LayoutLoop; readonly column: number }> = [];
  labels.forEach((id, index) => {
    const group = groups[index] ?? [];
    const span = Math.max(1, group.length);
    labelNodes.push({
      id,
      x: column * COLUMN + (span * COLUMN - LABEL.width) / 2,
      y: 0,
      width: LABEL.width,
      height: LABEL.height,
    });
    group.forEach((loop, offset) => placed.push({ loop, column: column + offset }));
    column += span;
  });
  unlabelled.sort(byId).forEach((loop) => placed.push({ loop, column: column++ }));

  const loopNodes = placed.map(({ loop, column: index }) => ({
    id: loop.id,
    x: index * COLUMN + HALF_GUTTER,
    y: LOOPS_TOP,
    width: LOOP.width,
    height: loopHeight(loop),
    rowsTop: LOOPS_TOP + LOOP.head + loop.chipLines * LOOP.chips + LOOP.top,
  }));

  const exits = placed.flatMap(({ loop, column: index }, position): ReadonlyArray<Exit> => {
    const node = loopNodes[position];
    if (node === undefined) return [];
    const center = node.x + node.width / 2;
    return loop.rows.flatMap((row, rowIndex) => {
      const middle = node.rowsTop + rowIndex * ROW + ROW / 2;
      const targets = row.lines.flatMap((line) => {
        const label = labelNodes[line.target];
        return label === undefined
          ? []
          : [{ ...line, side: label.x + label.width / 2 > center ? "right" : "left", x: label.x }];
      });
      return (["left", "right"] as const).flatMap((side) => {
        const out = targets.filter((line) => line.side === side).sort((a, b) => a.x - b.x);
        const spacing = Math.min(EXIT_SPACING, (ROW - MARGIN) / Math.max(1, out.length));
        return out.map((line, order) => ({
          id: line.id,
          loop: loop.id,
          row: row.id,
          target: line.target,
          side,
          gutter: side === "left" ? index : index + 1,
          edge: side === "left" ? node.x : node.x + node.width,
          y: middle + (order - (out.length - 1) / 2) * spacing,
        }));
      });
    });
  });

  const tracks = new Map<string, number>();
  for (const index of new Set(exits.map((exit) => exit.gutter))) {
    const [from, to] = gutter(index);
    const inside = exits.filter((exit) => exit.gutter === index);
    // Lines out of the loop on the gutter's left take tracks from its left edge, lines out of the
    // loop on its right from its right edge; a lower row takes a track farther from its loop.
    const fromLeft = inside.filter(({ side }) => side === "right").sort((a, b) => a.y - b.y);
    const fromRight = inside.filter(({ side }) => side === "left").sort((a, b) => a.y - b.y);
    const spacing = Math.min(TRACK_SPACING, (to - from) / (inside.length + 1));
    fromLeft.forEach((exit, order) => tracks.set(exit.id, from + (order + 1) * spacing));
    fromRight.forEach((exit, order) => tracks.set(exit.id, to - (order + 1) * spacing));
  }

  const gutters = Array.from({ length: column + 1 }, (_, index) => gutter(index)).map(
    ([from, to]) => [from - 2, to + 2] as const,
  );
  const entries = new Map<string, number>();
  labelNodes.forEach((label, index) => {
    const incoming = exits
      .filter(({ target }) => target === index)
      .sort((a, b) => (tracks.get(a.id) ?? 0) - (tracks.get(b.id) ?? 0));
    const range = [label.x + 2 * MARGIN, label.x + label.width - 2 * MARGIN] as const;
    const points = spread(without(range, gutters), incoming.length);
    incoming.forEach((exit, order) => entries.set(exit.id, points[order] ?? label.x));
  });

  // Lines whose corridor runs overlap take different tracks; others can share one.
  const runs = exits
    .map((exit) => {
      const x = tracks.get(exit.id) ?? exit.edge;
      const entry = entries.get(exit.id) ?? x;
      return { exit, from: Math.min(x, entry), to: Math.max(x, entry) };
    })
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const ends: Array<number> = [];
  const lanes = new Map<string, number>();
  for (const run of runs) {
    const free = ends.findIndex((end) => end + TRACK_SPACING <= run.from);
    const lane = free === -1 ? ends.length : free;
    ends[lane] = run.to;
    lanes.set(run.exit.id, lane);
  }
  const top = LABEL.height + MARGIN;
  const band = CORRIDOR - 2 * MARGIN;

  const lines = exits.map((exit): LayoutLine => {
    const x = tracks.get(exit.id) ?? exit.edge;
    const entry = entries.get(exit.id) ?? x;
    const y = top + (((lanes.get(exit.id) ?? 0) + 1) * band) / (ends.length + 1);
    return {
      id: exit.id,
      loop: exit.loop,
      row: exit.row,
      target: exit.target,
      points: [
        [exit.edge, exit.y],
        [x, exit.y],
        [x, y],
        [entry, y],
        [entry, LABEL.height],
      ],
    };
  });

  return {
    labels: labelNodes,
    loops: loopNodes,
    lines,
    width: column * COLUMN,
    height: Math.max(LOOPS_TOP, ...loopNodes.map(({ y, height }) => y + height)),
  };
};

/** Returns an SVG path through `points` whose corners are rounded with `radius`. */
export const roundedPath = (points: ReadonlyArray<Point>, radius: number): string =>
  points
    .map(([x, y], index) => {
      const before = points[index - 1];
      const after = points[index + 1];
      if (before === undefined) return `M ${x} ${y}`;
      if (after === undefined) return `L ${x} ${y}`;
      const toward = ([px, py]: Point): Point => {
        const length = Math.hypot(px - x, py - y);
        if (length === 0) return [x, y];
        const reach = Math.min(radius, length / 2);
        return [x + ((px - x) / length) * reach, y + ((py - y) / length) * reach];
      };
      const [inX, inY] = toward(before);
      const [outX, outY] = toward(after);
      return `L ${inX} ${inY} Q ${x} ${y} ${outX} ${outY}`;
    })
    .join(" ");
