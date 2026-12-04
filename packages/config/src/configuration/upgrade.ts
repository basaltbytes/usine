import { canonicalLabelName } from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { Option, Schema } from "effect";
import { ConfigFileError, InstancePath } from "../file.ts";
import type { LoadedInstance } from "../instance/instance.ts";
import { QuarantinedStoredLoop, loopPath } from "../loop.ts";
import { REMOVED_KEYS, retiredLoopKeys, withoutEmptyOutcomeLabels } from "../parser.ts";
import { loopProject, repositoryProject } from "../project/operations.ts";
import { labelIdentifier } from "./entities.ts";
import {
  ConfigurationChange,
  type ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  type ConfigurationEntityKind,
} from "./model.ts";

/** A stored entity value changed to satisfy the current configuration rules. */
export interface StoredUpgrade {
  /** The change from the stored value to the upgraded value. */
  readonly change: ConfigurationChange;
  /** The keys removed from an agent, a loop, or the settings. */
  readonly removed: ReadonlyArray<string>;
}

/** The stored entities that validation reads and the loops it quarantines instead. */
export interface RetiredLoops {
  /** Every entity except the quarantined loops. */
  readonly kept: ReadonlyArray<ConfigurationEntity>;
  /**
   * The loops that an earlier version stored with keys that usine no longer reads, or with a CI
   * policy and no `labels.on_green`.
   */
  readonly quarantined: ReadonlyArray<QuarantinedStoredLoop>;
}

/** The validation message of a stored item loop with a CI policy and no `labels.on_green`. */
export const CI_WITHOUT_GREEN_LABELS_MESSAGE =
  "A loop with a CI policy must declare labels.on_green, the labels to change when CI passes. Add on_green: {} to change none";

const jsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

/** Returns the value of the stored `Option` field `key` of `fields`, or `None`. */
const storedOption = (fields: Schema.JsonObject, key: string) =>
  Option.flatMap(jsonObject(fields[key]), (option) =>
    option._tag === "Some" ? Option.some(option.value ?? null) : Option.none(),
  );

/**
 * Returns the problem of a stored item loop with a CI policy and no `labels.on_green`, which
 * earlier versions didn't require, or `None`.
 */
const ciWithoutGreenLabels = (
  file: InstancePath,
  value: Schema.Json,
): Option.Option<ConfigFileError> => {
  const fields = jsonObject(value);
  if (Option.isNone(fields)) return Option.none();
  const trigger = jsonObject(fields.value.trigger);
  const schedule = Option.exists(trigger, ({ on }) => on === "schedule");
  const declared = Option.exists(
    Option.flatMap(storedOption(fields.value, "labels"), jsonObject),
    (labels) => Object.hasOwn(labels, "onGreen"),
  );
  return schedule || declared || Option.isNone(storedOption(fields.value, "ci"))
    ? Option.none()
    : Option.some(
        ConfigFileError.make({
          file,
          stage: "schema",
          expression: Option.none(),
          message: CI_WITHOUT_GREEN_LABELS_MESSAGE,
          details: [{ path: ["labels", "onGreen"], message: CI_WITHOUT_GREEN_LABELS_MESSAGE }],
        }),
      );
};

/**
 * Separates the stored loops that validation rejects since an upgrade from the other entities: a
 * loop that still declares `outcomeLabels` or `onGreen` in its `ci` settings, or an item loop with
 * a CI policy and no `labels.onGreen`. The store quarantines such a loop and runs the others until
 * the operator rewrites it. The quarantined loop keeps its stored value, which the operator reads
 * and replaces as a change of that loop.
 */
export const retiredLoops = (entities: ReadonlyArray<ConfigurationEntity>): RetiredLoops => {
  const kept: Array<ConfigurationEntity> = [];
  const quarantined: Array<QuarantinedStoredLoop> = [];
  for (const entity of entities) {
    const file = loopPath(LoopName.make(entity.key.identifier));
    const retired =
      entity.key.kind === "loop"
        ? Option.orElse(retiredLoopKeys(file, entity.value, "stored"), () =>
            ciWithoutGreenLabels(file, entity.value),
          )
        : Option.none();
    if (Option.isSome(retired))
      quarantined.push(QuarantinedStoredLoop.make({ file, error: retired.value, entity }));
    else kept.push(entity);
  }
  return { kept, quarantined };
};

const omit = (fields: Schema.JsonObject, keys: ReadonlyArray<string>): Schema.JsonObject =>
  Object.fromEntries(Object.entries(fields).filter(([field]) => !keys.includes(field)));

/** The keys of a stored agent value that earlier versions wrote for `REMOVED_KEYS`. */
const REMOVED_AGENT_KEYS = ["coordinator", "parentModel", "parentEffort"] as const;

/**
 * Returns `value` without the keys that usine ignores, with the keys removed: an
 * agent's `coordinator`, `parentModel`, and `parentEffort`, a loop's empty `outcomeLabels`, or
 * `REMOVED_KEYS` in the settings block. Returns `None` if the value has none of them.
 */
const removeKeys = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
): Option.Option<{
  readonly value: Schema.JsonObject;
  readonly removed: ReadonlyArray<string>;
}> => {
  const fields = jsonObject(value);
  if (Option.isNone(fields)) return Option.none();
  if (kind === "agent") {
    const removed = REMOVED_AGENT_KEYS.filter((key) => Object.hasOwn(fields.value, key));
    return removed.length === 0
      ? Option.none()
      : Option.some({ value: omit(fields.value, removed), removed });
  }
  if (kind === "loop")
    return Option.map(withoutEmptyOutcomeLabels(fields.value, "stored"), (upgraded) => ({
      value: upgraded,
      removed: ["outcomeLabels"],
    }));
  if (kind !== "settings") return Option.none();
  const settings = jsonObject(fields.value.settings);
  if (Option.isNone(settings)) return Option.none();
  const removed = REMOVED_KEYS.filter((key) => Object.hasOwn(settings.value, key));
  return removed.length === 0
    ? Option.none()
    : Option.some({ value: { ...fields.value, settings: omit(settings.value, removed) }, removed });
};

/** Returns a stored `value` of an entity of `kind` without the keys that usine ignores. */
export const withoutRemovedKeys = (
  kind: ConfigurationEntityKind,
  value: Schema.Json,
): Schema.Json =>
  Option.match(removeKeys(kind, value), {
    onNone: () => value,
    onSome: (upgraded) => upgraded.value,
  });

/**
 * Returns the upgrades for stored agent and settings values that still have the coordinator,
 * parent model, or parent effort keys of earlier versions, and for stored loops that still have
 * the empty `outcomeLabels` that earlier versions wrote.
 */
export const removedKeyUpgrades = (
  entities: ReadonlyArray<ConfigurationEntity>,
): ReadonlyArray<StoredUpgrade> =>
  entities.flatMap((entity) =>
    Option.match(removeKeys(entity.key.kind, entity.value), {
      onNone: () => [],
      onSome: ({ value, removed }) => [
        {
          change: ConfigurationChange.make({
            key: entity.key,
            before: Option.some(entity.value),
            after: Option.some(value),
          }),
          removed,
        },
      ],
    }),
  );

/** Returns the message of the revision that records `upgrades`. */
export const upgradeMessage = (upgrades: ReadonlyArray<StoredUpgrade>): string => {
  const removed = [
    ...(upgrades.some(({ change }) => change.key.kind !== "loop")
      ? ["coordinator", "parent_model", "parent_effort"]
      : []),
    ...(upgrades.some(({ change }) => change.key.kind === "loop") ? ["empty outcome_labels"] : []),
  ];
  const listed =
    removed.length <= 2
      ? removed.join(" and ")
      : `${removed.slice(0, -1).join(", ")}, and ${removed.at(-1)}`;
  return `Removed ${listed}, which usine ignores`;
};

/**
 * Returns whether `value` under `key` is a label that an earlier version stored for the whole
 * instance: a `label` entity whose identifier is its label name. The identifier of a project's
 * label also names the project.
 */
export const isInstanceLabel = (key: ConfigurationEntityKey, value: Schema.Json): boolean =>
  key.kind === "label" && Option.exists(jsonObject(value), ({ name }) => name === key.identifier);

/** Returns whether `change` adds, edits, or removes an instance label of an earlier version. */
export const isInstanceLabelChange = ({ key, before, after }: ConfigurationChange): boolean =>
  Option.exists(
    Option.orElse(after, () => before),
    (value) => isInstanceLabel(key, value),
  );

/** The move of the instance labels of an earlier version into projects. */
export interface ProjectLabelUpgrade {
  /** The removal of each instance label and the addition of each copy in a project. */
  readonly changes: ReadonlyArray<ConfigurationChange>;
  /** Each instance label with the projects that it's copied into. */
  readonly moved: ReadonlyArray<{
    readonly label: string;
    readonly projects: ReadonlyArray<string>;
  }>;
  /** The instance labels removed without a copy, because the instance has no project. */
  readonly dropped: ReadonlyArray<string>;
}

/**
 * Returns the upgrade that moves the instance `labels` of an earlier version into the projects of
 * `instance`, which is the stored configuration validated without them. A label is copied into
 * each project whose lanes or loops use it, as the undeclared-label warnings of `instance` report,
 * and a label that no project uses into every project. A project that already declares the name
 * gets no copy. Without projects, the labels are removed.
 */
export const projectLabelUpgrade = (
  labels: ReadonlyArray<ConfigurationEntity>,
  instance: LoadedInstance,
): ProjectLabelUpgrade => {
  const { config } = instance;
  const users = new Map<string, Set<string>>();
  for (const warning of instance.warnings) {
    const project =
      warning._tag === "UndeclaredLaneLabelWarning"
        ? repositoryProject(config, warning.repository)
        : loopProject(config, warning.loop);
    if (Option.isNone(project)) continue;
    const name = canonicalLabelName(warning.label);
    users.set(name, (users.get(name) ?? new Set()).add(project.value.id));
  }
  const changes: Array<ConfigurationChange> = [];
  const moved: Array<ProjectLabelUpgrade["moved"][number]> = [];
  const dropped: Array<string> = [];
  for (const label of labels) {
    const name = label.key.identifier;
    changes.push(
      ConfigurationChange.make({
        key: label.key,
        before: Option.some(label.value),
        after: Option.none(),
      }),
    );
    const used = users.get(canonicalLabelName(name));
    const projects = config.projects
      .filter(({ id }) => used === undefined || used.has(id))
      .filter(
        (project) =>
          !project.labels.some(
            (declared) => canonicalLabelName(declared.name) === canonicalLabelName(name),
          ),
      )
      .map(({ id }) => id);
    if (config.projects.length === 0) dropped.push(name);
    else moved.push({ label: name, projects });
    for (const project of projects)
      changes.push(
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "label",
            identifier: ConfigurationEntityId.make(labelIdentifier(project, name)),
          }),
          before: Option.none(),
          after: Option.some(label.value),
        }),
      );
  }
  return { changes, moved, dropped };
};

/** Returns the message of the revision that records `upgrade`. */
export const projectLabelMessage = ({ moved }: ProjectLabelUpgrade): string =>
  moved.length === 0
    ? "Removed the declared labels: a label belongs to a project, and this instance has none"
    : "Moved each declared label into the projects that use it, or into every project when none does";
