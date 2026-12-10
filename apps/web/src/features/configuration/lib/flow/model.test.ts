import { GitHubLabelName } from "@usine/core/label";
import { OutcomeName } from "@usine/core/loop";
import { Result } from "effect";
import { expect, it } from "vitest";
import { applyEdit, labelEdit } from "./edits";
import { dogfoodFlowLoop, dogfoodLoopNames, dogfoodLoopValue, flowStreams } from "./fixture";
import { lines, moments, problemPlace, readFlowLoop, rows, writeFlowLoop } from "./model";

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

it("reads an item loop's kind from its stream, and no loop on a stream without items", () => {
  expect(dogfoodFlowLoop("usine/start-dev")).toMatchObject({
    stream: "github.issue",
    kind: "issue",
  });
  expect(dogfoodFlowLoop("usine/review-pr")).toMatchObject({ stream: "github.pr", kind: "pr" });
  const value = dogfoodLoopValue("usine/start-dev");
  const scheduled = { ...value, trigger: { on: "schedule", if: "true", cron: "0 9 * * *" } };
  expect(Result.getOrThrow(readFlowLoop(scheduled, flowStreams))).toBeNull();
  // Until the streams load, no loop reads as an item loop.
  expect(Result.getOrThrow(readFlowLoop(value, []))).toBeNull();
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
  const loop = Result.getOrThrow(readFlowLoop(value, flowStreams));
  if (loop === null) throw new Error("Expected an item loop");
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
