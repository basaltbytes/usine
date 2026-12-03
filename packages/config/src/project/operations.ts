import { ProjectId } from "@usine/core/project";
import { LoopName } from "@usine/core/loop";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import { Array as Arr, Option, Result, Schema } from "effect";
import { ManagedRepo, UsineConfig } from "../factory.ts";
import { LoadedInstance } from "../instance/instance.ts";
import { LoopFile } from "../loop.ts";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import { DeclaredLabel } from "../label.ts";
import { ConfigurationInvalid } from "../configuration/model.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import { Selector, matchesSelector } from "../selector.ts";
import { Project } from "./project.ts";

// migrateProjects returns validation errors synchronously, including each selector's JSON.
// @effect-diagnostics-next-line schemaSync:off
const formatSelector = Schema.encodeSync(Schema.fromJsonString(Schema.OptionFromNullOr(Selector)));

export { Lanes, Project } from "./project.ts";

/**
 * Returns whether `repository` matches the loop selector and, in version 2, belongs to the loop's
 * project in `config`.
 */
export const matchesLoop = (
  config: UsineConfig,
  loop: LoopFile,
  repository: ManagedRepo,
): boolean =>
  matchesSelector(loop.selector, repository) &&
  (config.version === 1 ||
    config.projects.some(
      (project) => loop.name.startsWith(`${project.id}/`) && project.includes(repository.name),
    ));

/**
 * Resolves `name` against `loops`, accepting an exact identifier or a unique short name. Returns
 * `None` when no loop matches or the name is ambiguous.
 */
export const resolveLoopName = (
  loops: ReadonlyArray<LoopFile>,
  name: LoopName,
): Option.Option<LoopName> => {
  const matches = loops.filter(
    (loop) => loop.name === name || (!name.includes("/") && loop.name.endsWith(`/${name}`)),
  );
  return matches.length === 1 ? Option.fromUndefinedOr(matches[0]?.name) : Option.none();
};

/** Supplies project lanes to repository-scoped board readers, including the version 1 codec. */
export const boardRepositories = (config: UsineConfig): ReadonlyArray<ManagedRepo> =>
  config.version === 1
    ? config.repos
    : config.projects.flatMap((project) =>
        project.repositories.flatMap((name) =>
          config.repos
            .filter((repo) => canonicalRepositoryName(repo.name) === canonicalRepositoryName(name))
            .map((repo) => ManagedRepo.make({ ...repo, lanes: project.lanes })),
        ),
      );

/**
 * Converts a version 1 `instance` to one project per repository, copying each loop to its selected
 * projects. Returns version 2 unchanged; a loop matching no registered repo fails with
 * `ConfigurationInvalid`.
 */
export const migrateProjects = (
  instance: LoadedInstance,
): Result.Result<LoadedInstance, ConfigurationInvalid> => {
  if (instance.config.version === 2) return Result.succeed(instance);
  const problems = instance.loops
    .filter((loop) => !instance.config.repos.some((repo) => matchesSelector(loop.selector, repo)))
    .map((loop) =>
      ConfigFileError.make({
        file: InstancePath.make(`loops/${loop.name}.md`),
        stage: "reference",
        expression: Option.none(),
        message: `Cannot migrate loop ${loop.name}: selector ${formatSelector(loop.selector)} matches no registered repository. Register a matching repository or remove the loop before migrating.`,
      }),
    );
  if (Arr.isArrayNonEmpty(problems)) return Result.fail(ConfigurationInvalid.make({ problems }));
  const used = new Set<string>();
  const projects = instance.config.repos.map((repository) => {
    const base =
      repository.name
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-")
        .replaceAll(/^-|-$/gu, "") || "project";
    let slug = base;
    for (let suffix = 2; used.has(slug); suffix += 1) slug = `${base}-${suffix}`;
    used.add(slug);
    return Project.make({
      id: ProjectId.make(slug),
      name: repository.name,
      repositories: [repository.name],
      lanes: repository.lanes,
    });
  });
  const loops = projects.flatMap((project) =>
    instance.config.repos
      .filter((repository) => project.includes(repository.name))
      .flatMap((repository) =>
        instance.loops
          .filter((loop) => matchesSelector(loop.selector, repository))
          .map((loop) =>
            LoopFile.make({ ...loop, name: LoopName.make(`${project.id}/${loop.name}`) }),
          ),
      ),
  );
  return Result.succeed(
    LoadedInstance.make({
      ...instance,
      config: UsineConfig.make({
        ...instance.config,
        version: 2,
        projects,
        repos: instance.config.repos.map((repo) => ManagedRepo.make({ ...repo, lanes: [] })),
      }),
      loops,
      warnings: [],
    }),
  );
};

/**
 * Returns instance declarations plus undeclared lane labels for projects containing `repository`.
 * Compares names case-insensitively and preserves explicit color and description settings.
 */
export const labelsForRepository = (
  config: UsineConfig,
  repository: RepositoryName,
): ReadonlyArray<DeclaredLabel> => {
  const labels = new Map(config.labels.map((label) => [canonicalLabelName(label.name), label]));
  for (const project of config.projects.filter((project) => project.includes(repository))) {
    for (const source of project.lanes.flatMap(({ sources }) => sources)) {
      if ("label" in source && !labels.has(canonicalLabelName(source.label)))
        labels.set(
          canonicalLabelName(source.label),
          DeclaredLabel.make({
            name: source.label,
            color: Option.none(),
            description: Option.none(),
          }),
        );
    }
  }
  return [...labels.values()];
};

const decodeLabelName = Schema.decodeUnknownOption(GitHubLabelName);

/**
 * Returns the labels that a board without a lane map shows as lanes for `repository`: the declared
 * labels, and the labels that a loop of the repository checks in its trigger, requires as an
 * outcome, or changes when CI passes. Compares names case-insensitively and keeps the first
 * spelling.
 */
export const boardLabels = (
  instance: LoadedInstance,
  repository: ManagedRepo,
): ReadonlyArray<GitHubLabelName> => {
  const loops = instance.loops.filter((loop) => matchesLoop(instance.config, loop, repository));
  const names = new Set<string>(loops.map(({ name }) => name));
  // A trigger's label is either declared or reported by a warning, so the two list each one.
  const triggerLabels = instance.warnings.flatMap((warning) =>
    warning._tag === "UndeclaredTriggerLabelWarning" && names.has(warning.loop)
      ? [warning.label]
      : [],
  );
  const ciLabels = loops.flatMap((loop) =>
    Option.match(loop.ci, {
      onNone: () => [],
      onSome: ({ onGreen }) =>
        Option.getOrElse(onGreen, () => []).flatMap(({ add, remove }) =>
          [...add, ...remove].flatMap((label) => Option.toArray(decodeLabelName(label))),
        ),
    }),
  );
  const labels = new Map<string, GitHubLabelName>();
  for (const label of [
    ...instance.config.labels.map(({ name }) => name),
    ...triggerLabels,
    ...loops.flatMap(({ outcomeLabels }) => outcomeLabels),
    ...ciLabels,
  ])
    if (!labels.has(canonicalLabelName(label))) labels.set(canonicalLabelName(label), label);
  return [...labels.values()];
};
