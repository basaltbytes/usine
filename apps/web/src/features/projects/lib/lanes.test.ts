import { GitHubLabelName } from "@usine/core/label";
import { assert, describe, it } from "vitest";
import {
  initialLaneSetup,
  type LaneSetupDraft,
  laneSetupWrite,
} from "~/features/projects/lib/lanes";

const label = GitHubLabelName.make;
const sources = (draft: LaneSetupDraft): ReadonlyArray<unknown> =>
  draft.lanes.map(({ lane, slots }) => [String(lane.name), slots.map(({ source }) => source)]);
const namesOf = (draft: LaneSetupDraft, catalogs: ReadonlyArray<ReadonlyArray<string>>) =>
  laneSetupWrite(draft, catalogs).lanes.map(({ name }) => String(name));
const lanesOf = (
  draft: LaneSetupDraft,
  catalogs: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<unknown> =>
  laneSetupWrite(draft, catalogs).lanes.map(({ name, sources }) => [
    String(name),
    sources.map((source) => String("label" in source ? source.label : source.state)),
  ]);
const labelsOf = (draft: LaneSetupDraft, catalogs: ReadonlyArray<ReadonlyArray<string>>) =>
  laneSetupWrite(draft, catalogs).labels.map(String);

describe("lane setup", () => {
  it("preselects the repository label whose name matches regardless of case, else the standard label", () => {
    const draft = initialLaneSetup(["Ready-For-Agent", "bug", "REVIEW-PASSED"], []);
    assert.deepStrictEqual(sources(draft), [
      ["Backlog", []],
      ["Ready", ["Ready-For-Agent"]],
      ["In progress", ["agent-in-progress"]],
      ["Review", ["ready-for-review", "agent-review-findings", "REVIEW-PASSED"]],
      ["Ready to merge", ["ready-to-merge"]],
      ["Needs you", ["ready-for-human"]],
      ["Done", []],
    ]);
  });

  it("writes the standard map with the default choices and declares the labels GitHub lacks", () => {
    const catalog = ["ready-for-agent", "bug", "documentation"];
    const draft = initialLaneSetup(catalog, []);
    assert.deepStrictEqual(lanesOf(draft, [catalog]), [
      ["Backlog", ["issue-open"]],
      ["Ready", ["ready-for-agent"]],
      ["In progress", ["agent-in-progress"]],
      ["Review", ["ready-for-review", "agent-review-findings", "review-passed"]],
      ["Ready to merge", ["ready-to-merge"]],
      ["Needs you", ["ready-for-human"]],
      ["Done", ["issue-closed", "pr-closed", "pr-merged"]],
    ]);
    assert.deepStrictEqual(labelsOf(draft, [catalog]), [
      "agent-in-progress",
      "ready-for-review",
      "agent-review-findings",
      "review-passed",
      "ready-to-merge",
      "ready-for-human",
    ]);
  });

  it("maps a lane to an existing label without declaring a duplicate, and drops a lane with no source", () => {
    const catalog = ["agent-ready", "bug"];
    const initial = initialLaneSetup(catalog, []);
    const draft: LaneSetupDraft = {
      ...initial,
      lanes: initial.lanes.map((lane) =>
        lane.lane.name === "Ready"
          ? { ...lane, slots: lane.slots.map((slot) => ({ ...slot, source: "agent-ready" })) }
          : lane.lane.name === "Needs you"
            ? { ...lane, slots: lane.slots.map((slot) => ({ ...slot, source: null })) }
            : lane,
      ),
    };
    assert.deepStrictEqual(namesOf(draft, [catalog]), [
      "Backlog",
      "Ready",
      "In progress",
      "Review",
      "Ready to merge",
      "Done",
    ]);
    assert.deepStrictEqual(lanesOf(draft, [catalog])[1], ["Ready", ["agent-ready"]]);
    const labels = labelsOf(draft, [catalog]);
    assert.notInclude(labels, "agent-ready");
    assert.notInclude(labels, "ready-for-agent");
    assert.notInclude(labels, "ready-for-human");
  });

  it("puts kept suggested lanes before Done and declares a label that one repository lacks", () => {
    const draft = initialLaneSetup(["ready-for-agent"], [label("triage"), label("security")]);
    const dropped: LaneSetupDraft = {
      ...draft,
      suggested: draft.suggested.map((lane) =>
        lane.label === "security" ? { ...lane, keep: false } : lane,
      ),
    };
    const catalogs = [["ready-for-agent", "triage"], ["ready-for-agent"]];
    assert.deepStrictEqual(namesOf(dropped, catalogs).slice(-3), ["Needs you", "triage", "Done"]);
    assert.include(labelsOf(dropped, catalogs), "triage");
    assert.notInclude(labelsOf(dropped, catalogs), "ready-for-agent");
  });

  it("uses a label in one lane only", () => {
    const initial = initialLaneSetup(["ready-for-agent"], [label("ready-for-agent")]);
    const draft: LaneSetupDraft = {
      ...initial,
      lanes: initial.lanes.map((lane) =>
        lane.lane.name === "In progress"
          ? { ...lane, slots: lane.slots.map((slot) => ({ ...slot, source: "Ready-For-Agent" })) }
          : lane,
      ),
    };
    assert.deepStrictEqual(namesOf(draft, [["ready-for-agent"]]), [
      "Backlog",
      "Ready",
      "Review",
      "Ready to merge",
      "Needs you",
      "Done",
    ]);
  });
});
