import {
  type BrainRefusal,
  storedBrainRefusals,
  supervisorAdmissionProblems,
} from "../instance/admission.ts";
import { retiredEffort } from "../brain-form.ts";
import { GitHubLabelName } from "@usine/core/label";
import { qualifyingProject } from "@usine/core/project";
import { Array as Arr, Effect, Equal, Option, Record, Result, Schema } from "effect";
import { exeDevWorkerRefusal, UsineConfig } from "../factory.ts";
import { AgentFile } from "../agent.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import { LoadedInstance } from "../instance/instance.ts";
import {
  agentReferenceFailures,
  brokenStoredLoopTargets,
  loopReferenceFailure,
  referenceIndex,
  storedLoopTargets,
} from "../instance/references.ts";
import { LoopFile, loopPath, QuarantinedStoredLoop } from "../loop.ts";
import { LoopName } from "@usine/core/loop";
import { type ConfigParser, formatAgent, interpolations, retiredLoopKeys } from "../parser.ts";
import { PluginName } from "@usine/core/plugin";
import { type PluginEntry, PluginEntryFromYaml } from "../plugin/plugin.ts";
import { matchesLoop } from "../project/operations.ts";
import { QuarantinedRule, SupervisorRule } from "../rule.ts";
import { pluginOfStream } from "../stream/catalog.ts";
import { writeYaml } from "../yaml/writer.ts";
import {
  AgentJson,
  configurationDiff,
  configurationEntities,
  declaredPluginNames,
  labelIdentifier,
  LoopJson,
  quarantinedStoredLoops,
  storedEntities,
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
 * Returns the problems, among those that don't need the plugin, of a loop that a save writes while
 * its plugin isn't loaded. The store validates the loop in full once the plugin is back, and
 * quarantines it if it's invalid.
 */
const unloadedLoopProblems = (
  parser: ConfigParser["Service"],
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
        ...interpolations(file, loop.body).problems,
        ...Option.toArray(
          parser.invalidEffects(
            file,
            loop,
            Record.map(config.plugins, ({ settings }) => settings),
            "allowed",
          ),
        ),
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

/** A stored loop that validation rejects, with each of its problems. */
interface InvalidLoop {
  /** The loop with its problems joined in one error, or with the error of its unloaded plugin. */
  readonly loop: QuarantinedStoredLoop;
  readonly problems: Arr.NonEmptyReadonlyArray<ConfigFileError>;
}

/** Joins the `problems` of `file` in one error. */
const joinedProblems = (
  file: InstancePath,
  problems: Arr.NonEmptyReadonlyArray<ConfigFileError>,
): ConfigFileError =>
  ConfigFileError.make({
    file,
    stage: problems[0].stage,
    expression: problems[0].expression,
    message: problems.map(({ message }) => message).join("\n"),
    details: problems.flatMap(({ details, message }) => details ?? [{ path: [], message }]),
  });

/** Returns the loop `entity`, whose stream can be one of the `declared` plugins, as invalid. */
const invalidLoop = (
  parser: ConfigParser["Service"],
  entity: ConfigurationEntity,
  declared: ReadonlySet<string>,
  problems: Arr.NonEmptyReadonlyArray<ConfigFileError>,
): InvalidLoop => {
  const file = loopPath(LoopName.make(entity.key.identifier));
  // As in a read of the store, keys that the operator must rewrite come before the plugin.
  const error = Option.isSome(retiredLoopKeys(file, entity.value, "stored"))
    ? joinedProblems(file, problems)
    : Option.getOrElse(parser.unloadedStream(file, entity.value, declared), () =>
        joinedProblems(file, problems),
      );
  return { loop: QuarantinedStoredLoop.make({ file, error, entity }), problems };
};

/** A stored supervisor rule that validation rejects. */
interface InvalidRule {
  readonly rule: QuarantinedRule;
  /** The problems that refuse a save of the rule. */
  readonly problems: Arr.NonEmptyReadonlyArray<ConfigFileError>;
  /** Those of `problems` that remain when the rule can wait for the plugin of its stream. */
  readonly withoutPlugin: ReadonlyArray<ConfigFileError>;
}

/** The problems of a stored plugin entry that its plugin refuses. */
interface RefusedEntry {
  readonly key: string;
  readonly problems: Arr.NonEmptyReadonlyArray<ConfigFileError>;
}

/** Returns one error of `file` for each of the `details`. */
const detailProblems = (
  file: string,
  details: NonNullable<ConfigFileError["details"]>,
): ReadonlyArray<ConfigFileError> =>
  details.map((detail) =>
    ConfigFileError.make({
      file: InstancePath.make(file),
      stage: "schema",
      expression: Option.none(),
      message: detail.message,
      details: [detail],
    }),
  );

/** Returns one error of `file` for each problem of a stored value that `error` reports. */
const schemaProblems = (
  file: InstancePath,
  error: Schema.SchemaError,
): Arr.NonEmptyReadonlyArray<ConfigFileError> => {
  const joined = ConfigFileError.fromSchema(file, error);
  // Stryker disable next-line ArrayDeclaration: A schema error always has details. The default only narrows the type.
  const problems = detailProblems(file, joined.details ?? []);
  return Arr.isReadonlyArrayNonEmpty(problems) ? problems : Arr.of(joined);
};

/** Checks the stored rule `entity` of a configuration with `projects`, on its own. */
// Stryker disable next-line StringLiteral: The span name only labels traces of rule validation.
const checkStoredRule = Effect.fn("Configuration.checkStoredRule")(function* (
  parser: ConfigParser["Service"],
  entity: ConfigurationEntity,
  projects: ReadonlySet<string>,
): Effect.fn.Return<Result.Result<SupervisorRule, InvalidRule>> {
  // Stryker disable next-line ObjectLiteral: The attribute only labels traces of rule validation.
  yield* Effect.annotateCurrentSpan({ entity: entity.key.key });
  const file = InstancePath.make(entity.key.key);
  const decoded = Schema.decodeUnknownResult(SupervisorRule)(entity.value, {
    errors: "all",
    onExcessProperty: "error",
  });
  if (Result.isFailure(decoded)) {
    const problems = schemaProblems(file, decoded.failure);
    return Result.fail({
      rule: QuarantinedRule.make({ error: joinedProblems(file, problems), entity }),
      problems,
      withoutPlugin: problems,
    });
  }
  const rule = decoded.success;
  const { scope } = rule;
  const own = [
    ...(rule.name === entity.key.identifier ? [] : [problem(file, MISMATCHED_NAME_MESSAGE)]),
    ...(scope._tag === "Instance" || projects.has(scope.project)
      ? []
      : detailProblems(file, [
          { path: ["scope", "project"], message: `Unknown project "${scope.project}".` },
        ])),
  ];
  const checked = yield* parser.checkRule(file, rule).pipe(Effect.result);
  const problems = [...own, ...(Result.isFailure(checked) ? [checked.failure] : [])];
  if (!Arr.isReadonlyArrayNonEmpty(problems)) return Result.succeed(rule);
  // A quarantined rule has its defaults written, as a loaded one does, so that a change chains
  // whether the plugin is loaded or not. The value just decoded, so it encodes.
  const value = yield* Effect.orDie(Schema.encodeEffect(SupervisorRule)(rule));
  const plugin = pluginOfStream(rule.trigger.on) ?? rule.trigger.on;
  const unloaded = parser.unloadedStream(file, value, new Set([plugin]));
  return Result.fail({
    rule: QuarantinedRule.make({
      error: joinedProblems(
        file,
        Option.match(unloaded, {
          onNone: () => problems,
          onSome: (error) => Arr.append(own, error),
        }),
      ),
      entity: ConfigurationEntity.make({ key: entity.key, value }),
    }),
    problems,
    withoutPlugin: Option.isSome(unloaded) ? own : problems,
  });
});

/**
 * Validates `entities` like `validateConfiguration`, and returns the snapshot with what a stored
 * configuration loads with and a save refuses: the `toleratedRefusals` of its agents, its
 * `invalidLoops` and `invalidRules`, which the snapshot quarantines, and its `refusedEntries`,
 * which the snapshot keeps as written. An entry that a plugin of the server refuses is a problem
 * of the configuration instead. `quarantined` has the stored loops that `entities` leaves out.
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
    // The rules and the plugins' entries are checked on their own below.
    const core = yield* parser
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
          rules: [],
          plugins: {},
        }),
      )
      .pipe(Effect.result);
    if (Result.isFailure(core)) {
      const error = core.failure;
      if (error.details === undefined) problems.push(error);
      else
        for (const detail of error.details) {
          const [group, index, ...path] = detail.path;
          const kind =
            group === "bindings"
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

    const refusedEntries: Array<RefusedEntry> = [];
    const entries: Array<readonly [PluginName, PluginEntry]> = [];
    for (const entity of entities.filter(({ key }) => key.kind === "plugin")) {
      const { key, identifier } = entity.key;
      const name = Schema.decodeResult(PluginName)(identifier);
      const entry = Schema.decodeUnknownResult(PluginEntryFromYaml)(entity.value, {
        errors: "all",
        onExcessProperty: "error",
      });
      if (Result.isFailure(name) || Result.isFailure(entry)) {
        const errors = [Result.getFailure(name), Result.getFailure(entry)];
        problems.push(
          ...Arr.getSomes(errors).flatMap((error) => schemaProblems(InstancePath.make(key), error)),
        );
        continue;
      }
      entries.push([name.success, entry.success]);
      const found = detailProblems(key, parser.pluginEntryProblems(name.success, entry.success));
      if (parser.isBundled(name.success)) problems.push(...found);
      else if (Arr.isReadonlyArrayNonEmpty(found)) refusedEntries.push({ key, problems: found });
    }
    const projectIds = new Set<string>(
      Result.match(core, {
        onFailure: () => projects.map(({ key }) => key.identifier),
        onSuccess: (decoded) => decoded.projects.map(({ id }) => id),
      }),
    );
    const rules: Array<SupervisorRule> = [];
    const invalidRules: Array<InvalidRule> = [];
    for (const entry of entities.filter(({ key }) => key.kind === "rule")) {
      const checked = yield* checkStoredRule(parser, entry, projectIds);
      if (Result.isSuccess(checked)) rules.push(checked.success);
      else invalidRules.push(checked.failure);
    }
    const config = Result.isFailure(core)
      ? core
      : yield* UsineConfig.makeEffect({
          ...core.success,
          rules,
          plugins: Record.fromEntries(entries),
        }).pipe(
          Effect.mapError((issue) =>
            ConfigFileError.fromSchema(
              InstancePath.make("settings:instance"),
              new Schema.SchemaError(issue),
            ),
          ),
          Effect.result,
        );
    if (Result.isSuccess(core) && Result.isFailure(config)) problems.push(config.failure);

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
    const invalidLoops: Array<InvalidLoop> = [];
    const declared = declaredPluginNames(entities);
    for (const entry of entities) {
      const { kind, identifier } = entry.key;
      if (
        kind !== "settings" &&
        kind !== "loop" &&
        kind !== "project" &&
        kind !== "label" &&
        kind !== "rule" &&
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
      const retired = retiredEffort(file, "agent", entry.value);
      if (Option.isSome(retired)) {
        problems.push(retired.value);
        continue;
      }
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
      const loop = checked.pipe(
        Result.getSuccess,
        Option.flatMap(({ loop }) => loop),
      );
      const found = [
        ...(Result.isFailure(checked) ? [checked.failure] : checked.success.problems),
        ...(Result.isSuccess(config)
          ? Option.toArray(loopProjectProblem(config.success, LoopName.make(entry.key.identifier)))
          : []),
      ];
      if (Arr.isArrayNonEmpty(found))
        invalidLoops.push(invalidLoop(parser, entry, declared, found));
      else loops.push(...Option.toArray(loop));
    }
    const toleratedRefusals: Array<BrainRefusal> = [];
    if (Result.isSuccess(config)) {
      const { tolerated, rejected } = storedBrainRefusals(config.success, agents, [
        ...loops,
        ...[...quarantined, ...invalidLoops.map(({ loop }) => loop.entity)].flatMap((entity) =>
          Option.toArray(storedLoopTargets(entity)),
        ),
      ]);
      toleratedRefusals.push(...tolerated);
      problems.push(
        ...rejected.map(({ problem }) => problem),
        ...supervisorAdmissionProblems(config.success),
      );
    }
    if (Arr.isArrayNonEmpty(problems))
      return yield* ConfigurationInvalid.make({
        problems: [
          ...problems,
          ...[...refusedEntries, ...invalidRules, ...invalidLoops].flatMap(
            (invalid) => invalid.problems,
          ),
        ],
      });
    if (Result.isFailure(config))
      return yield* ConfigurationInvalid.make({ problems: [config.failure] });

    const instance = LoadedInstance.make({
      config: config.success,
      agents,
      loops,
      invalidAgents: [],
      quarantinedLoops: invalidLoops.map(({ loop }) => loop),
      quarantinedRules: invalidRules.map(({ rule }) => rule),
      warnings: yield* configurationWarnings(parser, config.success, loops),
    });
    return { instance, toleratedRefusals, invalidLoops, invalidRules, refusedEntries };
  });

/**
 * Validates the complete `entities` candidate with `parser`, including schemas, CEL, and
 * references. Returns a loaded snapshot or `ConfigurationInvalid` with collected diagnostics;
 * performs no storage writes. The `quarantined` loops aren't in `entities` and aren't validated;
 * their worker targets still limit the workers that must admit their agents. Keeps an entry that its
 * plugin refuses as written, unless the plugin ships with the server: only `commit`, which knows
 * what a save writes, refuses it.
 */
export const validateConfiguration = (
  parser: ConfigParser["Service"],
  entities: ReadonlyArray<ConfigurationEntity>,
  // Stryker disable next-line ArrayDeclaration: Validation ignores an entry without loop targets.
  quarantined: ReadonlyArray<ConfigurationEntity> = [],
): Effect.Effect<LoadedInstance, ConfigurationInvalid> =>
  validateStoredConfiguration(parser, entities, quarantined).pipe(
    Effect.flatMap(({ instance, invalidLoops, invalidRules }) => {
      const problems = [...invalidRules, ...invalidLoops].flatMap((invalid) => invalid.problems);
      return Arr.isArrayNonEmpty(problems)
        ? Effect.fail(ConfigurationInvalid.make({ problems }))
        : Effect.succeed(instance);
    }),
  );

/**
 * Returns the problems of the quarantined loops of `instance` for which a save is refused: every
 * problem that the save can find in a loop that it writes or that ran before it, and the targets
 * that it takes away from a loop that was already quarantined.
 */
const quarantineProblems = (
  parser: ConfigParser["Service"],
  current: Configuration,
  instance: LoadedInstance,
  invalidLoops: ReadonlyArray<InvalidLoop>,
  written: ReadonlySet<string>,
): ReadonlyArray<ConfigFileError> => {
  const invalid = new Map(
    invalidLoops.map(({ loop, problems }) => [loop.entity.key.key, problems] as const),
  );
  const references = referenceIndex(instance.config, instance.agents);
  const before = Option.map(current.instance, ({ config, agents }) =>
    referenceIndex(config, agents),
  );
  const quarantined = new Set(
    Option.match(current.instance, { onNone: () => [], onSome: quarantinedStoredLoops }).map(
      ({ entity }) => entity.key.key,
    ),
  );
  return quarantinedStoredLoops(instance).flatMap((loop) => {
    const { key } = loop.entity.key;
    if (written.has(key)) return invalid.get(key) ?? unloadedLoopProblems(parser, instance, loop);
    const problems = quarantined.has(key) ? undefined : invalid.get(key);
    if (problems !== undefined) return problems;
    return Option.toArray(
      Option.flatMap(before, (known) =>
        brokenStoredLoopTargets(loop.file, loop.entity, known, references),
      ),
    );
  });
};

/**
 * Returns the problems of the quarantined rules of `instance` for which a save is refused: those of
 * a rule that it writes or that ran before it. A written rule whose plugin isn't loaded is kept if
 * the configuration has an entry for the plugin, or if the plugin ships with the server.
 */
const ruleProblems = (
  parser: ConfigParser["Service"],
  current: Configuration,
  { config }: LoadedInstance,
  invalidRules: ReadonlyArray<InvalidRule>,
  written: ReadonlySet<string>,
): ReadonlyArray<ConfigFileError> => {
  const declared = new Set<string>(Object.keys(config.plugins));
  const quarantined = new Set(
    Option.match(current.instance, {
      onNone: () => [],
      onSome: ({ quarantinedRules }) => quarantinedRules,
    }).map(({ entity }) => entity.key.key),
  );
  return invalidRules.flatMap(({ rule: { entity }, problems, withoutPlugin }) => {
    const { key } = entity.key;
    if (!written.has(key)) return quarantined.has(key) ? [] : problems;
    return Option.isSome(parser.unloadedStream(InstancePath.make(key), entity.value, declared))
      ? withoutPlugin
      : problems;
  });
};

const isResumedRule = Schema.is(Schema.Struct({ paused: Schema.Literal(false) }));

/**
 * Validates and applies changes without storage or clock access.
 * Rejects a mismatched revision with `StaleRevision`. Invalid before values, positions,
 * schemas, expressions, or references fail with `ConfigurationInvalid`, as do exe.dev workers,
 * agents whose model their harness rejects, and schedule loops that set `repository` and match
 * multiple repositories. A changed loop whose plugin isn't loaded is checked without the rules of
 * its stream, and so is a changed supervisor rule. A loop that was already quarantined stops only a
 * save that removes its agent or workers. A rule that was already quarantined, or a plugin entry that
 * the plugin already refused, stops only a save that writes it.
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
    Effect.flatMap(({ committed, toleratedRefusals, ...validated }) => {
      const problems = Option.match(committed.configuration.instance, {
        onNone: () => [],
        onSome: (instance) => {
          const { config, loops } = instance;
          const written = new Set(changes.map(({ key }) => key.key));
          const errors = [
            ...validated.refusedEntries.flatMap(({ key, problems }) =>
              written.has(key) ? problems : [],
            ),
            ...ruleProblems(parser, current, instance, validated.invalidRules, written),
            ...quarantineProblems(parser, current, instance, validated.invalidLoops, written),
            ...config.workers
              .filter(({ kind }) => kind === "exe.dev")
              .map(({ name }) => problem(`worker:${name}`, exeDevWorkerRefusal(name))),
            ...toleratedRefusals.map(({ problem }) => problem),
          ];
          for (const { key, before, after } of committed.revision.changes) {
            if (key.kind === "rule" && Option.isNone(before) && Option.exists(after, isResumedRule))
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
 * rejects, quarantines the loops and supervisor rules that validation rejects, keeps an entry that
 * its plugin refuses if the plugin doesn't ship with the server, skips changes of the instance
 * labels of earlier versions, and moves `settings.poll_interval` and `webhooks` to the `github`
 * plugin's entry. Use it for revisions that the store already accepted, such as those stored before
 * the store refused exe.dev workers.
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
    readonly invalidLoops: ReadonlyArray<InvalidLoop>;
    readonly invalidRules: ReadonlyArray<InvalidRule>;
    readonly refusedEntries: ReadonlyArray<RefusedEntry>;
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
    const before = Option.match(current.instance, { onNone: () => [], onSome: storedEntities });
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
    // Validation quarantines a stored loop again if it still rejects it. A changed loop on a stream
    // of a declared or bundled plugin that isn't loaded stays out of validation, and so does a loop
    // that a lower depth limit quarantines.
    const declared = declaredPluginNames(entities.values());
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
    const kept = [...exceeded, ...unregistered];
    for (const { entity } of kept) entities.delete(entity.key.key);
    const validated = yield* validateStoredConfiguration(
      parser,
      [...[...entities.values()].filter(({ key }) => key.kind !== "worker"), ...ordered],
      kept.map(({ entity }) => entity),
    );
    const instance = LoadedInstance.make({
      ...validated.instance,
      quarantinedLoops: [...kept, ...validated.instance.quarantinedLoops],
    });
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
    return {
      committed: {
        configuration: Configuration.make({ number, instance: Option.some(instance) }),
        revision: ConfigurationRevision.make({
          ...metadata,
          number,
          changes: configurationDiff(before, storedEntities(instance)),
        }),
      },
      toleratedRefusals: validated.toleratedRefusals,
      invalidLoops: validated.invalidLoops,
      invalidRules: validated.invalidRules,
      refusedEntries: validated.refusedEntries,
    };
  });
