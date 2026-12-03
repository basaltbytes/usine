import { GitHubLabelName } from "@usine/core/label";
import { assert, describe, it } from "vitest";
import {
  initialLaneSetup,
  type LaneSetupDraft,
  laneSetupWrite,
  laneSourceLabels,
} from "~/features/projects/lib/lanes";

const label = (name: string) => GitHubLabelName.make(name);
const catalogOf = (names: ReadonlyArray<string>) => names.map(label);
const sources = (draft: LaneSetupDraft): ReadonlyArray<unknown> =>
  draft.lanes.map(({ lane, slots }) => [String(lane.name), slots.map(({ source }) => source)]);
const namesOf = (draft: LaneSetupDraft, catalogs: ReadonlyArray<ReadonlyArray<string>>) =>
  laneSetupWrite(draft, catalogs.map(catalogOf)).lanes.map(({ name }) => String(name));
const lanesOf = (
  draft: LaneSetupDraft,
  catalogs: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<unknown> =>
  laneSetupWrite(draft, catalogs.map(catalogOf)).lanes.map(({ name, sources }) => [
    String(name),
    sources.map((source) => String("label" in source ? source.label : source.state)),
  ]);
const labelsOf = (draft: LaneSetupDraft, catalogs: ReadonlyArray<ReadonlyArray<string>>) =>
  laneSetupWrite(draft, catalogs.map(catalogOf)).labels.map(String);

describe("lane setup", () => {
  it("preselects the repository label whose name matches regardless of case, else the standard label", () => {
    const draft = initialLaneSetup(catalogOf(["Ready-For-Agent", "bug", "REVIEW-PASSED"]), []);
    assert.deepStrictEqual(sources(draft), [
      ["Backlog", []],
      ["Ready", ["Ready-For-Agent"]],
      ["In progress", ["agent-in-progress"]],
      ["Review", ["ready-for-review", "agent-review-findings", "REVIEW-PASSED"]],
      ["Ready to merge", ["ready-to-merge"]],
      ["Done", []],
    ]);
  });

  it("writes the standard map with the default choices and declares the labels GitHub lacks", () => {
    const catalog = ["ready-for-agent", "bug", "documentation"];
    const draft = initialLaneSetup(catalogOf(catalog), []);
    assert.deepStrictEqual(lanesOf(draft, [catalog]), [
      ["Backlog", ["issue-open"]],
      ["Ready", ["ready-for-agent"]],
      ["In progress", ["agent-in-progress"]],
      ["Review", ["ready-for-review", "agent-review-findings", "review-passed"]],
      ["Ready to merge", ["ready-to-merge"]],
      ["Done", ["issue-closed", "pr-closed", "pr-merged"]],
    ]);
    assert.deepStrictEqual(labelsOf(draft, [catalog]), [
      "agent-in-progress",
      "ready-for-review",
      "agent-review-findings",
      "review-passed",
      "ready-to-merge",
    ]);
  });

  it("maps a lane to an existing label without declaring a duplicate, and drops a lane with no source", () => {
    const catalog = ["agent-ready", "bug"];
    const initial = initialLaneSetup(catalogOf(catalog), []);
    const draft: LaneSetupDraft = {
      ...initial,
      lanes: initial.lanes.map((lane) =>
        lane.lane.name === "Ready"
          ? {
              ...lane,
              slots: lane.slots.map((slot) => ({ ...slot, source: label("agent-ready") })),
            }
          : lane.lane.name === "Ready to merge"
            ? { ...lane, slots: lane.slots.map((slot) => ({ ...slot, source: null })) }
            : lane,
      ),
    };
    assert.deepStrictEqual(namesOf(draft, [catalog]), [
      "Backlog",
      "Ready",
      "In progress",
      "Review",
      "Done",
    ]);
    assert.deepStrictEqual(lanesOf(draft, [catalog])[1], ["Ready", ["agent-ready"]]);
    const labels = labelsOf(draft, [catalog]);
    assert.notInclude(labels, "agent-ready");
    assert.notInclude(labels, "ready-for-agent");
    assert.notInclude(labels, "ready-to-merge");
  });

  it("puts kept suggested lanes before Done and declares a label that one repository lacks", () => {
    const draft = initialLaneSetup(catalogOf(["ready-for-agent"]), [
      label("triage"),
      label("security"),
    ]);
    const dropped: LaneSetupDraft = {
      ...draft,
      suggested: draft.suggested.map((lane) =>
        lane.label === "security" ? { ...lane, keep: false } : lane,
      ),
    };
    const catalogs = [["ready-for-agent", "triage"], ["ready-for-agent"]];
    assert.deepStrictEqual(namesOf(dropped, catalogs).slice(-3), [
      "Ready to merge",
      "triage",
      "Done",
    ]);
    assert.include(labelsOf(dropped, catalogs), "triage");
    assert.notInclude(labelsOf(dropped, catalogs), "ready-for-agent");
  });

  it("uses a label in one lane only", () => {
    const initial = initialLaneSetup(catalogOf(["ready-for-agent"]), [label("ready-for-agent")]);
    const draft: LaneSetupDraft = {
      ...initial,
      lanes: initial.lanes.map((lane) =>
        lane.lane.name === "In progress"
          ? {
              ...lane,
              slots: lane.slots.map((slot) => ({ ...slot, source: label("Ready-For-Agent") })),
            }
          : lane,
      ),
    };
    assert.deepStrictEqual(namesOf(draft, [["ready-for-agent"]]), [
      "Backlog",
      "Ready",
      "Review",
      "Ready to merge",
      "Done",
    ]);
  });

  it("renames a kept suggested lane whose label is the name of a standard lane", () => {
    const catalog = ["In progress", "review (label)"];
    const draft = initialLaneSetup(
      catalogOf(catalog),
      catalogOf(["In progress", "review (label)", "review"]),
    );
    assert.deepStrictEqual(lanesOf(draft, [catalog]).slice(-4), [
      ["In progress (label)", ["In progress"]],
      ["review (label)", ["review (label)"]],
      ["review (label 2)", ["review"]],
      ["Done", ["issue-closed", "pr-closed", "pr-merged"]],
    ]);
    const renamed = laneSetupWrite(draft, [catalogOf(catalog)]).renamed;
    assert.deepStrictEqual(
      renamed.map(({ label, name }) => ({ label: String(label), name: String(name) })),
      [
        { label: "In progress", name: "In progress (label)" },
        { label: "review", name: "review (label 2)" },
      ],
    );
    assert.include(labelsOf(draft, [catalog]), "review");
    assert.notInclude(labelsOf(draft, [catalog]), "In progress");
  });

  it("keeps only the repository labels that can be lane sources", () => {
    const long = "🚀".repeat(26);
    assert.deepStrictEqual(laneSourceLabels([{ name: "bug" }, { name: long }]).map(String), [
      "bug",
    ]);
  });
});
