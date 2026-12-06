import { ProjectFromYaml } from "@usine/config/project";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationInvalid,
  ConfigurationEntityKey,
  ConfigurationEntityId,
} from "@usine/config/configuration";
import { ManagedRepo, ManagedRepoFromYaml } from "@usine/config/factory";
import { ConfigFileError, InstancePath } from "@usine/config/file";
import { Effect, Option, Schema } from "effect";

/** Keeps the repository editor's lane fields working for a project with one repository. */
export const repositoryEditorEntity = (
  snapshot: Configuration,
  entity: ConfigurationEntity,
): ConfigurationEntity => {
  if (entity.key.kind !== "repository" || Option.isNone(snapshot.instance)) return entity;
  const { config } = snapshot.instance.value;
  const repository = config.repos.find(({ name }) => name === String(entity.key.identifier));
  if (repository === undefined) return entity;
  const project = config.projects.find(
    (project) => project.repositories.length === 1 && project.includes(repository.name),
  );
  if (project === undefined) return entity;
  return ConfigurationEntity.make({
    ...entity,
    // The value is already validated.
    // @effect-diagnostics-next-line schemaSync:off
    value: Schema.encodeSync(ManagedRepoFromYaml)(
      ManagedRepo.make({ ...repository, lanes: project.lanes }),
    ),
  });
};

export const repositoryEditorChanges = (snapshot: Configuration, entity: ConfigurationEntity) =>
  Effect.gen(function* () {
    if (
      entity.key.kind !== "repository" ||
      Option.isNone(snapshot.instance) ||
      snapshot.instance.value.config.version === 1
    )
      return { entity, changes: [] };
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(entity.value);
    if (!("lanes" in fields)) return { entity, changes: [] };
    const repository = yield* Schema.decodeUnknownEffect(ManagedRepoFromYaml)(fields, {
      onExcessProperty: "error",
    });
    const project = snapshot.instance.value.config.projects.find((project) =>
      project.includes(repository.name),
    );
    if (project === undefined || project.repositories.length !== 1) return { entity, changes: [] };
    // A project's labels are entities of their own, which the `project` entity leaves out.
    const { labels: _labels, ...before } = yield* Schema.encodeEffect(ProjectFromYaml)(project);
    const key = ConfigurationEntityKey.make({
      kind: "project",
      identifier: ConfigurationEntityId.make(project.id),
    });
    const { lanes, ...value } = fields;
    return {
      entity: ConfigurationEntity.make({ ...entity, value }),
      changes: [
        ConfigurationChange.make({
          key,
          before: Option.some(before),
          after: Option.some({ ...before, lanes }),
        }),
      ],
    };
  }).pipe(
    Effect.mapError((error) =>
      ConfigurationInvalid.make({
        problems: [ConfigFileError.fromSchema(InstancePath.make(entity.key.key), error)],
      }),
    ),
  );
