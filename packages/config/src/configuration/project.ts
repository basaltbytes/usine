import { ProjectScope } from "@usine/core/access";
import { ProjectId, qualifyingProject } from "@usine/core/project";
import { Option, Schema } from "effect";
import {
  type ConfigurationChange,
  type ConfigurationEntityKey,
  ConfigurationRevision,
  isInstanceLabel,
  isInstanceLabelChange,
} from "./model.ts";

const ProjectValue = Schema.Struct({ repositories: Schema.Array(Schema.String) });
const ProjectBindingValue = Schema.Struct({ scope: ProjectScope });

const decodeProjectId = Schema.decodeOption(ProjectId);

// GitHub compares repository names without case.
const canonical = (repository: string) => repository.toLowerCase();

const repositoriesOf = (value: Option.Option<Schema.Json>): ReadonlyArray<string> =>
  Option.match(Option.flatMap(value, Schema.decodeUnknownOption(ProjectValue)), {
    onNone: () => [],
    onSome: ({ repositories }) => repositories.map(canonical),
  });

const scopeProject = (value: Option.Option<Schema.Json>) =>
  Option.map(
    Option.flatMap(value, Schema.decodeUnknownOption(ProjectBindingValue)),
    ({ scope }) => scope.project,
  );

const bindsProject = (value: Option.Option<Schema.Json>, project: ProjectId) =>
  Option.contains(scopeProject(value), project);

type Change = Pick<ConfigurationChange, "key" | "before" | "after">;

const isProject = ({ kind, identifier }: ConfigurationEntityKey, project: string) =>
  kind === "project" && identifier === project;

const ownChange = (changes: ReadonlyArray<Change>, project: ProjectId) =>
  changes.find(({ key }) => isProject(key, project));

/**
 * Returns the changes in `changes`, the changes of one revision, that are to the project
 * `project`: the project itself, a loop or label named `<project>/<name>`, a role binding whose
 * scope is the project before or after the change, and a repository of the project. A label of an
 * earlier version, whose identifier is its name alone, is a change to no project, even when the
 * name starts with `<project>/`. The project's repositories
 * are `repositories` and the ones in its own value before or after the change in `changes`.
 */
export const projectChanges = <C extends Change>(
  changes: ReadonlyArray<C>,
  project: ProjectId,
  repositories: Iterable<string>,
): ReadonlyArray<C> => {
  const own = ownChange(changes, project);
  const members = new Set([
    ...Array.from(repositories, canonical),
    ...(own === undefined ? [] : [...repositoriesOf(own.before), ...repositoriesOf(own.after)]),
  ]);
  const qualifies = (identifier: string) =>
    Option.exists(qualifyingProject(identifier), (id) => id === project);
  return changes.filter(({ key, before, after }) => {
    switch (key.kind) {
      case "project":
        return isProject(key, project);
      case "loop":
        return qualifies(key.identifier);
      case "label":
        return qualifies(key.identifier) && !isInstanceLabelChange({ key, before, after });
      case "rule":
      case "binding":
        return bindsProject(before, project) || bindsProject(after, project);
      case "repository":
        return members.has(canonical(key.identifier));
      default:
        return false;
    }
  });
};

/**
 * Returns the revisions of `history` that changed the project `project`, each with only its
 * changes to the project, as `projectChanges` selects them. A repository is the project's in the
 * revisions where the project has it, before or after the revision. `history` is every revision in
 * ascending number order.
 */
export const projectHistory = (
  history: ReadonlyArray<ConfigurationRevision>,
  project: ProjectId,
): ReadonlyArray<ConfigurationRevision> => {
  let repositories: ReadonlyArray<string> = [];
  return history.flatMap((revision) => {
    const changes = projectChanges(revision.changes, project, repositories);
    const own = ownChange(revision.changes, project);
    if (own !== undefined) repositories = repositoriesOf(own.after);
    return changes.length === 0 ? [] : [ConfigurationRevision.make({ ...revision, changes })];
  });
};

/** An entity that the stored configuration has, with the project that it belongs to. */
export interface ExistingEntity {
  readonly key: ConfigurationEntityKey;
  /** The project of the entity, or `None` for an entity of the whole instance. */
  readonly project: Option.Option<ProjectId>;
}

/**
 * Returns the entities that exist after the last revision of `history`, by their key. It leaves out
 * the instance labels of earlier versions, which no read of an entity returns. `history` is every
 * revision in ascending number order.
 */
export const existingEntities = (
  history: ReadonlyArray<ConfigurationRevision>,
): ReadonlyMap<string, ExistingEntity> => {
  const values = new Map<string, { key: ConfigurationEntityKey; value: Schema.Json }>();
  for (const { key, after } of history.flatMap(({ changes }) => changes))
    if (Option.isSome(after) && !isInstanceLabel(key, after.value))
      values.set(key.key, { key, value: after.value });
    else values.delete(key.key);
  const owners = new Map<string, Option.Option<ProjectId>>();
  for (const { key, value } of values.values())
    if (key.kind === "project")
      for (const repository of repositoriesOf(Option.some(value)))
        owners.set(repository, decodeProjectId(key.identifier));
  const projectOf = ({ kind, identifier }: ConfigurationEntityKey, value: Schema.Json) => {
    switch (kind) {
      case "project":
        return decodeProjectId(identifier);
      case "loop":
      case "label":
        return qualifyingProject(identifier);
      case "repository":
        return owners.get(canonical(identifier)) ?? Option.none();
      case "rule":
      case "binding":
        return scopeProject(Option.some(value));
      default:
        return Option.none();
    }
  };
  return new Map(
    Array.from(values, ([id, { key, value }]) => [id, { key, project: projectOf(key, value) }]),
  );
};
