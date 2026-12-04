import { assert, it } from "@effect/vitest";
import { Option } from "effect";
import { CiLabelMutation, greenLabelMutations } from "../src/ci.ts";
import { ItemNumber } from "../src/item.ts";
import { GitHubLabelName } from "../src/label.ts";
import { LoopGreenLabels, LoopLabelChange } from "../src/loop.ts";

const labels = (...names: ReadonlyArray<string>) => names.map((name) => GitHubLabelName.make(name));
const issue = ItemNumber.make(12);
const pullRequest = ItemNumber.make(71);

it("returns the item's change, then the pull request's change", () => {
  const green = LoopGreenLabels.make({
    remove: labels("agent-in-progress"),
    pullRequest: Option.some(LoopLabelChange.make({ add: labels("ready-for-review") })),
  });
  assert.deepStrictEqual(greenLabelMutations(green, Option.some(issue), pullRequest), [
    CiLabelMutation.make({ item: issue, add: [], remove: labels("agent-in-progress") }),
    CiLabelMutation.make({ item: pullRequest, add: labels("ready-for-review"), remove: [] }),
  ]);
});

it("leaves out changes without a label and the item's change of a run without an item", () => {
  const green = LoopGreenLabels.make({
    add: labels("done"),
    pullRequest: Option.some(LoopLabelChange.make({})),
  });
  assert.deepStrictEqual(greenLabelMutations(green, Option.none(), pullRequest), []);
  assert.deepStrictEqual(
    greenLabelMutations(LoopGreenLabels.make({}), Option.some(issue), pullRequest),
    [],
  );
});

it("applies a pull request loop's change once when its item is the pull request", () => {
  const green = LoopGreenLabels.make({ add: labels("ready-for-review") });
  assert.deepStrictEqual(greenLabelMutations(green, Option.some(pullRequest), pullRequest), [
    CiLabelMutation.make({ item: pullRequest, add: labels("ready-for-review"), remove: [] }),
  ]);
});
