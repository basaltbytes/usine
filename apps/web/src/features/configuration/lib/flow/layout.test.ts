import { expect, it } from "vitest";
import { applyEdit } from "./edits";
import { dogfoodFlowLoop, dogfoodLabels, dogfoodLoopNames, dogfoodProject } from "./fixture";
import { labelFields, labelRow, layoutLoops } from "./graph";
import {
  labelSlot,
  layoutFlow,
  type FlowLayout,
  type LayoutLoop,
  type Point,
  type Rect,
} from "./layout";
import type { FlowLoop } from "./model";

type Segment = { readonly line: string; readonly from: Point; readonly to: Point };

const segments = (layout: FlowLayout): ReadonlyArray<Segment> =>
  [...layout.lines, ...layout.starts].flatMap(({ id, points }) =>
    points.slice(1).flatMap((to, index) => {
      const from = points[index];
      return from === undefined ? [] : [{ line: id, from, to }];
    }),
  );

const span = (a: number, b: number) => [Math.min(a, b), Math.max(a, b)] as const;

/** Whether `segment`, which is horizontal or vertical, passes through the inside of `rect`. */
const crosses = ({ from: [x1, y1], to: [x2, y2] }: Segment, rect: Rect) => {
  const [left, right] = span(x1, x2);
  const [top, bottom] = span(y1, y2);
  const insideX = (x: number) => x > rect.x && x < rect.x + rect.width;
  const insideY = (y: number) => y > rect.y && y < rect.y + rect.height;
  return y1 === y2
    ? insideY(y1) && left < rect.x + rect.width && right > rect.x
    : insideX(x1) && top < rect.y + rect.height && bottom > rect.y;
};

/** Whether two segments run on the same track: on one line, overlapping for some length. */
const shareTrack = (a: Segment, b: Segment) => {
  const horizontal = (segment: Segment) => segment.from[1] === segment.to[1];
  if (horizontal(a) !== horizontal(b)) return false;
  const axis = horizontal(a) ? 1 : 0;
  const along = horizontal(a) ? 0 : 1;
  if (Math.abs(a.from[axis] - b.from[axis]) > 0.5) return false;
  const [aFrom, aTo] = span(a.from[along], a.to[along]);
  const [bFrom, bTo] = span(b.from[along], b.to[along]);
  return Math.min(aTo, bTo) - Math.max(aFrom, bFrom) > 0.5;
};

const dogfood = (loops: ReadonlyArray<FlowLoop>) => {
  const row = labelRow(dogfoodProject(), dogfoodLabels().map(labelFields), loops);
  return layoutFlow(
    row.map(({ name }) => name),
    layoutLoops(row, loops),
  );
};

/** Returns a generator of numbers in [0, 1) that repeats for the same `seed` (mulberry32). */
const numbers = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

/** Returns a label row and loops drawn from `seed`, crowded enough to fill gutters and corridor. */
const crowded = (seed: number) => {
  const next = numbers(seed);
  const pick = (count: number) => Math.floor(next() * count);
  const labels = Array.from({ length: 2 + pick(7) }, (_, index) => `label-${index}`);
  const loops = Array.from({ length: 1 + pick(7) }, (_, index): LayoutLoop => ({
    id: `loop-${index}`,
    starts:
      next() < 0.15
        ? []
        : [...new Set(Array.from({ length: 1 + pick(3) }, () => pick(labels.length)))]
            .sort((a, b) => a - b)
            .map((label) => ({ id: `loop-${index}|trigger|${label}`, label })),
    chipLines: pick(3),
    rows: Array.from({ length: pick(7) }, (_, row) => ({
      id: `row-${row}`,
      lines: [...new Set(Array.from({ length: pick(4) }, () => pick(labels.length)))].map(
        (target) => ({ id: `loop-${index}|row-${row}|${target}`, target }),
      ),
    })),
  }));
  return { labels, loops };
};

const seeds = Array.from({ length: 200 }, (_, index) => index + 1);

const layouts = () => [
  dogfood(dogfoodLoopNames.map(dogfoodFlowLoop)),
  ...seeds.map((seed) => {
    const { labels, loops } = crowded(seed);
    return layoutFlow(labels, loops);
  }),
];

it("routes no line or connector through a label or a loop", () => {
  for (const layout of layouts()) {
    const nodes = [...layout.labels, ...layout.loops];
    const crossings = segments(layout).flatMap((segment) =>
      nodes.filter((node) => crosses(segment, node)).map((node) => [segment.line, node.id]),
    );
    expect(crossings).toEqual([]);
  }
});

it("gives two lines or connectors no shared track", () => {
  for (const layout of layouts()) {
    const all = segments(layout);
    const shared = all.flatMap((a, index) =>
      all
        .slice(index + 1)
        .filter((b) => a.line !== b.line && shareTrack(a, b))
        .map((b) => [a.line, b.line]),
    );
    expect(shared).toEqual([]);
  }
});

const positions = (layout: FlowLayout) =>
  new Map([...layout.labels, ...layout.loops].map(({ id, x, y }) => [id, [x, y] as const]));

/**
 * Expects every node of `after` at the x of `before`, and every node of `before` that starts above
 * `bottom` at its y.
 */
const expectInPlace = (before: FlowLayout, after: FlowLayout, bottom: number, message: string) => {
  const moved = positions(after);
  for (const [id, [x, y]] of positions(before)) {
    expect(moved.get(id)?.[0], `${message}: x of ${id}`).toBe(x);
    if (y < bottom) expect(moved.get(id)?.[1], `${message}: y of ${id}`).toBe(y);
  }
};

it("moves no node sideways, and none above the band of a loop that loses an outcome", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  const before = dogfood(loops);
  for (const loop of loops)
    for (const { name } of loop.labels?.outcomes ?? []) {
      const after = loops.map((other) =>
        other === loop ? applyEdit(loop, { _tag: "RemoveOutcome", name }) : other,
      );
      const node = before.loops.find(({ id }) => id === loop.name);
      expectInPlace(before, dogfood(after), (node?.y ?? 0) + 1, `${loop.name} without ${name}`);
    }
});

it("moves no node sideways, and none above the band of a crowded loop that loses a row", () => {
  for (const seed of seeds) {
    const { labels, loops } = crowded(seed);
    const before = layoutFlow(labels, loops);
    for (const loop of loops) {
      const fewer = loops.map((other) =>
        other === loop ? { ...loop, rows: loop.rows.slice(1) } : other,
      );
      const node = before.loops.find(({ id }) => id === loop.id);
      expectInPlace(
        before,
        layoutFlow(labels, fewer),
        (node?.y ?? 0) + 1,
        `seed ${seed}, ${loop.id}`,
      );
    }
  }
});

it("places the labels top to bottom and each loop below the first label it starts on", () => {
  for (const layout of layouts()) {
    const ys = layout.labels.map(({ y }) => y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    for (const loop of layout.loops) {
      const home = loop.home === null ? undefined : layout.labels[loop.home];
      const next = loop.home === null ? undefined : layout.labels[loop.home + 1];
      if (home !== undefined) expect(loop.y).toBeGreaterThan(home.y + home.height);
      if (next !== undefined) expect(loop.y + loop.height).toBeLessThan(next.y);
      if (loop.home === null)
        expect(loop.y).toBeGreaterThan(Math.max(0, ...layout.labels.map(({ y }) => y)));
    }
  }
});

it("draws one connector from each label a loop starts on into the top of the loop", () => {
  const layout = dogfood(dogfoodLoopNames.map(dogfoodFlowLoop));
  expect(layout.starts.map(({ id }) => id).sort()).toEqual(
    [
      "usine/act-on-findings|trigger|agent-review-findings",
      "usine/rebase-pr|trigger|ready-for-review",
      "usine/rebase-pr|trigger|ready-to-merge",
      "usine/review-pr|trigger|ready-for-review",
      "usine/start-dev|trigger|ready-for-agent",
    ].sort(),
  );
  for (const start of layout.starts) {
    const label = layout.labels[start.label];
    const loop = layout.loops.find(({ id }) => id === start.loop);
    const [first, ...rest] = start.points;
    const last = rest.at(-1);
    if (label === undefined || loop === undefined || first === undefined || last === undefined)
      throw new Error(`Expected the ends of ${start.id}`);
    // It leaves the label's bottom or right side, and enters the loop's top from above.
    const onBottom = first[1] === label.y + label.height;
    const onRight = first[0] === label.x + label.width;
    expect(onBottom || onRight, start.id).toBe(true);
    expect(last[1], start.id).toBe(loop.y);
    expect(last[0]).toBeGreaterThan(loop.x);
    expect(last[0]).toBeLessThan(loop.x + loop.width);
    expect(start.points.at(-2)?.[1]).toBeLessThan(loop.y);
  }
});

it("runs a line down into a later label, and back up the side gutter into an earlier one", () => {
  const layout = dogfood(dogfoodLoopNames.map(dogfoodFlowLoop));
  const right = Math.max(...[...layout.labels, ...layout.loops].map(({ x, width }) => x + width));
  const line = (id: string) => {
    const found = layout.lines.find((entry) => entry.id === id);
    if (found === undefined) throw new Error(`No line ${id}`);
    const label = layout.labels[found.target];
    const end = found.points.at(-1);
    if (label === undefined || end === undefined) throw new Error(`No end of ${id}`);
    return { found, label, end };
  };
  // start-dev adds agent-in-progress, which is later: the line enters the label's top.
  const down = line("usine/start-dev|start|agent-in-progress");
  expect(down.end[1]).toBe(down.label.y);
  expect(down.found.points.at(-2)?.[1]).toBeLessThan(down.label.y);
  // act-on-findings adds ready-for-review, which is earlier: the line returns along the side gutter.
  const back = line("usine/act-on-findings|green|ready-for-review");
  expect(back.end[0]).toBe(back.label.x + back.label.width);
  expect(Math.max(...back.found.points.map(([x]) => x))).toBeGreaterThan(right);
  // Each line back up has its own track in the side gutter.
  const sideTracks = layout.lines
    .map(({ points }) => Math.max(...points.map(([x]) => x)))
    .filter((x) => x > right);
  expect(new Set(sideTracks).size).toBe(sideTracks.length);
});

it("puts the slot of a new label below the layout, in the labels' column, at a label's size", () => {
  const layout = dogfood(dogfoodLoopNames.map(dogfoodFlowLoop));
  const slot = labelSlot(layout);
  const [first] = layout.labels;
  expect(slot.x).toBe(first?.x);
  expect([slot.width, slot.height]).toEqual([first?.width, first?.height]);
  expect(slot.y).toBeGreaterThan(layout.height);
  const bottoms = [...layout.labels, ...layout.loops].map(({ y, height }) => y + height);
  expect(Math.max(...bottoms)).toBeLessThan(slot.y);
});
