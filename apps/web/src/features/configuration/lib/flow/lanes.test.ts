import { GitHubLabelName } from "@usine/core/label";
import { Option } from "effect";
import { expect, it } from "vitest";
import {
  labelLaneNames,
  laneOf,
  lanesJson,
  readLanes,
  renameLaneLabel,
  withLaneLabel,
  withoutLaneLabel,
  type FlowLane,
} from "./lanes";

const label = GitHubLabelName.make;

const lanes: ReadonlyArray<FlowLane> = [
  { name: "Ready", sources: [{ label: label("ready-for-agent") }] },
  {
    name: "Review",
    sources: [{ label: label("ready-for-review") }, { label: label("agent-review-findings") }],
  },
  { name: "Merge", sources: [{ label: label("ready-to-merge") }] },
  { name: "Done", sources: [{ state: "pr-merged" }] },
];

/** The labels of `lanes` in board order, as the label row has them. */
const rowOf = (of: ReadonlyArray<FlowLane>) =>
  of.flatMap(({ sources }) =>
    sources.flatMap((source) => ("label" in source ? [source.label] : [])),
  );

const names = (of: ReadonlyArray<FlowLane>) =>
  of.map(({ name, sources }) => `${name}: ${rowOf([{ name, sources }]).join(", ")}`);

it("reads a project's lanes from its form JSON, and writes them back", () => {
  const value = { id: "usine", lanes: lanesJson(lanes) };
  expect(Option.map(readLanes(value), lanesJson)).toEqual(Option.some(lanesJson(lanes)));
  expect(readLanes({ id: "usine" })).toEqual(Option.some([]));
  expect(readLanes({ lanes: [{ name: "Ready" }] })).toEqual(Option.none());
  expect(labelLaneNames(lanes)).toEqual(["Ready", "Review", "Merge"]);
});

it("finds a label's lane without case, and renames the label in it", () => {
  expect(laneOf(lanes, "Ready-For-Review")).toBe("Review");
  expect(laneOf(lanes, "needs-design")).toBeNull();
  const renamed = renameLaneLabel(lanes, "ready-for-review", label("review-me"));
  expect(laneOf(renamed, "review-me")).toBe("Review");
  expect(laneOf(renamed, "ready-for-review")).toBeNull();
  expect(renameLaneLabel(lanes, "needs-design", label("design"))).toBe(lanes);
});

it("takes a label out of its lane, and removes a lane left with no source", () => {
  expect(names(withoutLaneLabel(lanes, "agent-review-findings"))).toEqual([
    "Ready: ready-for-agent",
    "Review: ready-for-review",
    "Merge: ready-to-merge",
    "Done: ",
  ]);
  expect(withoutLaneLabel(lanes, "ready-for-agent").map(({ name }) => name)).toEqual([
    "Review",
    "Merge",
    "Done",
  ]);
});

it("puts a label at the end of a lane that exists", () => {
  expect(names(withLaneLabel(lanes, label("ready-to-merge"), "Review"))).toEqual([
    "Ready: ready-for-agent",
    "Review: ready-for-review, agent-review-findings, ready-to-merge",
    "Done: ",
  ]);
});

it("puts a new lane where the label's lane was, after it, or after the last label lane", () => {
  // The label's lane is left empty: the new lane takes its place.
  expect(withLaneLabel(lanes, label("ready-to-merge"), "Ship").map(({ name }) => name)).toEqual([
    "Ready",
    "Review",
    "Ship",
    "Done",
  ]);
  // The label's lane keeps another label: the new lane comes after it.
  expect(
    withLaneLabel(lanes, label("agent-review-findings"), "Findings").map(({ name }) => name),
  ).toEqual(["Ready", "Review", "Findings", "Merge", "Done"]);
  // A label without a lane: the new lane comes after the last lane with a label.
  expect(withLaneLabel(lanes, label("needs-design"), "Design").map(({ name }) => name)).toEqual([
    "Ready",
    "Review",
    "Merge",
    "Design",
    "Done",
  ]);
  expect(withLaneLabel(lanes, label("ready-for-agent"), "Ready")).toBe(lanes);
  expect(
    laneOf(withLaneLabel(lanes, label("ready-for-agent"), null), "ready-for-agent"),
  ).toBeNull();
});
