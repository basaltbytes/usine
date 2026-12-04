import { GitHubLabelName } from "@usine/core/label";
import { Result } from "effect";
import { expect, it } from "vitest";
import { setChange } from "./edits";
import { dogfoodFlowLoop, dogfoodLoopNames, dogfoodLoopValue } from "./fixture";
import { lines, readFlowLoop, rows, writeFlowLoop } from "./model";

it("draws one line for each label that the dogfood loops add, and no other line", () => {
  expect(
    lines(dogfoodLoopNames.map(dogfoodFlowLoop)).map(({ loop, moment, label }) => [
      loop,
      moment,
      label,
    ]),
  ).toEqual([
    ["usine/start-dev", "start", "agent-in-progress"],
    ["usine/start-dev", "green-pr", "ready-for-review"],
    ["usine/review-pr", "outcome:passed", "ready-to-merge"],
    ["usine/review-pr", "outcome:findings", "agent-review-findings"],
    ["usine/review-pr", "outcome:head-moved", "ready-for-review"],
    ["usine/act-on-findings", "green", "ready-for-review"],
    ["usine/act-on-findings", "outcome:nothing-to-fix", "ready-for-review"],
    ["usine/act-on-findings", "question", "agent-review-findings"],
  ]);
});

it("hides the rows that change no label", () => {
  expect(rows(dogfoodFlowLoop("usine/rebase-pr")).map(({ id }) => id)).toEqual(["blocked"]);
  expect(rows(dogfoodFlowLoop("usine/start-dev")).map(({ id }) => id)).toEqual([
    "start",
    "green",
    "green-pr",
  ]);
});

it.each(dogfoodLoopNames)("writes %s back to the stored value it read", (name) => {
  const value = dogfoodLoopValue(name);
  expect(writeFlowLoop(value, dogfoodFlowLoop(name))).toEqual(value);
});

it("writes a loop that declared no labels without labels after an edit is undone", () => {
  const value = { ...dogfoodLoopValue("usine/review-pr"), labels: { _tag: "None" } };
  const loop = Result.getOrThrow(readFlowLoop(value));
  if (loop === null) throw new Error("Expected an item loop");
  const added = setChange(loop, "start", {
    add: [GitHubLabelName.make("agent-in-progress")],
    remove: [],
  });
  expect(writeFlowLoop(value, added).labels).toEqual({
    _tag: "Some",
    value: { onStart: { add: ["agent-in-progress"], remove: [] } },
  });
  expect(writeFlowLoop(value, setChange(added, "start", { add: [], remove: [] }))).toEqual(value);
});
