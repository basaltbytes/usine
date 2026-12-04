import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { Result } from "effect";
import { expect, it } from "vitest";
import { applyEdit, applyEdits, canDeclareOutcomes, labelEdit, parseOutcome } from "./edits";
import { dogfoodFlowLoop } from "./fixture";

const label = GitHubLabelName.make;
const outcome = OutcomeName.make;

it.each([
  ["a name that isn't kebab-case", { name: "Approved Elsewhere", when: "Approved." }, null, "name"],
  ["a blank name", { name: " ", when: "Approved." }, null, "name"],
  ["the name of another outcome", { name: "findings", when: "Found." }, null, "taken"],
  ["a rename to another outcome", { name: "findings", when: "Found." }, "passed", "taken"],
  ["a blank when", { name: "approved", when: " \n" }, null, "when"],
] as const)("refuses an outcome with %s", (_, draft, current, problem) => {
  const loop = dogfoodFlowLoop("usine/review-pr");
  expect(parseOutcome(loop, draft, current === null ? null : outcome(current))).toEqual(
    Result.fail(problem),
  );
});

it("parses an outcome, trimmed, and keeps the name of the outcome being edited", () => {
  const loop = dogfoodFlowLoop("usine/review-pr");
  expect(parseOutcome(loop, { name: " approved ", when: " Approved. " }, null)).toEqual(
    Result.succeed({ name: "approved", when: "Approved." }),
  );
  expect(parseOutcome(loop, { name: "passed", when: "Passed." }, outcome("passed"))).toEqual(
    Result.succeed({ name: "passed", when: "Passed." }),
  );
});

it("adds, renames, and removes an outcome, and never replaces another with the same name", () => {
  const loop = dogfoodFlowLoop("usine/review-pr");
  const names = (edited: typeof loop) => edited.labels?.outcomes.map(({ name }) => name);
  const added = applyEdit(loop, {
    _tag: "AddOutcome",
    outcome: { name: outcome("approved"), when: "Approved." },
  });
  expect(names(added)).toEqual(["passed", "findings", "head-moved", "approved"]);
  expect(
    applyEdit(loop, {
      _tag: "AddOutcome",
      outcome: { name: outcome("findings"), when: "Replaced." },
    }),
  ).toEqual(loop);
  const renamed = applyEdit(loop, {
    _tag: "RenameOutcome",
    name: outcome("passed"),
    to: outcome("approved"),
  });
  expect(renamed.labels?.outcomes[0]).toMatchObject({
    name: "approved",
    when: "No finding blocks the merge.",
    add: ["ready-to-merge"],
  });
  expect(
    applyEdit(loop, { _tag: "RenameOutcome", name: outcome("passed"), to: outcome("findings") }),
  ).toEqual(loop);
  expect(
    applyEdit(loop, { _tag: "DescribeOutcome", name: outcome("passed"), when: "Approved." }).labels
      ?.outcomes[0],
  ).toMatchObject({ name: "passed", when: "Approved.", add: ["ready-to-merge"] });
  expect(names(applyEdit(loop, { _tag: "RemoveOutcome", name: outcome("findings") }))).toEqual([
    "passed",
    "head-moved",
  ]);
});

it("keeps a label out of the other list of its moment or trigger", () => {
  const loop = dogfoodFlowLoop("usine/review-pr");
  const moved = applyEdits(loop, [
    labelEdit(
      { kind: "moment", moment: { kind: "outcome", outcome: outcome("passed") }, key: "remove" },
      label("ready-to-merge"),
      true,
    ),
    labelEdit({ kind: "trigger", key: "label" }, label("review-passed"), true),
  ]);
  expect(moved.labels?.outcomes[0]).toMatchObject({
    add: [],
    remove: ["agent-review-findings", "ready-to-merge"],
  });
  expect(moved.label).toEqual(["ready-for-review", "review-passed"]);
  expect(moved.without).toEqual(["ready-to-merge"]);
});

it("doesn't offer outcomes on an issue loop with a CI policy", () => {
  expect(canDeclareOutcomes(dogfoodFlowLoop("usine/start-dev"))).toBe(false);
  expect(canDeclareOutcomes(dogfoodFlowLoop("usine/act-on-findings"))).toBe(true);
  expect(canDeclareOutcomes(dogfoodFlowLoop("usine/review-pr"))).toBe(true);
});
