import { DeclaredLabel } from "@usine/config/label";
import { Project } from "@usine/config/project";
import { Result, Schema } from "effect";
import { entityKey } from "~/features/configuration/lib/entities";
import { readForm } from "~/features/configuration/lib/forms";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { readFlowLoop, type FlowLoop } from "./model";

/** The streams that the server serves: those of the bundled `github` and `schedule` plugins. */
export const flowStreams = capabilitiesFixture().streams;

/**
 * Four loop files of project `usine` that pass an issue from `ready-for-agent` through review to
 * `ready-to-merge`, with frontmatter only and a one-line prompt.
 */
export const dogfoodLoopFiles = {
  "usine/start-dev": `---
trigger: { on: github.issue, label: ready-for-agent }
agent: developer
ci: { fix_loop: usine/act-on-findings, timeout_seconds: 1800 }
labels:
  on_start: { remove: [ready-for-agent], add: [agent-in-progress] }
  on_green:
    remove: [agent-in-progress]
    pull_request: { add: [ready-for-review] }
---
Implement the issue.
`,
  "usine/review-pr": `---
trigger: { on: github.pr, label: ready-for-review, without: [review-passed, ready-to-merge] }
agent: reviewer
labels:
  on_start: { remove: [ready-for-review] }
  outcomes:
    passed: { when: No finding blocks the merge., add: [ready-to-merge], remove: [agent-review-findings] }
    findings: { when: A finding blocks the merge., add: [agent-review-findings] }
    head-moved: { when: The pull request has a newer head than the one reviewed., add: [ready-for-review] }
---
Review the pull request.
`,
  "usine/act-on-findings": `---
trigger: { on: github.pr, label: agent-review-findings }
agent: developer
ci: { fix_loop: usine/act-on-findings, timeout_seconds: 1800 }
labels:
  on_start: { remove: [agent-review-findings] }
  on_green: { add: [ready-for-review] }
  outcomes:
    nothing-to-fix: { when: Each finding has an answer and nothing was pushed., add: [ready-for-review] }
  on_question: { add: [agent-review-findings] }
---
Address the review findings.
`,
  "usine/rebase-pr": `---
trigger: { on: github.pr, label: [ready-to-merge, ready-for-review], if: item.mergeable == "CONFLICTING" }
agent: finisher
labels:
  outcomes:
    rebased: { when: The pull request has the base branch merged in. }
    head-moved: { when: Someone pushed before the run began. }
  on_blocked: { remove: [ready-for-review, ready-to-merge] }
---
Merge the base branch into the pull request.
`,
} as const;

export type DogfoodLoop = keyof typeof dogfoodLoopFiles;

export const dogfoodLoopNames: ReadonlyArray<DogfoodLoop> = [
  "usine/start-dev",
  "usine/review-pr",
  "usine/act-on-findings",
  "usine/rebase-pr",
];

/** Returns the stored form JSON of the dogfood loop `name`. */
export const dogfoodLoopValue = (name: DogfoodLoop): Schema.JsonObject =>
  Result.getOrThrow(readForm(entityKey("loop", name), dogfoodLoopFiles[name]));

export const dogfoodFlowLoop = (name: DogfoodLoop): FlowLoop => {
  const loop = Result.getOrThrow(readFlowLoop(dogfoodLoopValue(name), flowStreams));
  if (loop === null) throw new Error(`${name} is a schedule loop`);
  return loop;
};

/** The lanes of project `usine` in board order, each with its one label and the label's color. */
const lanes = [
  ["Ready", "ready-for-agent", "1f883d"],
  ["In progress", "agent-in-progress", "fbca04"],
  ["Review", "ready-for-review", "0e8a16"],
  ["Findings", "agent-review-findings", "d73a4a"],
  ["Passed", "review-passed", null],
  ["Merge", "ready-to-merge", "5319e7"],
] as const;

export const dogfoodProjectJson = {
  id: "usine",
  name: "Usine",
  repositories: ["basaltbytes/usine"],
  lanes: lanes.map(([name, label]) => ({ name, sources: [{ label }] })),
};

/**
 * The labels that project `usine` declares: one per lane, and `needs-design`, which is in no lane
 * and no loop.
 */
export const dogfoodLabelsJson = [
  ...lanes.map(([, name, color]) => (color === null ? { name } : { name, color })),
  { name: "needs-design", color: "c5def5", description: "Waits for a design decision" },
];

/** Project `usine` as the configuration view shows it: with its declared labels. */
export const dogfoodProjectViewJson = { ...dogfoodProjectJson, labels: dogfoodLabelsJson };

export const dogfoodProject = () => Schema.decodeUnknownSync(Project)(dogfoodProjectJson);

export const dogfoodLabels = () =>
  Schema.decodeSync(Schema.Array(DeclaredLabel))(dogfoodLabelsJson);
