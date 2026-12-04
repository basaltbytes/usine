import { expect, it } from "@effect/vitest";
import { Option } from "effect";
import { qualifyingProject } from "../src/project.ts";

it("reads the project of a loop or label name before its first slash", () => {
  expect(Option.getOrNull(qualifyingProject("web/implement"))).toBe("web");
  expect(Option.getOrNull(qualifyingProject("web/area/ui"))).toBe("web");
  // A name without a slash, or with a first part that isn't a project identifier, has none.
  for (const name of ["implement", "/implement", "Area/ui", "needs review/now"])
    expect(qualifyingProject(name)).toEqual(Option.none());
});
