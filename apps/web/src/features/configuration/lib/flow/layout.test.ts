import { expect, it } from "vitest";
import { applyEdit } from "./edits";
import { dogfoodFlowLoop, dogfoodLabels, dogfoodLoopNames, dogfoodProject } from "./fixture";
import { labelRow, layoutLoops } from "./graph";
import { layoutFlow, type FlowLayout, type LayoutLoop, type Point, type Rect } from "./layout";
import type { FlowLoop } from "./model";

type Segment = { readonly line: string; readonly from: Point; readonly to: Point };

const segments = (layout: FlowLayout): ReadonlyArray<Segment> =>
  layout.lines.flatMap(({ id, points }) =>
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
  const row = labelRow(dogfoodProject(), dogfoodLabels(), loops);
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
    home: next() < 0.15 ? null : pick(labels.length),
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

it("routes no line through a label or a loop", () => {
  for (const layout of layouts()) {
    const nodes = [...layout.labels, ...layout.loops];
    const crossings = segments(layout).flatMap((segment) =>
      nodes.filter((node) => crosses(segment, node)).map((node) => [segment.line, node.id]),
    );
    expect(crossings).toEqual([]);
  }
});

it("gives two lines no shared track", () => {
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
  new Map([...layout.labels, ...layout.loops].map(({ id, x, y }) => [id, [x, y]]));

it("keeps every other node in place when a loop loses an outcome", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  const before = positions(dogfood(loops));
  for (const loop of loops)
    for (const { name } of loop.labels?.outcomes ?? []) {
      const after = loops.map((other) =>
        other === loop ? applyEdit(loop, { _tag: "RemoveOutcome", name }) : other,
      );
      expect(positions(dogfood(after)), `${loop.name} without ${name}`).toEqual(before);
    }
});

it("keeps every other node in place when a crowded loop loses a row", () => {
  for (const seed of seeds) {
    const { labels, loops } = crowded(seed);
    const before = positions(layoutFlow(labels, loops));
    for (const loop of loops) {
      const fewer = loops.map((other) =>
        other === loop ? { ...loop, rows: loop.rows.slice(1) } : other,
      );
      expect(positions(layoutFlow(labels, fewer)), `seed ${seed}, ${loop.id}`).toEqual(before);
    }
  }
});
