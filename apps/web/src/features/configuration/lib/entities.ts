import {
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
} from "@usine/core/configuration";
import { projectChanges } from "@usine/config/configuration";
import { type ProjectId, qualifyingProject } from "@usine/core/project";
import type { ConfigurationView } from "@usine/api/configuration";
import { Option, type Schema } from "effect";
import { loopParams } from "~/lib/configuration/loops";

export const entityKey = (kind: ConfigurationEntityKind, identifier: string) =>
  ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) });

type Scopes = Pick<ConfigurationView, "bindings" | "projects">;

/** Returns the project that has `repository`, compared as GitHub compares names. */
export const repositoryProject = (
  configuration: Pick<ConfigurationView, "projects"> | undefined,
  repository: string,
) =>
  configuration?.projects.find(({ repositories }) =>
    repositories.some((name) => name.toLowerCase() === repository.toLowerCase()),
  );

/**
 * Returns whether the entity `key` belongs to the project `project`: the project itself, a loop
 * or label named `<project>/<name>`, one of its repositories, or a role binding whose scope is the
 * project.
 * A deleted role binding belongs to no project, because its scope is no longer stored. `key` is an
 * entity of the current configuration: a label of an earlier version, which a revision can still
 * name, is told apart by its value, as `changesInProject` does.
 */
export const inProject = (
  configuration: Scopes,
  project: string,
  { kind, identifier }: ConfigurationEntityKey,
): boolean => {
  switch (kind) {
    case "project":
      return identifier === project;
    case "loop":
    case "label":
      return Option.exists(qualifyingProject(identifier), (id) => id === project);
    case "repository":
      return repositoryProject(configuration, identifier)?.id === project;
    case "binding":
      return configuration.bindings.some(
        ({ name, scope }) =>
          name === identifier && scope._tag === "Project" && scope.project === project,
      );
    default:
      return false;
  }
};

type RevisionChange = {
  readonly key: ConfigurationEntityKey;
  readonly before: Schema.Json | null;
  readonly after: Schema.Json | null;
};

/**
 * Returns the changes in `changes`, the changes of one revision that the history of the project
 * `project` lists, that are to the project, as the revisions API selects them. The project's
 * repositories are its current ones and the ones in its own change. Returns every change when
 * none matches, which is the case of a repository that the project had at the revision and no
 * longer has.
 */
export const changesInProject = <C extends RevisionChange>(
  configuration: Pick<ConfigurationView, "projects"> | undefined,
  project: ProjectId,
  changes: ReadonlyArray<C>,
): ReadonlyArray<C> => {
  const own = projectChanges(
    changes.map((change) => ({
      key: change.key,
      before: Option.fromNullOr(change.before),
      after: Option.fromNullOr(change.after),
      change,
    })),
    project,
    configuration?.projects.find(({ id }) => id === project)?.repositories ?? [],
  );
  return own.length === 0 ? changes : own.map(({ change }) => change);
};

/**
 * Returns the path of the page of the entity `key`. A repository and a role binding open under
 * their project, which `configuration` gives; without it, and for an entity of the whole
 * instance, they open under the instance pages. A label has no page of its own and opens its
 * history: in its project's Settings, or in the instance's for a label that names no project.
 */
export const entityHref = (
  { kind, identifier }: ConfigurationEntityKey,
  configuration: Scopes | undefined,
): string => {
  const segment = encodeURIComponent;
  switch (kind) {
    case "settings":
      return "/configuration/settings";
    case "project":
      return `/projects/${segment(identifier)}/settings`;
    case "loop": {
      const { project, loop } = loopParams(identifier, configuration?.projects[0]?.id ?? "");
      return `/projects/${segment(project)}/loops/${segment(loop)}`;
    }
    case "repository": {
      const project = repositoryProject(configuration, identifier)?.id;
      const page = project === undefined ? "/configuration" : `/projects/${segment(project)}`;
      return `${page}/settings/repositories/${identifier.split("/").map(segment).join("/")}`;
    }
    case "binding": {
      const scope = configuration?.bindings.find(({ name }) => name === identifier)?.scope;
      return scope?._tag === "Project"
        ? `/projects/${segment(scope.project)}/access/${segment(identifier)}`
        : `/configuration/access/${segment(identifier)}`;
    }
    case "label": {
      const project = configuration?.projects.find(({ id }) => identifier.startsWith(`${id}/`))?.id;
      const page = project === undefined ? "/configuration" : `/projects/${segment(project)}`;
      return `${page}/history?kind=label&identifier=${segment(identifier)}`;
    }
    default:
      return `/configuration/${kind}s/${segment(identifier)}`;
  }
};

export const entityReferences = (
  key: ConfigurationEntityKey,
  configuration: ConfigurationView,
): readonly string[] => {
  const identifier: string = key.identifier;
  switch (key.kind) {
    case "binding":
      return [];
    case "agent":
      return (
        configuration.agents
          .find(({ name }) => name === identifier)
          ?.loops.map((name) => `loop ${name}`) ?? []
      );
    case "loop":
      return (
        configuration.loops
          .find(({ name }) => name === identifier)
          ?.repositories.map((name) => `project ${name}`) ?? []
      );
    case "project":
      return configuration.loops
        .filter(({ name }) => name.startsWith(`${identifier}/`))
        .map(({ name }) => `loop ${name}`);
    case "repository":
      return configuration.loops
        .filter(({ repositories }) => repositories.some((name) => name === identifier))
        .map(({ name }) => `loop ${name}`);
    case "label":
      return (
        configuration.projects
          .find(({ id }) => identifier.startsWith(`${id}/`))
          ?.repositories.map((name) => `project ${name}`) ?? []
      );
    case "worker":
      return configuration.repositories.map(({ name }) => `project ${name}`);
    case "settings":
      return configuration.repositories.map(({ name }) => `project ${name}`);
  }
};

export const entityTemplate = (
  kind: ConfigurationEntityKind,
  identifier: string,
  agent: string,
): string => {
  switch (kind) {
    case "binding":
      return `name: ${JSON.stringify(identifier)}\nrole: viewer\n`;
    case "agent":
      return "---\nharness: codex\nmodel: gpt-6-astra\neffort: medium\n---\n\nComplete one repository task at a time. Follow the repository instructions, run the required checks, and record any blocker on the issue or pull request.\n";
    case "loop":
      return `---\ntrigger:\n  on: github.issue\n  if: item.state == "OPEN" && item.labels.nodes.exists(label, label.name == "ready-for-agent")\nagent: ${JSON.stringify(agent)}\n---\n\nComplete issue #{{ item.number }}: {{ item.title }}.\n`;
    case "worker":
      return `name: ${JSON.stringify(identifier)}\nkind: local\nmax_concurrent_attempts: 1\n`;
    case "project":
      return `id: ${JSON.stringify(identifier)}\nname: ${JSON.stringify(identifier)}\nrepositories: []\nlanes: []\n`;
    case "repository":
      return `name: ${JSON.stringify(identifier)}\n`;
    case "label":
      return `name: ${JSON.stringify(identifier)}\ncolor: "808080"\n`;
    case "settings":
      return "settings:\n  poll_interval: 60\n";
  }
};
