import { ProjectId } from "@usine/core/project";
import { expect, it } from "vitest";
import { configurationFixture } from "~/lib/configuration/fixture";
import { changesInProject, entityKey } from "~/features/configuration/lib/entities";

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
    { key: entityKey("worker", "local"), before: null, after: {} },
  ];
  expect(changesInProject(configuration, usine, changes).map(({ key }) => key.key)).toEqual([
    "binding:reader",
    "loop:usine/implement",
    "repository:basaltbytes/usine",
  ]);
});

it("keeps every change of a revision that the project filter listed for a former repository", () => {
  const changes = [{ key: entityKey("repository", "basaltbytes/former"), before: {}, after: null }];
  expect(changesInProject(configuration, usine, changes)).toEqual(changes);
});
