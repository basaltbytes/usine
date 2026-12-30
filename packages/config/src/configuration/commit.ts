import {
  type BrainRefusal,
  storedBrainRefusals,
  supervisorAdmissionProblems,
} from "../instance/admission.ts";
import { GitHubLabelName } from "@usine/core/label";
import { qualifyingProject } from "@usine/core/project";
import { Array as Arr, Effect, Equal, Option, Result, Schema } from "effect";
import { exeDevWorkerRefusal, type UsineConfig } from "../factory.ts";
import { AgentFile } from "../agent.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import { LoadedInstance } from "../instance/instance.ts";
import {
  agentReferenceFailures,
  loopReferenceFailure,
  referenceIndex,
  storedLoopTargets,
  storedLoopWorkersFailure,
} from "../instance/references.ts";
import { LoopFile, loopPath, QuarantinedStoredLoop } from "../loop.ts";
import { LoopName } from "@usine/core/loop";
import { type ConfigParser, formatAgent, retiredLoopKeys } from "../parser.ts";
import { matchesLoop } from "../project/operations.ts";
import { writeYaml } from "../yaml/writer.ts";
import {
  AgentJson,
  configurationDiff,
  configurationEntities,
  labelIdentifier,
  LoopJson,
  quarantinedStoredLoops,
} from "./entities.ts";
import { depthQuarantine, withMovedGitHubSettings, withoutRemovedKeys } from "./upgrade.ts";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  isInstanceLabel,
  isInstanceLabelChange,
  StaleRevision,
} from "./model.ts";

const problem = (file: string, message: string) =>
  ConfigFileError.make({
    file: InstancePath.make(file),
    stage: "schema",
    expression: Option.none(),
    message,
  });

/** The validation message of a `label` entity whose identifier names no project. */
export const LABEL_WITHOUT_PROJECT_MESSAGE =
  "Expected a label identifier in an existing project: project/label";

const MISMATCHED_NAME_MESSAGE = "Entity identifier does not match its name";

/** Returns the problem of the loop `name` if it needs a project of `config` and names none. */
const loopProjectProblem = (config: UsineConfig, name: LoopName): Option.Option<ConfigFileError> =>
  config.version !== 2 || config.projects.some(({ id }) => qualifiedBy(name, id))
    ? Option.none()
    : Option.some(
        problem(`loop:${name}`, "Expected a loop identifier in an existing project: project/loop"),
      );

/**
 * Returns the problems of a loop that a save writes while its plugin isn't loaded. The store
 * validates the loop in full only once the plugin is back, and then refuses to read a
 * configuration with an invalid one, so the save checks everything that doesn't need the plugin.
 */
const unloadedLoopProblems = (
  { config, agents }: LoadedInstance,
  { file, entity }: QuarantinedStoredLoop,
): ReadonlyArray<ConfigFileError> => {
  const retired = retiredLoopKeys(file, entity.value, "stored");
  if (Option.isSome(retired)) return [retired.value];
  return Result.match(
    Schema.decodeResult(LoopJson)(entity.value, { errors: "all", onExcessProperty: "error" }),
    {
      onFailure: (error) => [ConfigFileError.fromSchema(file, error)],
      onSuccess: (loop) => [
        ...(loop.name === LoopName.make(entity.key.identifier)
          ? []
          : [problem(entity.key.key, MISMATCHED_NAME_MESSAGE)]),
        ...Option.toArray(loopProjectProblem(config, loop.name)),
        ...Option.toArray(loopReferenceFailure(file, loop, referenceIndex(config, agents))),
      ],
    },
  );
};

/** Returns whether the project `project` qualifies the loop or label name `identifier`. */
const qualifiedBy = (identifier: string, project: string) =>
  Option.exists(qualifyingProject(identifier), (id) => id === project);

export const configurationWarnings = (
  parser: ConfigParser["Service"],
  config: UsineConfig,
  loops: ReadonlyArray<LoopFile>,
) =>
  parser.configWarnings(config, loops).pipe(
    Effect.mapError((error) =>
      ConfigurationInvalid.make({
        problems: [
          ConfigFileError.make({
            file: InstancePath.make("usine.yaml"),
            stage: "expression",
            expression: Option.some(error.source),
            message: error.message,
          }),
        ],
      }),
    ),
  );

/**
 * Validates `entities` like `validateConfiguration`, and returns the snapshot with the
 * `toleratedRefusals` of its agents: a stored configuration loads with them, and a save doesn't.
 * `quarantined` has the stored loops that `entities` leaves out.
 */
export const validateStoredConfiguration = (
  parser: ConfigParser["Service"],
  entities: ReadonlyArray<ConfigurationEntity>,
  quarantined: ReadonlyArray<ConfigurationEntity>,
) =>
  Effect.gen(function* () {
    const problems: Array<ConfigFileError> = [];
    const singleton = entities.filter(({ key }) => key.kind === "settings");
    const settings = singleton[0];
    if (singleton.length !== 1 || settings?.key.identifier !== "instance") {
      problems.push(problem("usine.yaml", "Expected one settings entity named instance"));
    }
    const fields = Schema.decodeUnknownResult(Schema.JsonObject)(settings?.value);
    const values = (kind: ConfigurationEntity["key"]["kind"]) =>
      entities.filter(({ key }) => key.kind === kind).map(({ value }) => value);
    const settingsFields = Result.getOrElse(fields, () => ({}));
    const projects = entities.filter(({ key }) => key.kind === "project");
    const labelsOf = (project: string) =>
      entities.filter(({ key }) => key.kind === "label" && qualifiedBy(key.identifier, project));
    for (const entry of entities.filter(({ key }) => key.kind === "label")) {
      const project = qualifyingProject(entry.key.identifier);
      if (!projects.some(({ key }) => qualifiedBy(entry.key.identifier, key.identifier))) {
        problems.push(problem(entry.key.key, LABEL_WITHOUT_PROJECT_MESSAGE));
        continue;
      }
      // A name that isn't a label name is a schema problem of the project's labels.
      const named = Schema.decodeUnknownOption(Schema.Struct({ name: GitHubLabelName }))(
        entry.value,
      );
      if (
        Option.isSome(named) &&
        !Option.exists(
          project,
          (id) => labelIdentifier(id, named.value.name) === entry.key.identifier,
        )
      )
        problems.push(problem(entry.key.key, MISMATCHED_NAME_MESSAGE));
    }
    const config = yield* parser
      .parseUsineYaml(
        InstancePath.make("usine.yaml"),
        writeYaml({
          ...settingsFields,
          workers: values("worker"),
          repos: values("repository"),
          projects: projects.map(({ key, value }) =>
            Result.match(Schema.decodeUnknownResult(Schema.JsonObject)(value), {
              onFailure: () => value,
              onSuccess: (project) => ({
                ...project,
                labels: labelsOf(key.identifier).map((label) => label.value),
              }),
            }),
          ),
          bindings: values("binding"),
          rules: values("rule"),
          plugins: Object.fromEntries(
            entities
              .filter(({ key }) => key.kind === "plugin")
              .map(({ key, value }) => [key.identifier, value]),
          ),
        }),
      )
      .pipe(Effect.result);
    if (Result.isFailure(config)) {
      const error = config.failure;
      if (error.details === undefined) problems.push(error);
      else
        for (const detail of error.details) {
          const [group, index, ...path] = detail.path;
          const kind =
            group === "plugins"
              ? "plugin"
              : group === "rules"
                ? "rule"
                : group === "bindings"
                  ? "binding"
                  : group === "projects"
                    ? "project"
                    : group === "workers"
                      ? "worker"
                      : group === "repos"
                        ? "repository"
                        : "settings";
          const found =
            kind === "settings"
              ? settings
              : kind === "plugin"
                ? entities.find(({ key }) => key.kind === "plugin" && key.identifier === index)
                : entities
                    .filter(({ key }) => key.kind === kind)
                    .find((_, position) => position === index);
          // A project's labels are entities of their own: a problem in one names that label, and
          // a problem of the list, such as a duplicate name, names the project.
          const [field, position, ...labelPath] = path;
          const label =
            kind === "project" && found !== undefined && field === "labels"
              ? Option.fromUndefinedOr(
                  labelsOf(found.key.identifier).find((_, at) => at === position)?.key.key,
                )
              : Option.none();
          problems.push(
            ConfigFileError.make({
              ...error,
              file: InstancePath.make(
                Option.getOrElse(label, () => found?.key.key ?? "settings:instance"),
              ),
              message: detail.message,
              details: [
                {
                  ...detail,
                  path: Option.isSome(label) ? labelPath : kind === "settings" ? detail.path : path,
                },
              ],
            }),
          );
        }
    }

    for (const entry of projects) {
      const value = Schema.decodeUnknownResult(Schema.Struct({ id: Schema.String }))(entry.value);
      if (Result.isSuccess(value) && value.success.id !== entry.key.identifier)
        problems.push(problem(entry.key.key, "Project identifier does not match its id"));
      if (
        Option.exists(Schema.decodeUnknownOption(Schema.JsonObject)(entry.value), (project) =>
          Object.hasOwn(project, "labels"),
        )
      )
        problems.push(
          problem(
            entry.key.key,
            "A project entity has no labels. Write each label as a label entity named project/label",
          ),
        );
    }
    const agents: Array<AgentFile> = [];
    const loops: Array<LoopFile> = [];
    for (const entry of entities) {
      const { kind, identifier } = entry.key;
      if (
        kind !== "settings" &&
        kind !== "loop" &&
        kind !== "project" &&
        kind !== "label" &&
        kind !== "plugin"
      ) {
        const named = Schema.decodeUnknownResult(Schema.Struct({ name: Schema.NonEmptyString }))(
          entry.value,
        );
        if (Result.isSuccess(named) && named.success.name !== identifier) {
          problems.push(problem(entry.key.key, MISMATCHED_NAME_MESSAGE));
        }
      }
      if (kind !== "agent") continue;
      const file = InstancePath.make(`agents/${identifier}.md`);
      const parsed = yield* Schema.decodeEffect(AgentJson)(entry.value, {
        errors: "all",
        onExcessProperty: "error",
      }).pipe(
        Effect.mapBoth({
          onSuccess: formatAgent,
          onFailure: (error) => ConfigFileError.fromSchema(file, error),
        }),
        Effect.flatMap((text) => parser.parseAgentFile(file, text)),
        Effect.result,
      );
      if (Result.isFailure(parsed)) problems.push(parsed.failure);
      else agents.push(parsed.success);
    }
    const references = Result.isSuccess(config)
      ? Option.some(referenceIndex(config.success, agents))
      : Option.none();
    if (Option.isSome(references))
      problems.push(...agentReferenceFailures(agents, references.value));
    for (const entry of entities.filter(({ key }) => key.kind === "loop")) {
      const checked = yield* parser
        .checkLoopDraft(
          InstancePath.make(`loops/${entry.key.identifier}.md`),
          { value: entry.value },
          references,
        )
        .pipe(Effect.result);
      if (Result.isFailure(checked)) problems.push(checked.failure);
      else {
        problems.push(...checked.success.problems);
        if (Option.isSome(checked.success.loop)) loops.push(checked.success.loop.value);
      }
    }
    const toleratedRefusals: Array<BrainRefusal> = [];
    if (Result.isSuccess(config)) {
      const { tolerated, rejected } = storedBrainRefusals(config.success, agents, [
        ...loops,
        ...quarantined.flatMap((entity) => Option.toArray(storedLoopTargets(entity))),
      ]);
      toleratedRefusals.push(...tolerated);
      problems.push(
        ...rejected.map(({ problem }) => problem),
        ...supervisorAdmissionProblems(config.success),
      );
    }
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });
    if (Result.isFailure(config))
      return yield* ConfigurationInvalid.make({ problems: [config.failure] });
    for (const { name } of loops)
      problems.push(...Option.toArray(loopProjectProblem(config.success, name)));
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });

    const instance = LoadedInstance.make({
      config: config.success,
      agents,
      loops,
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: yield* configurationWarnings(parser, config.success, loops),
    });
    return { instance, toleratedRefusals };
  });

/**
 * Validates the complete `entities` candidate with `parser`, including schemas, CEL, and
 * references. Returns a loaded snapshot or `ConfigurationInvalid` with collected diagnostics;
 * performs no storage writes. The `quarantined` loops aren't in `entities` and aren't validated;
 * their worker targets still limit the workers that must admit their agents.
 */
export const validateConfiguration = (
  parser: ConfigParser["Service"],
  entities: ReadonlyArray<ConfigurationEntity>,
  // Stryker disable next-line ArrayDeclaration: Validation ignores an entry without loop targets.
  quarantined: ReadonlyArray<ConfigurationEntity> = [],
): Effect.Effect<LoadedInstance, ConfigurationInvalid> =>
  validateStoredConfiguration(parser, entities, quarantined).pipe(
    Effect.map(({ instance }) => instance),
  );

/**
 * Validates and applies changes without storage or clock access.
 * Rejects a mismatched revision with `StaleRevision`. Invalid before values, positions,
 * schemas, expressions, or references fail with `ConfigurationInvalid`, as do exe.dev workers,
 * agents whose model their harness rejects, and schedule loops that set `repository` and match
 * multiple repositories. A changed loop whose plugin isn't loaded is checked without the rules of
 * its stream.
 *
 * @param parser - The parser used to validate the candidate configuration.
 * @param current - The snapshot to which changes apply.
 * @param expected - The revision number the caller read before preparing changes.
 * @param changes - Entity changes with expected before values and optional worker positions.
 * @param metadata - The actor, UTC time, and optional message to record.
 * @returns The new snapshot and revision with normalized changes, including for an empty diff.
 */
export const commit = (
  parser: ConfigParser["Service"],
  current: Configuration,
  expected: ConfigurationRevisionNumber,
  changes: ReadonlyArray<ConfigurationChange>,
  metadata: Pick<ConfigurationRevision, "actor" | "time" | "message" | "saver">,
) =>
  apply(parser, current, expected, changes, metadata).pipe(
    Effect.flatMap(({ committed, toleratedRefusals }) => {
      const problems = Option.match(committed.configuration.instance, {
        onNone: () => [],
        onSome: (instance) => {
          const { config, loops } = instance;
          const written = new Set(changes.map(({ key }) => key.key));
          const errors = [
            ...quarantinedStoredLoops(instance)
              .filter(({ entity }) => written.has(entity.key.key))
              .flatMap((loop) => unloadedLoopProblems(instance, loop)),
            ...config.workers
              .filter(({ kind }) => kind === "exe.dev")
              .map(({ name }) => problem(`worker:${name}`, exeDevWorkerRefusal(name))),
            ...toleratedRefusals.map(({ problem }) => problem),
          ];
          for (const { key, before } of committed.revision.changes) {
            if (
              key.kind === "rule" &&
              Option.isNone(before) &&
              config.rules.some((rule) => rule.name === key.identifier && !rule.paused)
            )
              errors.push(
                problem(
                  key.key,
                  "Save a new supervisor rule paused, then resume it in a separate revision.",
                ),
              );
          }
          for (const loop of loops) {
            if (loop.trigger.on !== "schedule" || Option.isNone(loop.repository)) continue;
            const count = config.repos.filter((repo) => matchesLoop(config, loop, repo)).length;
            if (count > 1)
              errors.push(
                problem(
                  `loop:${loop.name}`,
                  `Loop "${loop.name}" matches ${count} repositories in its project. A schedule loop with \`repository:\` must match exactly one repository.`,
                ),
              );
          }
          return errors;
        },
      });
      return Arr.isArrayNonEmpty(problems)
        ? Effect.fail(ConfigurationInvalid.make({ problems }))
        : Effect.succeed(committed);
    }),
  );

/**
 * Returns `changes` of a stored revision without what they did to the instance labels of earlier
 * versions, which no project declares: a change that adds, edits, or removes one is left out, and
 * a change that replaces one with a project's label of the same identifier adds that label.
 */
const withoutInstanceLabels = (
  changes: ReadonlyArray<ConfigurationChange>,
): ReadonlyArray<ConfigurationChange> =>
  changes.flatMap((change) => {
    if (isInstanceLabelChange(change)) return [];
    return Option.exists(change.before, (value) => isInstanceLabel(change.key, value))
      ? [ConfigurationChange.make({ ...change, before: Option.none() })]
      : [change];
  });

/**
 * Applies changes like `commit`, but accepts exe.dev workers and agents whose model their harness
 * rejects, skips changes of the instance labels of earlier versions, and moves
 * `settings.poll_interval` and `webhooks` to the `github` plugin's entry. Use it for revisions that
 * the store already accepted, such as those stored before the store refused exe.dev workers.
 */
export const replay = (
  parser: ConfigParser["Service"],
  current: Configuration,
  expected: ConfigurationRevisionNumber,
  stored: ReadonlyArray<ConfigurationChange>,
  metadata: Pick<ConfigurationRevision, "actor" | "time" | "message" | "saver">,
) =>
  apply(
    parser,
    current,
    expected,
    withMovedGitHubSettings(
      Option.match(current.instance, { onNone: () => [], onSome: configurationEntities }),
      withoutInstanceLabels(stored),
    ),
    metadata,
  ).pipe(Effect.map(({ committed }) => committed));

const apply = (
  parser: ConfigParser["Service"],
  current: Configuration,
  expected: ConfigurationRevisionNumber,
  changes: ReadonlyArray<ConfigurationChange>,
  metadata: Pick<ConfigurationRevision, "actor" | "time" | "message" | "saver">,
): Effect.Effect<
  {
    readonly committed: {
      readonly configuration: Configuration;
      readonly revision: ConfigurationRevision;
    };
    readonly toleratedRefusals: ReadonlyArray<BrainRefusal>;
  },
  StaleRevision | ConfigurationInvalid
> =>
  Effect.gen(function* () {
    if (current.number !== expected)
      return yield* StaleRevision.make({ expected, actual: current.number });
    // A quarantined stored loop is part of the current configuration: a change replaces it.
    const quarantined = Option.match(current.instance, {
      onNone: () => [],
      onSome: quarantinedStoredLoops,
    });
    const before = [
      ...Option.match(current.instance, { onNone: () => [], onSome: configurationEntities }),
      ...quarantined.map(({ entity }) => entity),
    ];
    const entities = new Map(before.map((entry) => [entry.key.key, entry]));
    const seen = new Set<string>();
    const problems: Array<ConfigFileError> = [];
    for (const change of changes) {
      // Revisions stored by earlier versions can hold keys that usine ignores.
      const stored = (value: Schema.Json) => withoutRemovedKeys(change.key.kind, value);
      const previous = Option.map(
        Option.fromUndefinedOr(entities.get(change.key.key)?.value),
        stored,
      );
      if (seen.has(change.key.key) || !Equal.equals(previous, Option.map(change.before, stored))) {
        problems.push(
          problem(
            change.key.key,
            "Duplicate change or before value does not match the current configuration",
          ),
        );
      }
      seen.add(change.key.key);
      if (Option.isNone(change.after)) entities.delete(change.key.key);
      else
        entities.set(
          change.key.key,
          ConfigurationEntity.make({ key: change.key, value: stored(change.after.value) }),
        );
    }
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });
    // A removed project takes its labels with it, unless the same changes write them.
    for (const { key, after } of changes) {
      if (key.kind !== "project" || Option.isSome(after)) continue;
      for (const entity of entities.values())
        if (
          entity.key.kind === "label" &&
          !seen.has(entity.key.key) &&
          qualifiedBy(entity.key.identifier, key.identifier)
        )
          entities.delete(entity.key.key);
    }
    const moves = changes.flatMap(({ key, position }) =>
      position === undefined ? [] : [{ key, position }],
    );
    const moved = new Set(moves.map(({ key }) => key.key));
    const workers = [...entities.values()].filter(({ key }) => key.kind === "worker");
    const ordered = workers.filter(({ key }) => !moved.has(key.key));
    const positions = new Set<number>();
    for (const { key, position } of moves.sort((a, b) => a.position - b.position)) {
      const entity = entities.get(key.key);
      if (
        key.kind !== "worker" ||
        entity === undefined ||
        position >= workers.length ||
        positions.has(position)
      ) {
        problems.push(
          problem(key.key, "Position must be unique and within the resulting worker list"),
        );
        continue;
      }
      positions.add(position);
      ordered.splice(position, 0, entity);
    }
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });
    // The quarantined loops that no change replaces stay quarantined and out of validation, and
    // so does a changed loop on a stream of a declared or bundled plugin that isn't loaded. Only
    // their worker targets can stop the save.
    const declared = new Set<string>(
      [...entities.values()].flatMap(({ key }) => (key.kind === "plugin" ? [key.identifier] : [])),
    );
    const unregistered = [...entities.values()].flatMap((entity) => {
      if (entity.key.kind !== "loop" || !seen.has(entity.key.key)) return [];
      const file = loopPath(LoopName.make(entity.key.identifier));
      return Option.match(parser.unloadedStream(file, entity.value, declared), {
        onNone: () => [],
        onSome: (error) => [QuarantinedStoredLoop.make({ file, error, entity })],
      });
    });
    const tooDeep = depthQuarantine([...entities.values()]);
    const exceeded = [...entities.values()].flatMap((entity) => {
      if (
        seen.has(entity.key.key) ||
        quarantined.some((old) => old.entity.key.key === entity.key.key)
      )
        return [];
      return Option.toArray(
        Option.map(tooDeep(entity), (error) =>
          QuarantinedStoredLoop.make({ file: error.file, error, entity }),
        ),
      );
    });
    const kept = [
      ...exceeded,
      ...quarantined.filter(
        ({ entity, error }) =>
          !seen.has(entity.key.key) &&
          (!(error.details ?? []).some(
            ({ path }) => path[0] === "trigger" && path[1] === "depth",
          ) ||
            Option.isSome(tooDeep(entity))),
      ),
      ...unregistered,
    ];
    for (const { entity } of kept) entities.delete(entity.key.key);
    const validated = yield* validateStoredConfiguration(
      parser,
      [...[...entities.values()].filter(({ key }) => key.kind !== "worker"), ...ordered],
      kept.map(({ entity }) => entity),
    );
    const references = referenceIndex(validated.instance.config, validated.instance.agents);
    const broken = kept.flatMap(({ file, entity }) =>
      Option.toArray(storedLoopWorkersFailure(file, entity, references)),
    );
    if (Arr.isArrayNonEmpty(broken)) return yield* ConfigurationInvalid.make({ problems: broken });
    const instance = LoadedInstance.make({ ...validated.instance, quarantinedLoops: kept });
    if (
      Option.isSome(current.instance) &&
      current.instance.value.config.version === 2 &&
      instance.config.version === 1
    )
      return yield* ConfigurationInvalid.make({
        problems: [
          problem(
            "settings:instance",
            "Project configuration cannot revert to version 1; import legacy files to convert them",
          ),
        ],
      });
    const number = ConfigurationRevisionNumber.make(current.number + 1);
    const canonicalEntities = configurationEntities(instance);
    return {
      committed: {
        configuration: Configuration.make({ number, instance: Option.some(instance) }),
        revision: ConfigurationRevision.make({
          ...metadata,
          number,
          changes: configurationDiff(before, [
            ...canonicalEntities,
            ...kept.map(({ entity }) => entity),
          ]),
        }),
      },
      toleratedRefusals: validated.toleratedRefusals,
    };
  });
