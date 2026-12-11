import { expect, it } from "vitest";
import { configurationFixture } from "~/lib/configuration/fixture";
import {
  entityHref,
  entityKey,
  entityReferences,
  inProject,
} from "~/features/configuration/lib/entities";

const configuration = configurationFixture();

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
