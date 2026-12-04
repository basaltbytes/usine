import { brainAdmissionProblems, supervisorAdmissionProblems } from "../instance/admission.ts";
import { Array as Arr, Effect, Equal, Option, Result, Schema } from "effect";
import { exeDevWorkerRefusal, type UsineConfig } from "../factory.ts";
import { AgentFile } from "../agent.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import { LoadedInstance } from "../instance/instance.ts";
import { referenceIndex } from "../instance/references.ts";
import { LoopFile } from "../loop.ts";
import { type ConfigParser, formatAgent } from "../parser.ts";
import { writeYaml } from "../yaml/writer.ts";
import {
  AgentJson,
  configurationDiff,
  configurationEntities,
  quarantinedEntities,
} from "./entities.ts";
import { withoutRemovedKeys } from "./upgrade.ts";
import {
  Configuration,
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationInvalid,
  ConfigurationRevision,
  ConfigurationRevisionNumber,
  StaleRevision,
} from "./model.ts";

const problem = (file: string, message: string) =>
  ConfigFileError.make({
    file: InstancePath.make(file),
    stage: "schema",
    expression: Option.none(),
    message,
  });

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
 * Validates the complete `entities` candidate with `parser`, including schemas, CEL, and
 * references. Returns a loaded snapshot or `ConfigurationInvalid` with collected diagnostics;
 * performs no storage writes.
 */
export const validateConfiguration = (
  parser: ConfigParser["Service"],
  entities: ReadonlyArray<ConfigurationEntity>,
): Effect.Effect<LoadedInstance, ConfigurationInvalid> =>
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
    const config = yield* parser
      .parseUsineYaml(
        InstancePath.make("usine.yaml"),
        writeYaml({
          ...settingsFields,
          workers: values("worker"),
          repos: values("repository"),
          labels: values("label"),
          projects: values("project"),
          bindings: values("binding"),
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
            group === "bindings"
              ? "binding"
              : group === "projects"
                ? "project"
                : group === "workers"
                  ? "worker"
                  : group === "repos"
                    ? "repository"
                    : group === "labels"
                      ? "label"
                      : "settings";
          const entity =
            kind === "settings"
              ? settings
              : entities
                  .filter(({ key }) => key.kind === kind)
                  .find((_, position) => position === index);
          problems.push(
            ConfigFileError.make({
              ...error,
              file: InstancePath.make(entity?.key.key ?? "settings:instance"),
              message: detail.message,
              details: [{ ...detail, path: kind === "settings" ? detail.path : path }],
            }),
          );
        }
    }

    for (const entry of entities.filter(({ key }) => key.kind === "project")) {
      const value = Schema.decodeUnknownResult(Schema.Struct({ id: Schema.String }))(entry.value);
      if (Result.isSuccess(value) && value.success.id !== entry.key.identifier)
        problems.push(problem(entry.key.key, "Project identifier does not match its id"));
    }
    const agents: Array<AgentFile> = [];
    const loops: Array<LoopFile> = [];
    for (const entry of entities) {
      const { kind, identifier } = entry.key;
      if (kind !== "settings" && kind !== "loop" && kind !== "project") {
        const named = Schema.decodeUnknownResult(Schema.Struct({ name: Schema.NonEmptyString }))(
          entry.value,
        );
        if (Result.isSuccess(named) && named.success.name !== identifier) {
          problems.push(problem(entry.key.key, "Entity identifier does not match its name"));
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
    if (Result.isSuccess(config))
      problems.push(
        ...brainAdmissionProblems(config.success, agents),
        ...supervisorAdmissionProblems(config.success),
      );
    const references = Result.isSuccess(config)
      ? Option.some(referenceIndex(config.success, agents))
      : Option.none();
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
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });
    if (Result.isFailure(config))
      return yield* ConfigurationInvalid.make({ problems: [config.failure] });
    if (config.success.version === 2) {
      for (const loop of loops) {
        if (!config.success.projects.some(({ id }) => loop.name.startsWith(`${id}/`)))
          problems.push(
            problem(
              `loop:${loop.name}`,
              "Expected a loop identifier in an existing project: project/loop",
            ),
          );
      }
    }
    if (Arr.isArrayNonEmpty(problems)) return yield* ConfigurationInvalid.make({ problems });

    return LoadedInstance.make({
      config: config.success,
      agents,
      loops,
      invalidAgents: [],
      quarantinedLoops: [],
      warnings: yield* configurationWarnings(parser, config.success, loops),
    });
  });

/**
 * Validates and applies changes without storage or clock access (ADR 0031).
 * Rejects a mismatched revision with `StaleRevision`; invalid before values, positions,
 * schemas, expressions, or references, and exe.dev workers, fail with `ConfigurationInvalid`.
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
  metadata: Pick<ConfigurationRevision, "actor" | "time" | "message">,
) =>
  replay(parser, current, expected, changes, metadata).pipe(
    Effect.flatMap((result) => {
      const problems = Option.match(result.configuration.instance, {
        onNone: () => [],
        onSome: ({ config }) =>
          config.workers
            .filter(({ kind }) => kind === "exe.dev")
            .map(({ name }) => problem(`worker:${name}`, exeDevWorkerRefusal(name))),
      });
      return Arr.isArrayNonEmpty(problems)
        ? Effect.fail(ConfigurationInvalid.make({ problems }))
        : Effect.succeed(result);
    }),
  );

/**
 * Applies changes like `commit`, but accepts exe.dev workers. Use it for revisions that the store
 * already accepted, such as those stored before the store refused exe.dev workers.
 */
export const replay = (
  parser: ConfigParser["Service"],
  current: Configuration,
  expected: ConfigurationRevisionNumber,
  changes: ReadonlyArray<ConfigurationChange>,
  metadata: Pick<ConfigurationRevision, "actor" | "time" | "message">,
): Effect.Effect<
  {
    readonly configuration: Configuration;
    readonly revision: ConfigurationRevision;
  },
  StaleRevision | ConfigurationInvalid
> =>
  Effect.gen(function* () {
    if (current.number !== expected)
      return yield* StaleRevision.make({ expected, actual: current.number });
    // A quarantined stored loop is part of the current configuration: a change replaces it.
    const quarantined = Option.match(current.instance, {
      onNone: () => [],
      onSome: quarantinedEntities,
    });
    const before = [
      ...Option.match(current.instance, { onNone: () => [], onSome: configurationEntities }),
      ...quarantined,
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
    // The quarantined loops that no change replaces stay quarantined and out of validation.
    const kept = quarantined.filter(({ key }) => !seen.has(key.key));
    const keptKeys = new Set(kept.map(({ key }) => key.key));
    const keptNames = new Set<string>(kept.map(({ key }) => key.identifier));
    const validated = yield* validateConfiguration(parser, [
      ...[...entities.values()].filter(
        ({ key }) => key.kind !== "worker" && !keptKeys.has(key.key),
      ),
      ...ordered,
    ]);
    const instance = LoadedInstance.make({
      ...validated,
      quarantinedLoops: Option.match(current.instance, {
        onNone: () => [],
        onSome: ({ quarantinedLoops }) =>
          quarantinedLoops.filter(({ stored }) =>
            Option.match(stored, {
              onNone: () => true,
              onSome: ({ name }) => keptNames.has(name),
            }),
          ),
      }),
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
    const canonicalEntities = configurationEntities(instance);
    return {
      configuration: Configuration.make({ number, instance: Option.some(instance) }),
      revision: ConfigurationRevision.make({
        ...metadata,
        number,
        changes: configurationDiff(before, [...canonicalEntities, ...kept]),
      }),
    };
  });
