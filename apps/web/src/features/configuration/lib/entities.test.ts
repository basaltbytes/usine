import { ProjectId } from "@usine/core/project";
import { expect, it } from "vitest";
import { configurationFixture } from "~/lib/configuration/fixture";
import {
  changesInProject,
  entityHref,
  entityKey,
  entityReferences,
  inProject,
} from "~/features/configuration/lib/entities";

const usine = ProjectId.make("usine");
const configuration = configurationFixture();
const reader = (project: string) => ({
  name: "reader",
  member: 7,
  role: "viewer",
  scope: { _tag: "Project", project },
});

it("keeps a revision's changes to the project, a deleted role binding included", () => {
  const changes = [
    { key: entityKey("binding", "reader"), before: reader("usine"), after: null },
    { key: entityKey("binding", "other"), before: reader("other"), after: null },
    { key: entityKey("loop", "usine/implement"), before: null, after: {} },
    { key: entityKey("loop", "other/implement"), before: null, after: {} },
    { key: entityKey("repository", "basaltbytes/usine"), before: null, after: {} },
    { key: entityKey("label", "usine/ready"), before: null, after: { name: "ready" } },
    { key: entityKey("label", "other/ready"), before: null, after: { name: "ready" } },
    // A label of an earlier version names no project.
    { key: entityKey("label", "ready"), before: { name: "ready" }, after: null },
    { key: entityKey("worker", "local"), before: null, after: {} },
  ];
  expect(changesInProject(configuration, usine, changes).map(({ key }) => key.key)).toEqual([
    "binding:reader",
    "loop:usine/implement",
    "repository:basaltbytes/usine",
    "label:usine/ready",
  ]);
});

it("keeps every change of a revision that the project filter listed for a former repository", () => {
  const changes = [{ key: entityKey("repository", "basaltbytes/former"), before: {}, after: null }];
  expect(changesInProject(configuration, usine, changes)).toEqual(changes);
});

it("counts a label named project/label as an entity of that project", () => {
  expect(inProject(configuration, "usine", entityKey("label", "usine/ready"))).toBe(true);
  expect(inProject(configuration, "usine", entityKey("label", "other/ready"))).toBe(false);
  // A label of an earlier version names no project.
  expect(inProject(configuration, "usine", entityKey("label", "ready"))).toBe(false);
});

it("opens a label's history in its project's Settings", () => {
  expect(entityHref(entityKey("label", "usine/area/ui"), configuration)).toBe(
    "/projects/usine/history?kind=label&identifier=usine%2Farea%2Fui",
  );
  expect(entityHref(entityKey("label", "ready"), configuration)).toBe(
    "/configuration/history?kind=label&identifier=ready",
  );
});

it("lists the repositories of a label's project as what it changes", () => {
  expect(entityReferences(entityKey("label", "usine/ready"), configuration)).toEqual([
    "project basaltbytes/usine",
  ]);
});
