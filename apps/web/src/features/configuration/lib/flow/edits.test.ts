import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { Result } from "effect";
import { describe, expect, it } from "vitest";
import { applyEdit, canDeclareOutcomes, labelEdit, outcomeEdits, parseOutcome } from "./edits";
import { dogfoodFlowLoop, flowLoopOf, triageErrorsValue, unlabeledLoopValue } from "./fixture";
import { writeFlowLoop } from "./model";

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
  const moved = [
    labelEdit(
      { kind: "moment", moment: { kind: "outcome", outcome: outcome("passed") }, key: "remove" },
      label("ready-to-merge"),
      true,
    ),
    labelEdit({ kind: "trigger", key: "label" }, label("review-passed"), true),
  ].reduce(applyEdit, loop);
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

describe("outcomeEdits", () => {
  // A YAML block scalar (`when: |`) decodes with its trailing newline.
  const block = "No finding blocks the merge.\n";
  const reviewPr = () => {
    const loop = dogfoodFlowLoop("usine/review-pr");
    const labels = loop.labels;
    if (labels === null) throw new Error("Expected review-pr to declare labels");
    return {
      ...loop,
      labels: {
        ...labels,
        outcomes: labels.outcomes.map((entry) =>
          entry.name === "passed" ? { ...entry, when: block } : entry,
        ),
      },
    };
  };
  const passed = (loop: ReturnType<typeof reviewPr>) => {
    const found = loop.labels.outcomes.find(({ name }) => name === "passed");
    if (found === undefined) throw new Error("Expected outcome passed");
    return found;
  };

  it("records no edit for Done on an outcome whose block-scalar when is unchanged", () => {
    const loop = reviewPr();
    expect(outcomeEdits(loop, { name: "passed", when: block }, passed(loop))).toEqual(
      Result.succeed([]),
    );
  });

  it("records only a rename when the when is unchanged", () => {
    const loop = reviewPr();
    expect(outcomeEdits(loop, { name: "approved", when: block }, passed(loop))).toEqual(
      Result.succeed([{ _tag: "RenameOutcome", name: "passed", to: "approved" }]),
    );
  });

  it("describes the renamed outcome by its new name when the when changed too", () => {
    const loop = reviewPr();
    expect(outcomeEdits(loop, { name: "approved", when: " Approved. " }, passed(loop))).toEqual(
      Result.succeed([
        { _tag: "RenameOutcome", name: "passed", to: "approved" },
        { _tag: "DescribeOutcome", name: "approved", when: "Approved." },
      ]),
    );
  });

  it("records only a description when the name is unchanged", () => {
    const loop = reviewPr();
    expect(outcomeEdits(loop, { name: "passed", when: "Approved." }, passed(loop))).toEqual(
      Result.succeed([{ _tag: "DescribeOutcome", name: "passed", when: "Approved." }]),
    );
  });

  it("adds a new outcome, and refuses a draft that parseOutcome refuses", () => {
    const loop = reviewPr();
    expect(outcomeEdits(loop, { name: "approved", when: "Approved." }, null)).toEqual(
      Result.succeed([{ _tag: "AddOutcome", outcome: { name: "approved", when: "Approved." } }]),
    );
    expect(outcomeEdits(loop, { name: "findings", when: "Found." }, passed(loop))).toEqual(
      Result.fail("taken"),
    );
  });
});

it("renames a label in a loop's start and skip labels and in every change, once", () => {
  const review = applyEdit(dogfoodFlowLoop("usine/review-pr"), {
    _tag: "RenameLabel",
    from: label("Ready-For-Review"),
    to: label("review-me"),
  });
  expect(review.label).toEqual(["review-me"]);
  expect(review.labels?.onStart).toEqual({ add: [], remove: ["review-me"] });
  expect(review.labels?.outcomes.find(({ name }) => name === "head-moved")?.add).toEqual([
    "review-me",
  ]);
  const skips = applyEdit(dogfoodFlowLoop("usine/review-pr"), {
    _tag: "RenameLabel",
    from: label("review-passed"),
    to: label("ready-to-merge"),
  });
  // The new name is already in the list: it stays once, where it was.
  expect(skips.without).toEqual(["ready-to-merge"]);
  const start = applyEdit(dogfoodFlowLoop("usine/start-dev"), {
    _tag: "RenameLabel",
    from: label("ready-for-review"),
    to: label("review-me"),
  });
  expect(start.labels?.onGreen?.pullRequest).toEqual({ add: ["review-me"], remove: [] });
});

// Catches a rename that leaves the old name in an effect, and one that writes a `remove` list that
// the effect doesn't have: the server refuses even an empty one on an opened issue.
it("renames a label in the loop's github.labels effects and keeps the rest of each effect", () => {
  const webhook = {
    use: "webhook.post",
    on: ["failed"],
    with: { endpoint: "ops", body: { add: ["ready-for-agent"] } },
  };
  const value = {
    ...triageErrorsValue,
    effects: [
      webhook,
      {
        use: "github.labels",
        on: ["outcome.real"],
        with: { target: "opened_issue", add: ["Ready-For-Agent", "bug"] },
      },
      {
        use: "github.labels",
        on: ["outcome.noise"],
        with: { target: "opened_issue", add: ["ready-for-agent"] },
      },
    ],
  };
  const renamed = applyEdit(flowLoopOf(value), {
    _tag: "RenameLabel",
    from: label("ready-for-agent"),
    to: label("agent-ready"),
  });
  expect(writeFlowLoop(value, renamed)).toEqual({
    ...value,
    effects: [
      webhook,
      {
        use: "github.labels",
        on: ["outcome.real"],
        with: { target: "opened_issue", add: ["agent-ready", "bug"] },
      },
      {
        use: "github.labels",
        on: ["outcome.noise"],
        with: { target: "opened_issue", add: ["agent-ready"] },
      },
    ],
  });
});

// Catches an outcome added to `labels` of a loop that declares outcomes beside it: the server
// refuses both.
it("doesn't offer outcomes on a loop that declares them beside labels", () => {
  const outcomes = { done: { when: "Done." } };
  expect(
    canDeclareOutcomes(flowLoopOf(unlabeledLoopValue("usine/all", "github.issue", { outcomes }))),
  ).toBe(false);
});
