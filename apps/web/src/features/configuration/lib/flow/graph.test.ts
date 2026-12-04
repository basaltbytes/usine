import { GitHubLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { ConfigurationView } from "@usine/orchestrator/operator";
import { Schema } from "effect";
import { expect, it } from "vitest";
import { configurationJson } from "~/lib/configuration/fixture";
import {
  dogfoodFlowLoop,
  dogfoodLabelsJson,
  dogfoodLoopNames,
  dogfoodProjectJson,
} from "./fixture";
import { labelNote, labelRow, layoutLoops, otherStartLabels, projectQuarantined } from "./graph";

const quarantined = (file: string) => ({
  name: file.slice(file.lastIndexOf("/") + 1, -".md".length),
  file,
  error: { _tag: "ConfigFileError", file, stage: "schema", message: "Invalid." },
});

const configuration = Schema.decodeUnknownSync(ConfigurationView)({
  ...configurationJson,
  projects: [dogfoodProjectJson],
  labels: dogfoodLabelsJson,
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
  const row = labelRow(project(), configuration.labels, loops);
  const rebase = dogfoodFlowLoop("usine/rebase-pr");
  // rebase-pr declares ready-to-merge first; ready-for-review comes first in the row.
  expect(rebase.label).toEqual(["ready-to-merge", "ready-for-review"]);
  const [input] = layoutLoops(row, [rebase]);
  expect(row[input?.home ?? -1]?.name).toBe("ready-for-review");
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
