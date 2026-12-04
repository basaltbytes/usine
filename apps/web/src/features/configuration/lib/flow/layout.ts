/** A point on the canvas, in pixels: x to the right, y down. */
export type Point = readonly [number, number];

export type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** The sizes of the Flow view in pixels. The label and loop nodes' DOM uses the same sizes. */
export const flowSizes = {
  /** The width of a column: one loop and the gutter beside it. */
  column: 376,
  /** The height of the corridor below a band of loops, where lines run toward a label. */
  corridor: 76,
  /** The height of the corridor between a label and the loops that start on it. */
  connect: 44,
  row: 28,
  label: { width: 200, height: 52 },
  /**
   * `top` is the node's border, the rows' top border, and their padding above the first row;
   * `bottom` is the padding below the last row and the node's border.
   */
  loop: { width: 336, head: 54, chips: 26, top: 6, bottom: 5 },
  radius: 10,
} as const;

/** The space a line keeps from the nodes around a corridor and from another line's end. */
const MARGIN = 8;
const EXIT_SPACING = 4;
const TRACK_SPACING = 8;

export type LayoutLoop = {
  readonly id: string;
  /** The labels that the loop starts on, each by its index in the label order, with its connector's id. */
  readonly starts: ReadonlyArray<{ readonly id: string; readonly label: number }>;
  /** The number of header lines with label chips. */
  readonly chipLines: number;
  /** The rows in order, each with its lines to the labels at index `target` of the label order. */
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly lines: ReadonlyArray<{ readonly id: string; readonly target: number }>;
  }>;
};

type LayoutNode = Rect & { readonly id: string };

type LayoutLoopNode = LayoutNode & {
  /** The index of the label that the loop is under, or `null` for a loop under none. */
  readonly home: number | null;
  readonly rowsTop: number;
};

type LayoutLine = {
  readonly id: string;
  readonly loop: string;
  readonly row: string;
  readonly target: number;
  readonly points: ReadonlyArray<Point>;
};

/** A connector from a label that a loop starts on into the top of the loop's header. */
type LayoutStart = {
  readonly id: string;
  readonly loop: string;
  readonly label: number;
  readonly points: ReadonlyArray<Point>;
};

export type FlowLayout = {
  /** In label order, top to bottom. */
  readonly labels: ReadonlyArray<LayoutNode>;
  /** In reading order: by label, then left to right; the loops under no label last. */
  readonly loops: ReadonlyArray<LayoutLoopNode>;
  readonly lines: ReadonlyArray<LayoutLine>;
  readonly starts: ReadonlyArray<LayoutStart>;
  readonly width: number;
  readonly height: number;
};

type Span = readonly [number, number];

const {
  column: COLUMN,
  corridor: CORRIDOR,
  connect: CONNECT,
  row: ROW,
  label: LABEL,
  loop: LOOP,
} = flowSizes;
/** The space on each side of a loop in its column: half a gutter. */
const HALF_GUTTER = (COLUMN - LOOP.width) / 2;
/** A label is centered over the first column, inside the loops' x-range, clear of the gutters. */
const LABEL_X = (COLUMN - LABEL.width) / 2;
const LABEL_CENTER = COLUMN / 2;

const loopHeight = (loop: LayoutLoop) =>
  LOOP.head +
  loop.chipLines * LOOP.chips +
  LOOP.top +
  Math.max(1, loop.rows.length) * ROW +
  LOOP.bottom;

/** Returns the x-range of the gutter left of column `index`. */
const gutter = (index: number): Span => [
  index * COLUMN - HALF_GUTTER,
  index * COLUMN + HALF_GUTTER,
];

/** Returns `count` values spread evenly inside `[from, to]`, ends excluded. */
const spread = ([from, to]: Span, count: number) =>
  Array.from({ length: count }, (_, index) => from + ((index + 1) * (to - from)) / (count + 1));

const ordered = ([a, b]: Span): Span => [Math.min(a, b), Math.max(a, b)];

/**
 * Gives each span of `spans` a lane, the lowest whose spans so far all end before it starts, and
 * returns the lanes by key and their count. Spans in one lane never overlap.
 */
const lanes = <K>(spans: ReadonlyArray<{ readonly key: K; readonly span: Span }>) => {
  const ends: Array<number> = [];
  const lane = new Map<K, number>();
  for (const { key, span } of [...spans].sort(
    (a, b) => a.span[0] - b.span[0] || a.span[1] - b.span[1],
  )) {
    const free = ends.findIndex((end) => end + TRACK_SPACING <= span[0]);
    const index = free === -1 ? ends.length : free;
    ends[index] = span[1];
    lane.set(key, index);
  }
  return { lane, count: ends.length };
};

/** Returns `points` without the points that lie on the straight segment through their neighbours. */
const corners = (points: ReadonlyArray<Point>): ReadonlyArray<Point> =>
  points.filter((point, index) => {
    const before = points[index - 1];
    const after = points[index + 1];
    if (before === undefined || after === undefined) return true;
    return !(
      (before[0] === point[0] && point[0] === after[0]) ||
      (before[1] === point[1] && point[1] === after[1])
    );
  });

type Exit = {
  readonly id: string;
  readonly loop: string;
  readonly row: string;
  readonly target: number;
  /** A line `down` leaves the loop's left side for a later label; a `return` its right side. */
  readonly kind: "down" | "return";
  readonly gutter: number;
  readonly edge: number;
  readonly y: number;
  /** The band whose corridor the line runs along. */
  readonly corridor: number;
};

/**
 * Places the labels top to bottom in `labels` order, each with the loops that start on it side by
 * side below it, and the loops that start on no label last. Each loop is under the first label in
 * the order that it starts on. A line to a later label leaves its row on the left, runs down the
 * gutter beside the loop, along the corridor above that label, and down into it. A line to the
 * loop's own label or an earlier one leaves on the right, runs down to the corridor below its band,
 * out to the side gutter right of every column, up it on its own track, and into the label's right
 * side. A connector runs from the label a loop is under down into the loop's header; one from
 * another label the loop starts on comes along the side gutter. Lines and connectors that run
 * along a gutter or corridor together take different tracks there, and none crosses a node. A
 * node's x depends only on the label order and on which loops are under which label, never on a
 * loop's rows, and a loop's rows move only the nodes below its band.
 */
export const layoutFlow = (
  labels: ReadonlyArray<string>,
  loops: ReadonlyArray<LayoutLoop>,
): FlowLayout => {
  const inRow = (loop: LayoutLoop) =>
    loop.starts.filter(({ label }) => label >= 0 && label < labels.length);
  const homeOf = (loop: LayoutLoop) => {
    const starts = inRow(loop).map(({ label }) => label);
    return starts.length === 0 ? null : Math.min(...starts);
  };
  const byId = (left: LayoutLoop, right: LayoutLoop) => left.id.localeCompare(right.id);
  const bands = [
    ...labels.map((_, index) => loops.filter((loop) => homeOf(loop) === index).sort(byId)),
    loops.filter((loop) => homeOf(loop) === null).sort(byId),
  ];
  const columns = Math.max(1, ...bands.map((band) => band.length));
  const sideLeft = columns * COLUMN + HALF_GUTTER;

  const labelNodes: Array<LayoutNode> = [];
  const placed: Array<{
    readonly loop: LayoutLoop;
    readonly node: LayoutLoopNode;
    readonly band: number;
    readonly column: number;
  }> = [];
  /** By band: the corridor between its label and its loops, and the corridor below it. */
  const connects = new Map<number, Span>();
  const corridors = new Map<number, Span>();
  let y = 0;
  bands.forEach((band, index) => {
    const label = labels[index];
    if (label !== undefined) {
      labelNodes.push({ id: label, x: LABEL_X, y, width: LABEL.width, height: LABEL.height });
      y += LABEL.height;
    } else if (band.length === 0) return;
    if (band.length > 0) {
      if (label !== undefined) {
        connects.set(index, [y, y + CONNECT]);
        y += CONNECT;
      }
      const top = y;
      band.forEach((loop, column) => {
        const node: LayoutLoopNode = {
          id: loop.id,
          home: label === undefined ? null : index,
          x: column * COLUMN + HALF_GUTTER,
          y: top,
          width: LOOP.width,
          height: loopHeight(loop),
          rowsTop: top + LOOP.head + loop.chipLines * LOOP.chips + LOOP.top,
        };
        placed.push({ loop, node, band: index, column });
      });
      y += Math.max(...band.map(loopHeight));
    }
    corridors.set(index, [y, y + CORRIDOR]);
    y += CORRIDOR;
  });

  const exits = placed.flatMap(({ loop, node, band, column }): ReadonlyArray<Exit> =>
    loop.rows.flatMap((row, rowIndex) => {
      const middle = node.rowsTop + rowIndex * ROW + ROW / 2;
      const targets = row.lines
        .filter(({ target }) => target >= 0 && target < labels.length)
        .map(
          (line) =>
            ({
              ...line,
              kind: band < labels.length && line.target > band ? "down" : "return",
            }) as const,
        )
        .sort((a, b) => a.target - b.target);
      return (["down", "return"] as const).flatMap((kind) => {
        const out = targets.filter((line) => line.kind === kind);
        const spacing = Math.min(EXIT_SPACING, (ROW - MARGIN) / Math.max(1, out.length));
        return out.map((line, order) => ({
          id: line.id,
          loop: loop.id,
          row: row.id,
          target: line.target,
          kind,
          gutter: kind === "down" ? column : column + 1,
          edge: kind === "down" ? node.x : node.x + node.width,
          y: middle + (order - (out.length - 1) / 2) * spacing,
          corridor: kind === "down" ? line.target - 1 : band,
        }));
      });
    }),
  );
  const corridorOf = (exit: Exit): Span => corridors.get(exit.corridor) ?? [exit.y, exit.y];

  // In a gutter, lines out of the loop on its right take tracks from its right edge, lines out of
  // the loop on its left from its left edge; a line keeps its track down to its corridor.
  const tracks = new Map<string, number>();
  for (const index of new Set(exits.map((exit) => exit.gutter))) {
    const [from, to] = gutter(index);
    const inside = exits.filter((exit) => exit.gutter === index);
    const group = (kind: Exit["kind"]) =>
      lanes(
        inside
          .filter((exit) => exit.kind === kind)
          .map((exit) => ({ key: exit.id, span: [exit.y, corridorOf(exit)[1]] as const })),
      );
    const fromRight = group("down");
    const fromLeft = group("return");
    const spacing = Math.min(TRACK_SPACING, (to - from) / (fromLeft.count + fromRight.count + 1));
    fromLeft.lane.forEach((lane, id) => tracks.set(id, from + (lane + 1) * spacing));
    fromRight.lane.forEach((lane, id) => tracks.set(id, to - (lane + 1) * spacing));
  }
  const trackOf = (exit: Exit) => tracks.get(exit.id) ?? exit.edge;

  // A line down enters the top of its label at its own point, in the order of the tracks.
  const entries = new Map<string, number>();
  labelNodes.forEach((label, index) => {
    const incoming = exits
      .filter((exit) => exit.kind === "down" && exit.target === index)
      .sort((a, b) => trackOf(a) - trackOf(b));
    const points = spread(
      [label.x + 2 * MARGIN, label.x + label.width - 2 * MARGIN],
      incoming.length,
    );
    incoming.forEach((exit, order) => entries.set(exit.id, points[order] ?? label.x));
  });

  // Connectors: from the label a loop is under, and from each other label it starts on.
  const homeStarts = placed.flatMap(({ loop, node, band, column }) =>
    inRow(loop)
      .filter(({ label }) => label === band)
      .map((start) => ({ ...start, loop: loop.id, node, band, column })),
  );
  const otherStarts = placed.flatMap(({ loop, node, band }) =>
    inRow(loop)
      .filter(({ label }) => label !== band)
      .sort((a, b) => a.label - b.label)
      .map((start, order, all) => ({
        ...start,
        loop: loop.id,
        node,
        band,
        end:
          spread([node.x + node.width / 2, node.x + node.width - 2 * MARGIN], all.length)[order] ??
          node.x,
      })),
  );

  // The side gutter: one track for each line back to an earlier label and each connector from
  // another label, the shortest nearest the columns.
  const corridorY = new Map<string, number>();
  for (const [index, [top, bottom]] of corridors) {
    const runs = exits
      .filter((exit) => exit.corridor === index)
      .map((exit) => ({
        key: exit.id,
        span: ordered([
          trackOf(exit),
          exit.kind === "down" ? (entries.get(exit.id) ?? 0) : sideLeft,
        ]),
      }));
    const { lane, count } = lanes(runs);
    const band = bottom - top - 2 * MARGIN;
    lane.forEach((value, id) =>
      corridorY.set(id, top + MARGIN + ((value + 1) * band) / (count + 1)),
    );
  }
  const connectY = new Map<string, number>();
  for (const [index, [top, bottom]] of connects) {
    // A home connector to a farther column runs higher; connectors from the side gutter run below,
    // the one into the leftmost end highest.
    const home = homeStarts.filter((start) => start.band === index && start.column > 0);
    const other = otherStarts.filter((start) => start.band === index).sort((a, b) => a.end - b.end);
    const keys = [
      ...home.sort((a, b) => b.column - a.column).map(({ id }) => id),
      ...other.map(({ id }) => id),
    ];
    const band = bottom - top - 2 * MARGIN;
    keys.forEach((id, order) =>
      connectY.set(id, top + MARGIN + ((order + 1) * band) / (keys.length + 1)),
    );
  }

  const ports = new Map<string, number>();
  const side = [
    ...exits
      .filter((exit) => exit.kind === "return")
      .map((exit) => ({ id: exit.id, label: exit.target, far: corridorY.get(exit.id) ?? exit.y })),
    ...otherStarts.map((start) => ({
      id: start.id,
      label: start.label,
      far: connectY.get(start.id) ?? start.node.y,
    })),
  ];
  labelNodes.forEach((label, index) => {
    const here = side.filter((item) => item.label === index).sort((a, b) => a.far - b.far);
    const points = spread([label.y + MARGIN, label.y + label.height - MARGIN], here.length);
    here.forEach((item, order) => ports.set(item.id, points[order] ?? label.y));
  });
  const sideTracks = new Map<string, number>();
  side
    .map((item) => ({ ...item, length: Math.abs(item.far - (ports.get(item.id) ?? 0)) }))
    .sort((a, b) => a.length - b.length || a.id.localeCompare(b.id))
    .forEach((item, order) => sideTracks.set(item.id, sideLeft + (order + 1) * TRACK_SPACING));

  const lines = exits.map((exit): LayoutLine => {
    const x = trackOf(exit);
    const run = corridorY.get(exit.id) ?? exit.y;
    const label = labelNodes[exit.target];
    const labelY = label?.y ?? 0;
    const points: ReadonlyArray<Point> =
      exit.kind === "down"
        ? [
            [exit.edge, exit.y],
            [x, exit.y],
            [x, run],
            [entries.get(exit.id) ?? x, run],
            [entries.get(exit.id) ?? x, labelY],
          ]
        : [
            [exit.edge, exit.y],
            [x, exit.y],
            [x, run],
            [sideTracks.get(exit.id) ?? sideLeft, run],
            [sideTracks.get(exit.id) ?? sideLeft, ports.get(exit.id) ?? labelY],
            [(label?.x ?? 0) + LABEL.width, ports.get(exit.id) ?? labelY],
          ];
    return {
      id: exit.id,
      loop: exit.loop,
      row: exit.row,
      target: exit.target,
      points: corners(points),
    };
  });

  const starts: ReadonlyArray<LayoutStart> = [
    ...homeStarts.map((start): LayoutStart => {
      const label = labelNodes[start.label];
      const bottom = (label?.y ?? 0) + LABEL.height;
      const end = start.node.x + start.node.width / 2;
      const count = homeStarts.filter(({ band }) => band === start.band).length;
      const from =
        start.column === 0
          ? LABEL_CENTER
          : (spread([LABEL_CENTER, LABEL_X + LABEL.width - 2 * MARGIN], count - 1)[
              start.column - 1
            ] ?? LABEL_CENTER);
      const run = connectY.get(start.id) ?? bottom;
      return {
        id: start.id,
        loop: start.loop,
        label: start.label,
        points: corners(
          start.column === 0
            ? [
                [from, bottom],
                [end, start.node.y],
              ]
            : [
                [from, bottom],
                [from, run],
                [end, run],
                [end, start.node.y],
              ],
        ),
      };
    }),
    ...otherStarts.map((start): LayoutStart => {
      const label = labelNodes[start.label];
      const port = ports.get(start.id) ?? label?.y ?? 0;
      const track = sideTracks.get(start.id) ?? sideLeft;
      const run = connectY.get(start.id) ?? start.node.y;
      return {
        id: start.id,
        loop: start.loop,
        label: start.label,
        points: [
          [(label?.x ?? 0) + LABEL.width, port],
          [track, port],
          [track, run],
          [start.end, run],
          [start.end, start.node.y],
        ],
      };
    }),
  ];

  const nodes = [...labelNodes, ...placed.map(({ node }) => node)];
  const points = [...lines, ...starts].flatMap((line) => line.points);
  return {
    labels: labelNodes,
    loops: placed.map(({ node }) => node),
    lines,
    starts,
    width: Math.max(
      columns * COLUMN,
      ...nodes.map(({ x, width }) => x + width),
      ...points.map(([x]) => x + MARGIN),
    ),
    height: Math.max(
      0,
      ...nodes.map((node) => node.y + node.height),
      ...points.map(([, py]) => py),
    ),
  };
};

/** The space between the bottom of the layout and the slot of a new label. */
const SLOT_GAP = 20;

/** Returns the place of the slot of a new label: a label's size, below the layout, in the labels' column. */
export const labelSlot = (layout: FlowLayout): Rect => ({
  x: LABEL_X,
  y: layout.height + SLOT_GAP,
  width: LABEL.width,
  height: LABEL.height,
});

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
