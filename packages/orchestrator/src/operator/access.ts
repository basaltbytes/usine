import {
  AccessDenied,
  type AccessScope,
  InstanceScope,
  ProjectScope,
  RequestPermissions,
  permits,
  requirePermission,
  type PermissionGrant,
} from "@usine/core/access";
import { ProjectId, qualifyingProject } from "@usine/core/project";
import type { LoopName } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import { LoadedInstance } from "@usine/config/instance";
import { UsineConfig } from "@usine/config/factory";
import { Effect, Equal, Option, Schema } from "effect";
import {
  type ConfigurationChange,
  type ConfigurationEntityKey,
  isInstanceLabelChange,
} from "@usine/config/configuration";
import { needRepositories, projectAttention } from "./attention.ts";
import { withoutExplainedFailures } from "./source-failures.ts";
import { ReadyOverview } from "@usine/api/overview";
import type { NeedView } from "@usine/api/needs";

export const loopScope = (loop: string) =>
  Option.match(qualifyingProject(loop), {
    onNone: () => InstanceScope.make(),
    onSome: (project) => ProjectScope.make({ project }),
  });
export const repositoryScope = (instance: LoadedInstance, repository: RepositoryName) => {
  const project = instance.config.projects.find((project) => project.includes(repository));
  return project === undefined ? InstanceScope.make() : ProjectScope.make({ project: project.id });
};
export const visibleRepository = (
  instance: LoadedInstance,
  grants: ReadonlyArray<PermissionGrant>,
  repository: RepositoryName,
) => permits(grants, "read", repositoryScope(instance, repository));
export const visibleLoop = (grants: ReadonlyArray<PermissionGrant>, loop: LoopName) =>
  permits(grants, "read", loopScope(loop));
const visibleNeed = (
  instance: LoadedInstance,
  grants: ReadonlyArray<PermissionGrant>,
  need: NeedView,
) => {
  if (permits(grants, "admin", InstanceScope.make())) return true;
  // The server builds only the needs of its own contract, so it never has an unknown one.
  if (need._tag === "Unknown") return false;
  const repositories = needRepositories(need);
  return (
    repositories.length > 0 &&
    repositories.every((repository) => visibleRepository(instance, grants, repository))
  );
};
/**
 * Returns the part of `view` that the caller can read. A source failure that another entry
 * explains is left out only when the caller sees that entry.
 *
 * A project's status counts only the needs that the caller receives. A need that a member who
 * isn't an instance admin receives names only repositories that the member can read, so its
 * `projects` are projects that the member can read.
 */
export const filterOverview = (instance: LoadedInstance, view: ReadyOverview) =>
  Effect.map(RequestPermissions, (grants) => {
    if (permits(grants, "admin", InstanceScope.make())) return withoutExplainedFailures(view);
    const needsYou = view.needsYou.filter((need) => visibleNeed(instance, grants, need));
    const fields = {
      projects: projectAttention(
        view.projects.filter((project) => visibleRepository(instance, grants, project.repository)),
        needsYou,
      ),
      loops: view.loops.filter((loop) => visibleLoop(grants, loop.name)),
      needsYou,
      dismissedNeeds: view.dismissedNeeds.filter((need) => visibleNeed(instance, grants, need)),
      webPages: view.webPages,
    };
    return withoutExplainedFailures(ReadyOverview.make(fields));
  });
export const visibleInstance = (instance: LoadedInstance) =>
  Effect.map(RequestPermissions, (grants) => {
    if (permits(grants, "admin", InstanceScope.make())) return instance;
    return LoadedInstance.make({
      ...instance,
      config: UsineConfig.make({
        ...instance.config,
        bindings: [],
        projects: instance.config.projects.filter(({ id }) =>
          permits(grants, "read", ProjectScope.make({ project: id })),
        ),
        repos: instance.config.repos.filter(({ name }) =>
          visibleRepository(instance, grants, name),
        ),
        // Configuration requires at least one worker; statistics suppress worker aggregates separately.
      }),
      loops: instance.loops.filter(({ name }) => visibleLoop(grants, name)),
    });
  });

/**
 * Returns the permission and scope that reading or changing the entity `key` needs: `permission`
 * on the project's scope for a project, a loop, or a label, and instance admin for every other
 * kind. A loop or label whose identifier names no project needs `permission` on the instance.
 * `None` for a project identifier that isn't a project ID, which no permission allows.
 */
export const entityRequirement = <P extends "read" | "maintain">(
  key: ConfigurationEntityKey,
  permission: P,
): Option.Option<{ readonly permission: P | "admin"; readonly scope: AccessScope }> => {
  if (key.kind === "loop" || key.kind === "label")
    return Option.some({ permission, scope: loopScope(key.identifier) });
  if (key.kind === "project")
    return Option.map(Schema.decodeOption(ProjectId)(key.identifier), (project) => ({
      permission,
      scope: ProjectScope.make({ project }),
    }));
  return Option.some({ permission: "admin" as const, scope: InstanceScope.make() });
};

/**
 * What a write does to a configuration entity, for its permission: `lanes` keeps a stored entity
 * and changes at most its lanes, and `entity` creates or deletes it, or changes anything else.
 */
export type EntityWrite = "lanes" | "entity";

/**
 * The requirement of creating or deleting a project, or of changing anything but its lanes: project
 * membership and identity belong to the instance.
 */
export const projectEntityRequirement = {
  permission: "admin",
  scope: InstanceScope.make(),
} as const;

/**
 * Returns the permission and scope that `write` of the entity `key` needs. A project's maintainer
 * may change only its lanes, and every other `write` of a project needs
 * `projectEntityRequirement`. Every write of another kind needs what `entityRequirement` answers
 * for maintain. `None` for a project identifier that isn't a project ID.
 */
export const entityWriteRequirement = (
  key: ConfigurationEntityKey,
  write: EntityWrite,
): Option.Option<{ readonly permission: "maintain" | "admin"; readonly scope: AccessScope }> =>
  Option.map(entityRequirement(key, "maintain"), (requirement) =>
    key.kind === "project" && write === "entity" ? projectEntityRequirement : requirement,
  );

const withoutLanes = (value: Option.Option<Schema.Json>) =>
  Option.flatMap(value, Schema.decodeUnknownOption(Schema.JsonObject)).pipe(
    Option.map(({ lanes: _lanes, ...fields }) => fields),
  );

/** Returns what `change` does to its entity. */
export const entityWriteOf = (change: Pick<ConfigurationChange, "before" | "after">): EntityWrite =>
  Option.isSome(change.before) &&
  Option.isSome(change.after) &&
  Equal.equals(withoutLanes(change.before), withoutLanes(change.after))
    ? "lanes"
    : "entity";

/** Checks the permission that `change` of a configuration entity needs before it is saved. */
export const entityChangePermission = (
  change: Pick<ConfigurationChange, "key" | "before" | "after">,
) =>
  Option.match(entityWriteRequirement(change.key, entityWriteOf(change)), {
    onNone: () => Effect.fail(AccessDenied.make({ permission: "maintain" })),
    onSome: ({ permission, scope }) => requirePermission(permission, scope),
  });

export const entityPermission = (key: ConfigurationEntityKey, permission: "read" | "maintain") =>
  Option.match(entityRequirement(key, permission), {
    onNone: () => Effect.fail(AccessDenied.make({ permission })),
    onSome: (requirement) => requirePermission(requirement.permission, requirement.scope),
  });

/**
 * Checks `permission` for a stored change of an entity. A change of an instance label of an
 * earlier version needs it on the instance, even when the label's name starts with a project
 * identifier; every other change needs what `entityPermission` needs for its entity.
 */
export const changePermission = (
  change: Pick<ConfigurationChange, "key" | "before" | "after">,
  permission: "read" | "maintain",
) =>
  isInstanceLabelChange(change)
    ? requirePermission(permission, InstanceScope.make())
    : entityPermission(change.key, permission);
