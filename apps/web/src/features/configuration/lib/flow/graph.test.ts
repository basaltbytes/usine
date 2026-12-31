import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { ConfigurationView } from "@usine/api/configuration";
import { Option, Schema } from "effect";
import { expect, it } from "vitest";
import { configurationJson } from "~/lib/configuration/fixture";
import {
  dogfoodFlowLoop,
  dogfoodLoopNames,
  dogfoodProjectViewJson,
  flowLoopOf,
  triageErrorsValue,
  unlabeledLoopValue,
} from "./fixture";
import {
  accentPalette,
  labelFields,
  labelItems,
  labelNote,
  labelRow,
  labelUsage,
  layoutLoops,
  otherStartLabels,
  projectQuarantined,
  usageLoops,
} from "./graph";
import { layoutFlow } from "./layout";

const quarantined = (file: string) => ({
  name: file.slice(file.lastIndexOf("/") + 1, -".md".length),
  file,
  error: { _tag: "ConfigFileError", file, stage: "schema", message: "Invalid." },
});

const configuration = Schema.decodeUnknownSync(ConfigurationView)({
  ...configurationJson,
  projects: [dogfoodProjectViewJson],
  loops: [],
  quarantinedLoops: [
    quarantined("projects/usine/loops/triage.md"),
    quarantined("loops/usine/start-dev.md"),
    quarantined("loops/usine-two/act-on-findings.md"),
    quarantined("projects/other/loops/triage.md"),
  ],
});

const project = () => {
  const found = configuration.projects[0];
  if (found === undefined) throw new Error("Expected a project");
  return found;
};

it("finds a project's quarantined loops in its folder and in the store's loops folder", () => {
  expect(projectQuarantined(configuration, project()).map(({ file }) => file)).toEqual([
    "projects/usine/loops/triage.md",
    "loops/usine/start-dev.md",
  ]);
});

it("puts a loop under the first label of the row that it starts on, and lists its others", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  const row = labelRow(project(), project().labels.map(labelFields), loops);
  const rebase = dogfoodFlowLoop("usine/rebase-pr");
  // rebase-pr declares ready-to-merge first; ready-for-review comes first in the row.
  expect(rebase.label).toEqual(["ready-to-merge", "ready-for-review"]);
  const [node] = layoutFlow(
    row.map(({ name }) => name),
    layoutLoops(row, [rebase]),
  ).loops;
  expect(row[node?.home ?? -1]?.name).toBe("ready-for-review");
  expect(otherStartLabels(row, rebase)).toEqual(["ready-to-merge"]);
});

it("notes a label that loops only remove as used", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  expect(labelNote("ready-for-agent", loops)).toBe("by-hand");
  expect(labelNote("needs-design", loops)).toBe("unused");
  const removing = {
    ...dogfoodFlowLoop("usine/review-pr"),
    name: LoopName.make("usine/drop-design"),
    label: [],
    labels: {
      onStart: { add: [], remove: [GitHubLabelName.make("needs-design")] },
      onQuestion: null,
      onBlocked: null,
      onGreen: null,
      outcomes: [],
    },
  };
  expect(labelNote("needs-design", [...loops, removing])).toBeNull();
});

// Catches a label marked "No loop uses this label", left out of the row, or not renamed, when an
// effect at a moment without a row is all that uses it.
it("counts a label that an effect adds at a moment without a row as used", () => {
  const closing = flowLoopOf(
    unlabeledLoopValue("usine/close", "github.issue", {
      effects: [{ use: "github.labels", on: ["succeeded"], with: { add: ["needs-design"] } }],
    }),
  );
  expect(labelNote("needs-design", [closing])).toBeNull();
  expect(labelRow({ lanes: [] }, [], [closing]).map(({ name }) => name)).toEqual(["needs-design"]);
  expect(labelItems("needs-design", [closing])).toEqual(["issue"]);
  expect(usageLoops(labelUsage("needs-design", [closing]))).toEqual(["usine/close"]);
});

// Catches a label on an opened issue that shows no kind of item, or the kind of the loop's stream.
it("puts the label of an opened issue on issues, whatever the loop runs on", () => {
  expect(labelItems("ready-for-agent", [flowLoopOf(triageErrorsValue)])).toEqual(["issue"]);
});

it("derives the kinds of item that carry a label from the loops", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  // start-dev starts on it, on the issue.
  expect(labelItems("ready-for-agent", loops)).toEqual(["issue"]);
  // start-dev adds it on the issue and removes it there when CI passes.
  expect(labelItems("agent-in-progress", loops)).toEqual(["issue"]);
  // review-pr and act-on-findings change it on the pull request.
  expect(labelItems("agent-review-findings", loops)).toEqual(["pr"]);
  // start-dev adds it to the pull request when CI passes; the pull request loops start on it.
  expect(labelItems("ready-for-review", loops)).toEqual(["pr"]);
  expect(labelItems("needs-design", loops)).toEqual([]);
  const both = {
    ...dogfoodFlowLoop("usine/start-dev"),
    name: LoopName.make("usine/triage"),
    label: [GitHubLabelName.make("ready-for-review")],
  };
  expect(labelItems("ready-for-review", [...loops, both])).toEqual(["issue", "pr"]);
});

it("gives labels without a declared color different accents from their neighbours", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  const uncolored = project().labels.map((label) => ({ ...label, color: Option.none() }));
  const row = labelRow(project(), uncolored.map(labelFields), loops);
  row.slice(1).forEach((label, index) => {
    expect(label.accent).not.toBe(row[index]?.accent);
  });
  expect(row.every(({ accent }) => accentPalette.some((color) => color === accent))).toBe(true);
  // A declared color still wins.
  const declared = labelRow(project(), project().labels.map(labelFields), loops);
  expect(declared.find(({ name }) => name === "ready-for-agent")?.accent).toBe("1f883d");
});

it("says how the loops use a label and which loops use it", () => {
  const loops = dogfoodLoopNames.map(dogfoodFlowLoop);
  const usage = labelUsage("ready-for-review", loops);
  expect(usage.starts.map(({ name }) => name)).toEqual(["usine/review-pr", "usine/rebase-pr"]);
  expect(usage.adds.map(({ loop, moment }) => `${loop.name} ${moment.id}`)).toEqual([
    "usine/start-dev green-pr",
    "usine/review-pr outcome:head-moved",
    "usine/act-on-findings outcome:nothing-to-fix",
    "usine/act-on-findings green",
  ]);
  expect(usage.removes.map(({ loop }) => loop.name)).toEqual([
    "usine/review-pr",
    "usine/rebase-pr",
  ]);
  expect(usageLoops(labelUsage("review-passed", loops))).toEqual(["usine/review-pr"]);
  expect(usageLoops(labelUsage("needs-design", loops))).toEqual([]);
});
