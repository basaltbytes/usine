import { ProjectId } from "@usine/core/project";
import { DateTime, Option, type Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  existingEntities,
  projectChanges,
  projectHistory,
} from "../src/configuration/store.ts";

const change = (
  kind: ConfigurationEntityKind,
  identifier: string,
  before: Schema.Json | null,
  after: Schema.Json | null,
) =>
  ConfigurationChange.make({
    key: ConfigurationEntityKey.make({
      kind,
      identifier: ConfigurationEntityId.make(identifier),
    }),
    before: Option.fromNullOr(before),
    after: Option.fromNullOr(after),
  });

const history = (...revisions: ReadonlyArray<ReadonlyArray<ConfigurationChange>>) =>
  revisions.map((changes, index) =>
    ConfigurationRevision.make({
      number: ConfigurationRevisionNumber.make(index + 1),
      actor: Option.none(),
      time: DateTime.makeUnsafe(0),
      message: Option.none(),
      changes,
    }),
  );

const project = (id: string, repositories: ReadonlyArray<string>, name = id) => ({
  id,
  name,
  repositories,
  lanes: [],
});
const binding = (name: string, scope: Schema.Json) => ({ name, member: 7, role: "viewer", scope });
const inProject = (id: string) => ({ _tag: "Project", project: id });
const web = ProjectId.make("web");

/** The numbers of the revisions that changed `web`, each with the keys of its changes to it. */
const listed = (revisions: ReadonlyArray<ConfigurationRevision>) =>
  projectHistory(revisions, web).map(({ number, changes }) => [
    number,
    changes.map(({ key }) => key.key),
  ]);

describe("projectHistory", () => {
  it("lists changes to the project and its loops, and no other project's", () => {
    const revisions = history(
      [
        change("project", "web", null, project("web", ["acme/web"])),
        change("project", "api", null, project("api", ["acme/api"])),
      ],
      [change("loop", "web/implement", null, { name: "web/implement" })],
      [change("loop", "api/implement", null, { name: "api/implement" })],
      [change("loop", "website/implement", null, { name: "website/implement" })],
      [change("settings", "instance", {}, { poll_interval: 30 })],
      [change("project", "web", project("web", ["acme/web"]), project("web", ["acme/web"], "Web"))],
    );
    expect(listed(revisions)).toEqual([
      [1, ["project:web"]],
      [2, ["loop:web/implement"]],
      [6, ["project:web"]],
    ]);
  });

  it("lists the project's labels, and no other project's or the instance's of earlier versions", () => {
    const ready = { name: "ready" };
    const revisions = history(
      [change("project", "web", null, project("web", ["acme/web"]))],
      [change("label", "web/ready", null, ready)],
      [change("label", "api/ready", null, ready)],
      // A label name can contain a slash; the project is the text before the first one.
      [change("label", "web/area/ui", null, { name: "area/ui" })],
      [change("label", "website/ready", null, ready)],
      // An earlier version stored a label for the whole instance, under its name alone.
      [change("label", "ready", null, ready)],
      [change("label", "web", null, { name: "web" })],
      // An instance label whose name starts with the project is no label of the project.
      [change("label", "web/old", null, { name: "web/old" })],
      [change("label", "web/old", { name: "web/old" }, null)],
      // The upgrade removes the instance label and copies it into the projects that use it.
      [
        change("label", "ready", ready, null),
        change("label", "web/ready", ready, { ...ready, color: "0e8a16" }),
        change("label", "api/ready", null, ready),
      ],
      [change("label", "web/ready", { ...ready, color: "0e8a16" }, null)],
    );
    expect(listed(revisions)).toEqual([
      [1, ["project:web"]],
      [2, ["label:web/ready"]],
      [4, ["label:web/area/ui"]],
      [10, ["label:web/ready"]],
      [11, ["label:web/ready"]],
    ]);
    // No project lists the instance labels, which the unfiltered history still holds.
    for (const id of ["api", "ready", "website"])
      expect(
        projectHistory(revisions, ProjectId.make(id)).flatMap(({ changes }) =>
          changes.map(({ key }) => key.key).filter((key) => key === "label:ready"),
        ),
      ).toEqual([]);
    expect(projectChanges(revisions[5]?.changes ?? [], web, [])).toEqual([]);
  });

  it("lists a role binding by its scope before or after the change", () => {
    const reader = binding("reader", inProject("web"));
    const revisions = history(
      [change("binding", "reader", null, reader)],
      [change("binding", "other", null, binding("other", inProject("api")))],
      [change("binding", "root", null, binding("root", { _tag: "Instance" }))],
      [change("binding", "reader", reader, binding("reader", inProject("api")))],
      [change("binding", "reader", binding("reader", inProject("api")), reader)],
      [change("binding", "reader", reader, null)],
      [change("binding", "other", binding("other", inProject("api")), null)],
    );
    expect(listed(revisions).map(([number]) => number)).toEqual([1, 4, 5, 6]);
  });

  it("lists a repository while the project has it", () => {
    const revisions = history(
      [
        change("project", "web", null, project("web", ["acme/web"])),
        change("repository", "acme/web", null, { name: "acme/web" }),
        change("repository", "acme/docs", null, { name: "acme/docs" }),
      ],
      [change("repository", "acme/docs", { name: "acme/docs" }, { name: "acme/docs", tags: [] })],
      // Repository names compare as GitHub compares them.
      [change("repository", "Acme/Web", { name: "acme/web" }, { name: "Acme/Web" })],
      [
        change(
          "project",
          "web",
          project("web", ["acme/web"]),
          project("web", ["acme/docs", "acme/site"]),
        ),
        change("repository", "acme/web", { name: "acme/web" }, { name: "acme/web", tags: ["old"] }),
        change("repository", "acme/site", null, { name: "acme/site" }),
      ],
      [change("repository", "acme/web", { name: "acme/web", tags: ["old"] }, null)],
      [change("repository", "acme/docs", { name: "acme/docs", tags: [] }, { name: "acme/docs" })],
      [change("project", "web", project("web", ["acme/docs", "acme/site"]), null)],
      [change("repository", "acme/docs", { name: "acme/docs" }, null)],
    );
    expect(listed(revisions)).toEqual([
      [1, ["project:web", "repository:acme/web"]],
      [3, ["repository:Acme/Web"]],
      [4, ["project:web", "repository:acme/web", "repository:acme/site"]],
      [6, ["repository:acme/docs"]],
      [7, ["project:web"]],
    ]);
  });
});

describe("projectChanges", () => {
  it("adds the repositories that the project has in the same changes to the given ones", () => {
    const changes = [
      change("project", "web", project("web", ["acme/old"]), project("web", ["acme/new"])),
      change("repository", "acme/old", { name: "acme/old" }, null),
      change("repository", "acme/new", null, { name: "acme/new" }),
      change("repository", "acme/now", null, { name: "acme/now" }),
      change("repository", "acme/api", null, { name: "acme/api" }),
    ];
    expect(projectChanges(changes, web, ["Acme/Now"]).map(({ key }) => key.identifier)).toEqual([
      "web",
      "acme/old",
      "acme/new",
      "acme/now",
    ]);
  });
});

describe("existingEntities", () => {
  it("has the entities that the last change kept, each with its current project", () => {
    const viewer = binding("viewer", inProject("web"));
    const revisions = history(
      [
        change("settings", "instance", null, {}),
        change("project", "web", null, project("web", ["Acme/Web", "acme/docs"])),
        change("project", "api", null, project("api", ["acme/api"])),
        change("repository", "acme/web", null, { name: "acme/web" }),
        change("repository", "acme/docs", null, { name: "acme/docs" }),
        change("loop", "web/implement", null, { name: "web/implement" }),
        change("loop", "web/review", null, { name: "web/review" }),
        change("label", "web/ready", null, { name: "ready" }),
        // An earlier version stored a label for the whole instance, which no read returns.
        change("label", "web/old", null, { name: "web/old" }),
        change("binding", "viewer", null, viewer),
        change("binding", "root", null, binding("root", { _tag: "Instance" })),
        change("rule", "triage", null, {
          name: "triage",
          scope: inProject("web"),
          trigger: { on: "pr", if: "item.number > 0" },
          instruction: "Summarize the review.",
        }),
        // A plugin's own setting can have the name of a project's list, and gives it no repository.
        change("plugin", "sync", null, { package: "@acme/sync", repositories: ["acme/web"] }),
      ],
      [
        change("loop", "web/implement", { name: "web/implement" }, null),
        change("loop", "web/review", { name: "web/review" }, null),
        change("binding", "viewer", viewer, binding("viewer", inProject("api"))),
        change(
          "project",
          "web",
          project("web", ["Acme/Web", "acme/docs"]),
          project("web", ["Acme/Web"]),
        ),
      ],
      [change("loop", "web/review", null, { name: "web/review" })],
    );
    const projects = Array.from(existingEntities(revisions), ([key, { project }]) => [
      key,
      Option.getOrNull(project),
    ]);
    expect(Object.fromEntries(projects)).toEqual({
      "settings:instance": null,
      "project:web": "web",
      "project:api": "api",
      "repository:acme/web": "web",
      "repository:acme/docs": null,
      "loop:web/review": "web",
      "label:web/ready": "web",
      "binding:viewer": "api",
      "binding:root": null,
      "rule:triage": "web",
      "plugin:sync": null,
    });
  });
});
