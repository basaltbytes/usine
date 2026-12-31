import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { Result, type Schema } from "effect";
import { expect, it } from "vitest";
import { applyEdit, labelEdit } from "./edits";
import {
  dogfoodFlowLoop,
  dogfoodLoopNames,
  dogfoodLoopValue,
  flowLoopOf,
  ticketLoopValue,
  triageErrorsValue,
  unlabeledLoopValue,
} from "./fixture";
import {
  drawsLabels,
  lines,
  moments,
  problemPlace,
  readFlowLoop,
  rows,
  writeFlowLoop,
} from "./model";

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
    ["usine/act-on-findings", "outcome:nothing-to-fix", "ready-for-review"],
    ["usine/act-on-findings", "green", "ready-for-review"],
    ["usine/act-on-findings", "question", "agent-review-findings"],
  ]);
});

it("reads a loop's kind from its stream, and none on a stream without an item to label", () => {
  expect(dogfoodFlowLoop("usine/start-dev")).toMatchObject({
    stream: "github.issue",
    kind: "issue",
  });
  expect(dogfoodFlowLoop("usine/review-pr")).toMatchObject({ stream: "github.pr", kind: "pr" });
  expect(flowLoopOf(unlabeledLoopValue("usine/audit", "schedule")).kind).toBeNull();
  // Its events carry labels, but it has no issue or pull request.
  expect(flowLoopOf(ticketLoopValue).kind).toBeNull();
  // A stream that the server doesn't list, such as one of a removed plugin.
  expect(Result.getOrThrow(readFlowLoop(dogfoodLoopValue("usine/start-dev"), [])).kind).toBeNull();
});

/** Returns the ends of the lines of a loop on `on` with `effects`, without the loop's name. */
const effectLines = (
  on: string,
  effects: ReadonlyArray<{ readonly on: ReadonlyArray<string>; readonly with: Schema.JsonObject }>,
  fields: Schema.JsonObject = {},
) =>
  lines([
    flowLoopOf(
      unlabeledLoopValue("usine/labeler", on, {
        ...fields,
        effects: effects.map((effect) => ({ use: "github.labels", ...effect })),
      }),
    ),
  ]).map(({ moment, label }) => [moment, label]);

// Catches a loop that changes labels only through effects and has no line out of it.
it("draws the line of an issue loop whose only label change is an effect at start", () => {
  expect(effectLines("github.issue", [{ on: ["start"], with: { add: ["in-progress"] } }])).toEqual([
    ["start", "in-progress"],
  ]);
});

// Catches an effect's label that has no line, a line out of the wrong row, and a line for a moment
// that has no row.
it("draws a line for each label that an effect adds at a moment with a row, and for no other", () => {
  const outcomes = { real: { when: "Real." }, noise: { when: "Noise." } };
  expect(
    effectLines(
      "github.issue",
      [
        { on: ["start", "question"], with: { add: ["triage"], remove: ["new"] } },
        { on: ["blocked"], with: { add: ["stuck"] } },
        { on: ["outcome.real"], with: { add: ["triaged"] } },
        { on: ["outcome.real"], with: { target: "opened_issue", add: ["ready"] } },
        { on: ["succeeded", "failed", "canceled", "handed_off"], with: { add: ["closed"] } },
        { on: ["outcome"], with: { add: ["any-outcome"] } },
      ],
      { outcomes },
    ),
  ).toEqual([
    ["start", "triage"],
    ["outcome:real", "triaged"],
    ["opened-issue:real", "ready"],
    ["question", "triage"],
    ["blocked", "stuck"],
  ]);
  // Outcomes and a CI policy exclude each other on an issue loop.
  expect(
    effectLines(
      "github.issue",
      [
        { on: ["ci_green"], with: { add: ["done"] } },
        { on: ["ci_green"], with: { target: "pull_request", add: ["review"] } },
      ],
      {
        ci: { _tag: "Some", value: { fixLoop: "usine/act-on-findings", timeoutSeconds: 1800 } },
        labels: { _tag: "Some", value: { onGreen: { add: [], remove: [] } } },
      },
    ),
  ).toEqual([
    ["green", "done"],
    ["green-pr", "review"],
  ]);
});

// Catches two lines, with one id, for a label that both `labels` and an effect add at one moment.
it("draws one line for a label that a loop's labels and its effect both add", () => {
  expect(
    effectLines("github.issue", [{ on: ["start"], with: { add: ["Triage", "ours"] } }], {
      labels: { _tag: "Some", value: { onStart: { add: ["triage"], remove: [] } } },
    }),
  ).toEqual([
    ["start", "triage"],
    ["start", "ours"],
  ]);
});

// Catches a loop on the canvas without a label, and a loop that sets one missing from the canvas.
it.each([
  ["a schedule loop without labels", unlabeledLoopValue("usine/audit", "schedule"), false],
  ["an issue loop without labels", unlabeledLoopValue("usine/all", "github.issue"), false],
  [
    "an issue loop with a trigger label and no label change",
    unlabeledLoopValue("usine/all", "github.issue", {
      trigger: { on: "github.issue", label: ["triage"] },
    }),
    true,
  ],
  [
    "an issue loop that only labels at start",
    unlabeledLoopValue("usine/all", "github.issue", {
      labels: { _tag: "Some", value: { onStart: { add: ["triage"], remove: [] } } },
    }),
    true,
  ],
  ["a plugin loop that labels the issue it opened", triageErrorsValue, true],
  [
    "a loop with an effect at a moment without a row",
    unlabeledLoopValue("usine/all", "github.issue", {
      effects: [{ use: "github.labels", on: ["failed"], with: { add: ["broken"] } }],
    }),
    true,
  ],
  [
    "a loop with an effect that only removes a label, at a moment without a row",
    unlabeledLoopValue("usine/all", "github.issue", {
      effects: [{ use: "github.labels", on: ["failed"], with: { remove: ["broken"] } }],
    }),
    true,
  ],
  [
    "a loop with an effect of another kind",
    unlabeledLoopValue("usine/all", "sentry.issue", {
      effects: [
        { use: "webhook.post", on: ["failed"], with: { endpoint: "ops", body: { add: ["x"] } } },
      ],
    }),
    false,
  ],
])("decides whether the canvas draws %s", (_, value, drawn) => {
  expect(drawsLabels(flowLoopOf(value))).toBe(drawn);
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
  const loop = flowLoopOf(value);
  const label = GitHubLabelName.make("agent-in-progress");
  const slot = { kind: "moment", moment: { kind: "start" }, key: "add" } as const;
  const added = applyEdit(loop, labelEdit(slot, label, true));
  expect(writeFlowLoop(value, added).labels).toEqual({
    _tag: "Some",
    value: { onStart: { add: ["agent-in-progress"], remove: [] } },
  });
  expect(writeFlowLoop(value, applyEdit(added, labelEdit(slot, label, false)))).toEqual(value);
});

it("keeps a declared labels block, empty, after the loop's last label change is removed", () => {
  const value = dogfoodLoopValue("usine/rebase-pr");
  const loop = dogfoodFlowLoop("usine/rebase-pr");
  const removed = ["ready-for-review", "ready-to-merge"].reduce(
    (current, name) =>
      applyEdit(
        current,
        labelEdit(
          { kind: "moment", moment: { kind: "blocked" }, key: "remove" },
          GitHubLabelName.make(name),
          false,
        ),
      ),
    loop,
  );
  const outcomes = ["rebased", "head-moved"].reduce(
    (current, name) => applyEdit(current, { _tag: "RemoveOutcome", name: OutcomeName.make(name) }),
    removed,
  );
  expect(writeFlowLoop(value, outcomes).labels).toEqual({ _tag: "Some", value: {} });
});

it("lists a loop's moments: at start, its outcomes, CI passes, question, blocked", () => {
  expect(moments(dogfoodFlowLoop("usine/act-on-findings")).map(({ id }) => id)).toEqual([
    "start",
    "outcome:nothing-to-fix",
    "green",
    "question",
    "blocked",
  ]);
  expect(moments(dogfoodFlowLoop("usine/start-dev")).map(({ id }) => id)).toEqual([
    "start",
    "green",
    "green-pr",
    "question",
    "blocked",
  ]);
});

it("places a validation problem on the drawer field or the row that it concerns", () => {
  expect(problemPlace(["trigger", "if"])).toBe("condition");
  expect(problemPlace(["trigger", "label", 0])).toBe("trigger");
  expect(problemPlace(["body"])).toBe("prompt");
  expect(problemPlace(["agent"])).toBe("agent");
  expect(problemPlace(["approval"])).toBe("approval");
  expect(problemPlace(["priority", "value"])).toBe("priority");
  expect(problemPlace(["ci", "value", "fixLoop"])).toBe("ci");
  expect(problemPlace(["maxCycles"])).toBe("cycles");
  expect(problemPlace(["permissions"])).toBe("permissions");
  expect(problemPlace(["step"])).toBe("step");
  expect(problemPlace(["labels", "value", "outcomes", "passed", "add"])).toBe("outcome:passed");
  expect(problemPlace(["labels", "value", "onGreen", "pullRequest"])).toBe("green-pr");
  expect(problemPlace(["selector"])).toBe("loop");
});
