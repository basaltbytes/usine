import { ConfigurationRevisionNumber } from "@usine/config/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { ConfigurationEntityView } from "@usine/orchestrator/operator/http";
import { Option } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import { dogfoodProjectJson } from "~/features/configuration/lib/flow/fixture";
import type { LabelFields } from "~/features/configuration/lib/flow/graph";
import {
  colorProblem,
  draftRename,
  declaredAfter,
  descriptionProblem,
  editLabel,
  editLanes,
  nameProblem,
  revertLanes,
  type LabelDrafts,
} from "./drafts";
import {
  lanesJson,
  readLanes,
  renameLaneLabel,
  withLaneLabel,
} from "~/features/configuration/lib/flow/lanes";

const label = GitHubLabelName.make;

const fields = (name: string, color: string | null = null): LabelFields => ({
  name: label(name),
  color,
  description: null,
});

const read: ReadonlyArray<LabelFields> = [
  fields("ready-for-agent", "1f883d"),
  fields("needs-design", "c5def5"),
];

const none: LabelDrafts = new Map();

const project = ConfigurationEntityView.make({
  key: entityKey("project", "usine"),
  value: dogfoodProjectJson,
  text: "",
  number: ConfigurationRevisionNumber.make(7),
});

const projectLanes = Option.getOrThrow(readLanes(dogfoodProjectJson));

it("checks a label's name, color, and description as GitHub and usine do", () => {
  const names = read.map(({ name }) => name);
  expect(nameProblem(names, null, "  ")).toBe("blank");
  expect(nameProblem(names, null, "x".repeat(51))).toBe("long");
  expect(nameProblem(names, null, "Needs-Design")).toBe("taken");
  expect(nameProblem(names, "needs-design", "Needs-Design")).toBeNull();
  expect(nameProblem(names, null, " needs-review ")).toBeNull();
  expect(colorProblem("0e8a16")).toBe(false);
  expect(colorProblem("#0e8a16")).toBe(true);
  expect(descriptionProblem("x".repeat(101))).toBe(true);
});

it("edits, renames, adds, declares, and deletes labels as drafts over the read", () => {
  const recolored = editLabel(
    none,
    read,
    "needs-design",
    fields("needs-design", "d4c5f9"),
    "new:0",
  );
  expect(declaredAfter(read, recolored)).toEqual([read[0], fields("needs-design", "d4c5f9")]);
  // A draft back at its read is dropped.
  expect(editLabel(recolored, read, "needs-design", read[1] ?? null, "new:1").size).toBe(0);
  const renamed = editLabel(none, read, "needs-design", fields("design", "c5def5"), "new:0");
  expect(declaredAfter(read, renamed).map(({ name }) => name)).toEqual([
    "ready-for-agent",
    "design",
  ]);
  // A renamed label is found by its new name.
  const again = editLabel(renamed, read, "design", fields("designs", "c5def5"), "new:1");
  expect([...again.values()]).toEqual([
    { base: read[1], value: fields("designs", "c5def5"), created: null, failure: null },
  ]);
  const added = editLabel(none, read, null, fields("needs-triage"), "new:0");
  expect(declaredAfter(read, added).map(({ name }) => name)).toEqual([
    "ready-for-agent",
    "needs-design",
    "needs-triage",
  ]);
  expect(editLabel(added, read, "needs-triage", null, "new:1").size).toBe(0);
  // A label that loops use without a declaration is declared by a new draft.
  const declared = editLabel(none, read, "agent-in-progress", fields("agent-in-progress"), "new:0");
  expect([...declared]).toEqual([
    ["new:0", { base: null, value: fields("agent-in-progress"), created: null, failure: null }],
  ]);
  const deleted = editLabel(none, read, "needs-design", null, "new:0");
  expect(declaredAfter(read, deleted).map(({ name }) => name)).toEqual(["ready-for-agent"]);
});

it("drops a lanes draft back at the lanes it read, unless a save found it stale", () => {
  const moved = withLaneLabel(projectLanes, label("needs-design"), "Design");
  const draft = editLanes(null, project, moved);
  expect(draft?.lanes).toBe(moved);
  expect(editLanes(draft, project, projectLanes)).toBeNull();
  const stale =
    draft === null
      ? null
      : { ...draft, failure: { _tag: "Stale", id: "lanes", key: project.key } as const };
  expect(editLanes(stale, project, projectLanes)?.failure?._tag).toBe("Stale");
  expect(lanesJson(projectLanes)).toEqual(dogfoodProjectJson.lanes);
});

it("keeps one draft for a label that is deleted and then declared again", () => {
  const deleted = editLabel(none, read, "needs-design", null, "new:0");
  // The same fields again: the label is as the page read it.
  expect(editLabel(deleted, read, "needs-design", read[1] ?? null, "new:1").size).toBe(0);
  // Other fields: one draft that changes the label, not a delete and a create.
  const recolored = editLabel(
    deleted,
    read,
    "needs-design",
    fields("needs-design", "d4c5f9"),
    "new:1",
  );
  expect([...recolored]).toEqual([
    [
      "needs-design",
      { base: read[1], value: fields("needs-design", "d4c5f9"), created: null, failure: null },
    ],
  ]);
  // A new label with the deleted label's name is that label too.
  const added = editLabel(deleted, read, null, fields("Needs-Design", "c5def5"), "new:1");
  expect([...added.keys()]).toEqual(["needs-design"]);
  expect(declaredAfter(read, added).map(({ name }) => name)).toEqual([
    "ready-for-agent",
    "Needs-Design",
  ]);
});

it("declares a new label under the name that a rename left", () => {
  const renamed = editLabel(none, read, "needs-design", fields("design", "c5def5"), "new:0");
  const both = editLabel(renamed, read, "needs-design", fields("needs-design"), "new:1");
  expect([...both.values()]).toEqual([
    { base: read[1], value: fields("design", "c5def5"), created: null, failure: null },
    { base: null, value: fields("needs-design"), created: null, failure: null },
  ]);
});

it("names the rename that a draft holds, before and after a save created the new label", () => {
  const draft = { base: read[1] ?? null, value: fields("design"), created: null, failure: null };
  expect(draftRename(draft)).toEqual({ from: "needs-design", to: "design", saved: false });
  expect(draftRename({ ...draft, value: null, created: label("design") })).toEqual({
    from: "needs-design",
    to: "design",
    saved: true,
  });
  expect(draftRename({ ...draft, value: read[1] ?? null })).toBeNull();
  expect(draftRename({ ...draft, value: null })).toBeNull();
  expect(draftRename({ ...draft, base: null })).toBeNull();
});

it("takes a rename back in the lanes draft", () => {
  const rename = { from: label("ready-for-agent"), to: label("ready-for-dev") };
  const renamed = editLanes(null, project, renameLaneLabel(projectLanes, rename.from, rename.to));
  expect(renamed).not.toBeNull();
  expect(revertLanes(renamed, rename)).toBeNull();
  const moved = editLanes(
    renamed,
    project,
    withLaneLabel(renamed?.lanes ?? [], label("needs-design"), "Design"),
  );
  expect(lanesJson(revertLanes(moved, rename)?.lanes ?? [])).toEqual(
    lanesJson(withLaneLabel(projectLanes, label("needs-design"), "Design")),
  );
  expect(revertLanes(null, rename)).toBeNull();
});
