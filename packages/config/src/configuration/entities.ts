import { GitHubLabelName } from "@usine/core/label";
import { ProjectId } from "@usine/core/project";
import { Equal, Option, Schema } from "effect";
import { AgentFile } from "../agent.ts";
import { UsineConfig } from "../factory.ts";
import type { LoadedInstance } from "../instance/instance.ts";
import { LoopFile, type QuarantinedStoredLoop } from "../loop.ts";
import type { QuarantinedRule } from "../rule.ts";
import {
  ConfigurationChange,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
} from "./model.ts";

export const AgentJson = Schema.toCodecJson(AgentFile);
export const LoopJson = Schema.toCodecJson(LoopFile);

const entity = (kind: ConfigurationEntityKind, identifier: string, value: Schema.Json) =>
  ConfigurationEntity.make({
    key: ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) }),
    value,
  });

/** Returns the identifier of the `label` entity of the label `name` that `project` declares. */
export const labelIdentifier = (project: ProjectId, name: GitHubLabelName): ConfigurationEntityId =>
  ConfigurationEntityId.make(`${project}/${name}`);

/**
 * Encodes `instance` as configuration entities with defaults applied. Worker order preserves
 * scheduling preference; settings use the singleton identifier `instance`. A project's labels are
 * `label` entities named `project/label`, and its `project` entity has no `labels`. Each plugin's
 * entry is a `plugin` entity named after the plugin, with its settings beside `package` and
 * `secrets`.
 */
export const configurationEntities = (
  instance: LoadedInstance,
): ReadonlyArray<ConfigurationEntity> => {
  // The value is already validated.
  // @effect-diagnostics-next-line schemaSync:off
  const { workers, repos, projects, bindings, rules, plugins, ...settings } = Schema.encodeSync(
    UsineConfig,
  )(instance.config);
  return [
    entity("settings", "instance", settings),
    ...Object.entries(plugins ?? {}).map(([name, value]) => entity("plugin", name, value)),
    // Stryker disable next-line ArrayDeclaration: Encoding always includes the defaulted rules array, even for legacy instances.
    ...(rules ?? []).map((value) => entity("rule", value.name, value)),
    ...(bindings ?? []).map((value) => entity("binding", value.name, value)),
    ...(workers ?? []).map((value) => entity("worker", value.name, value)),
    ...repos.map(({ lanes, ...value }) =>
      entity(
        "repository",
        value.name,
        instance.config.version === 1 ? { ...value, lanes: lanes ?? [] } : value,
      ),
    ),
    ...(projects ?? []).map(({ labels: _labels, ...value }) => entity("project", value.id, value)),
    ...(projects ?? []).flatMap(({ id, labels }) =>
      (labels ?? []).map((value) =>
        // The value is already validated.
        entity(
          "label",
          labelIdentifier(ProjectId.make(id), GitHubLabelName.make(value.name)),
          value,
        ),
      ),
    ),
    ...instance.agents.map((value) =>
      // The value is already validated.
      // @effect-diagnostics-next-line schemaSync:off
      entity("agent", value.name, Schema.encodeSync(AgentJson)(value)),
    ),
    ...instance.loops.map((value) =>
      // The value is already validated.
      // @effect-diagnostics-next-line schemaSync:off
      entity("loop", value.name, Schema.encodeSync(LoopJson)(value)),
    ),
  ];
};

/** Returns the names of the plugins that `entities` has an entry for. */
export const declaredPluginNames = (entities: Iterable<ConfigurationEntity>): ReadonlySet<string> =>
  new Set(
    Array.from(entities)
      .filter(({ key }) => key.kind === "plugin")
      .map(({ key }) => key.identifier),
  );

/** Returns the stored loops that the configuration store quarantined in `instance`. */
export const quarantinedStoredLoops = (
  instance: LoadedInstance,
): ReadonlyArray<QuarantinedStoredLoop> =>
  instance.quarantinedLoops.filter(
    (loop): loop is QuarantinedStoredLoop => loop._tag === "QuarantinedStoredLoop",
  );

/** Returns the stored loops and supervisor rules that the store quarantined in `instance`. */
export const quarantinedEntities = (
  instance: LoadedInstance,
): ReadonlyArray<QuarantinedStoredLoop | QuarantinedRule> => [
  ...quarantinedStoredLoops(instance),
  ...instance.quarantinedRules,
];

/**
 * Returns the entities that the store keeps for `instance`: the loaded entities and the stored
 * values of its quarantined loops and rules.
 */
export const storedEntities = (instance: LoadedInstance): ReadonlyArray<ConfigurationEntity> => [
  ...configurationEntities(instance),
  ...quarantinedEntities(instance).map(({ entity }) => entity),
];

/**
 * Returns changes from `before` to `after`, comparing values and the relative order of retained
 * workers. Other entity order changes are ignored; worker positions are zero-based among workers
 * in `after`.
 */
export const configurationDiff = (
  before: ReadonlyArray<ConfigurationEntity>,
  after: ReadonlyArray<ConfigurationEntity>,
): ReadonlyArray<ConfigurationChange> => {
  const previous = new Map(before.map((entry) => [entry.key.key, entry]));
  const next = new Set(after.map(({ key }) => key.key));
  const previousOrder = new Map(
    before
      .filter(({ key }) => key.kind === "worker" && next.has(key.key))
      .map(({ key }, index) => [key.key, index]),
  );
  const nextOrder = new Map(
    after
      .filter(({ key }) => key.kind === "worker" && previous.has(key.key))
      .map(({ key }, index) => [key.key, index]),
  );
  const removed = before
    .filter(({ key }) => !next.has(key.key))
    .map(({ key, value }) =>
      ConfigurationChange.make({ key, before: Option.some(value), after: Option.none() }),
    );
  let workerPosition = 0;
  const changed = after.flatMap((entry) => {
    const position = entry.key.kind === "worker" ? workerPosition++ : undefined;
    const old = previous.get(entry.key.key);
    const moved =
      position !== undefined &&
      (old === undefined || previousOrder.get(entry.key.key) !== nextOrder.get(entry.key.key));
    if (!moved && Equal.equals(old?.value, entry.value)) return [];
    const change = {
      key: entry.key,
      before: Option.fromUndefinedOr(old?.value),
      after: Option.some(entry.value),
    };
    return [ConfigurationChange.make(moved ? { ...change, position } : change)];
  });
  return [...removed, ...changed];
};

/**
 * Returns the loop keys that the short loop name of `key` can name in `entities`: each loop whose
 * name it is, or, when no loop has it, that loop in each project. Returns `key` alone for a key
 * that isn't a short loop name.
 */
export const loopKeyCandidates = (
  entities: ReadonlyArray<ConfigurationEntity>,
  key: ConfigurationEntityKey,
): ReadonlyArray<ConfigurationEntityKey> => {
  if (key.kind !== "loop" || key.identifier.includes("/")) return [key];
  const matches = entities.filter(
    (entry) =>
      entry.key.kind === "loop" &&
      (entry.key.identifier === key.identifier ||
        entry.key.identifier.endsWith(`/${key.identifier}`)),
  );
  if (matches.length > 0) return matches.map((entry) => entry.key);
  return entities
    .filter((entry) => entry.key.kind === "project")
    .map((project) =>
      ConfigurationEntityKey.make({
        kind: "loop",
        identifier: ConfigurationEntityId.make(`${project.key.identifier}/${key.identifier}`),
      }),
    );
};

/**
 * Resolves `key` against `entities`. A unique short loop name becomes qualified; a new short name
 * needs exactly one project, or stays unqualified with no projects. Returns `None` for ambiguity
 * and leaves other keys unchanged.
 */
export const resolveConfigurationEntityKey = (
  entities: ReadonlyArray<ConfigurationEntity>,
  key: ConfigurationEntityKey,
): Option.Option<ConfigurationEntityKey> => {
  const candidates = loopKeyCandidates(entities, key);
  if (candidates.length === 0) return Option.some(key);
  return candidates.length === 1 ? Option.fromUndefinedOr(candidates[0]) : Option.none();
};

/**
 * Replaces a loop JSON object's short `name` with `key.identifier` when they match. Returns other
 * entity values and mismatched names unchanged.
 */
export const qualifyLoopValue = (key: ConfigurationEntityKey, value: Schema.Json): Schema.Json => {
  if (key.kind !== "loop") return value;
  return Option.match(Schema.decodeUnknownOption(Schema.JsonObject)(value), {
    onNone: () => value,
    onSome: (fields) =>
      fields.name === key.identifier.split("/").at(-1)
        ? { ...fields, name: key.identifier }
        : value,
  });
};
