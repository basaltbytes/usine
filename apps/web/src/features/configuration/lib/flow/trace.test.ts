import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { expect, it } from "vitest";
import { dogfoodFlowLoop, dogfoodLoopNames } from "./fixture";
import { lineId, lines, startId, starts } from "./model";
import { labelNodeId, linked, loopNodeId } from "./trace";

const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
const all = lines(loops);
const connectors = starts(loops);

it("links a label to the loops that start on it or add it, and to those loops' lines", () => {
  const lit = linked(
    { kind: "label", name: GitHubLabelName.make("agent-review-findings") },
    loops,
    all,
    connectors,
  );
  expect([...lit].filter((id) => id.startsWith("loop:")).sort()).toEqual([
    loopNodeId("usine/act-on-findings"),
    loopNodeId("usine/review-pr"),
  ]);
  expect(
    lit.has(lineId(LoopName.make("usine/review-pr"), "outcome:findings", "agent-review-findings")),
  ).toBe(true);
  expect(lit.has(lineId(LoopName.make("usine/act-on-findings"), "green", "ready-for-review"))).toBe(
    true,
  );
  expect(lit.has(startId(LoopName.make("usine/act-on-findings"), "agent-review-findings"))).toBe(
    true,
  );
  expect(lit.has(startId(LoopName.make("usine/review-pr"), "ready-for-review"))).toBe(false);
  expect(lit.has(loopNodeId("usine/start-dev"))).toBe(false);
  expect(lit.has(labelNodeId("agent-in-progress"))).toBe(false);
});

it("links a loop to its start labels, its lines, and the labels they add", () => {
  expect(
    [
      ...linked({ kind: "loop", name: LoopName.make("usine/start-dev") }, loops, all, connectors),
    ].sort(),
  ).toEqual(
    [
      labelNodeId("agent-in-progress"),
      labelNodeId("ready-for-agent"),
      labelNodeId("ready-for-review"),
      lineId(LoopName.make("usine/start-dev"), "green-pr", "ready-for-review"),
      lineId(LoopName.make("usine/start-dev"), "start", "agent-in-progress"),
      startId(LoopName.make("usine/start-dev"), "ready-for-agent"),
      loopNodeId("usine/start-dev"),
    ].sort(),
  );
});

it("links a line to its loop and its label only", () => {
  const id = lineId(LoopName.make("usine/review-pr"), "outcome:passed", "ready-to-merge");
  expect([...linked({ kind: "line", id }, loops, all, connectors)]).toEqual([
    id,
    loopNodeId("usine/review-pr"),
    labelNodeId("ready-to-merge"),
  ]);
});

it("links a connector to its loop and its label only", () => {
  const id = startId(LoopName.make("usine/rebase-pr"), "ready-to-merge");
  expect([...linked({ kind: "line", id }, loops, all, connectors)]).toEqual([
    id,
    loopNodeId("usine/rebase-pr"),
    labelNodeId("ready-to-merge"),
  ]);
});
