import { Effort } from "@usine/core/agent/brain";
import { isFactoryStream } from "@usine/core/factory-event";
import { canonicalLabelName, GitHubLabelName } from "@usine/core/label";
import type { ProjectId } from "@usine/core/project";
import { LoopName } from "@usine/core/loop";
import { Option, Record, Schema } from "effect";
import { effortToOptions } from "../brain-form.ts";
import { ConfigFileError, InstancePath } from "../file.ts";
import type { LoadedInstance } from "../instance/instance.ts";
import { LoopFile, QuarantinedStoredLoop, loopPath } from "../loop.ts";
import {
  type ConfigParser,
  REMOVED_KEYS,
  retiredLoopKeys,
  withoutEmptyOutcomeLabels,
} from "../parser.ts";
import { PluginEntryFromYaml } from "../plugin/plugin.ts";
import { loopProject, repositoryProject } from "../project/operations.ts";
import { declaredPluginNames, labelIdentifier } from "./entities.ts";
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
  /** The keys that usine ignores, removed from an agent, a loop, or the settings. */
  readonly removed: ReadonlyArray<string>;
  /** The keys moved from the settings to the `github` plugin's entry. */
  readonly moved: ReadonlyArray<string>;
}

/** The stored entities that validation reads and the loops it quarantines instead. */
export interface RetiredLoops {
  /** Every entity except the quarantined loops. */
  readonly kept: ReadonlyArray<ConfigurationEntity>;
  /**
   * The loops that an earlier version stored with keys that usine no longer reads, or with a CI
   * policy and no `labels.on_green`, and the loops on a stream that isn't registered.
   */
  readonly quarantined: ReadonlyArray<QuarantinedStoredLoop>;
}

/** The validation message of a stored item loop with a CI policy and no `labels.on_green`. */
export const CI_WITHOUT_GREEN_LABELS_MESSAGE =
  "A loop with a CI policy must declare labels.on_green, the labels to change when CI passes. Add on_green: {} to change none";

const jsonObject = Schema.decodeUnknownOption(Schema.JsonObject);
const decodePluginEntry = Schema.decodeUnknownOption(PluginEntryFromYaml);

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
  const declared = Option.exists(
    Option.flatMap(storedOption(fields.value, "labels"), jsonObject),
    (labels) => Object.hasOwn(labels, "onGreen"),
  );
  return declared || Option.isNone(storedOption(fields.value, "ci"))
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

export const depthQuarantine = (entities: ReadonlyArray<ConfigurationEntity>) => {
  const raw = entities.find(({ key }) => key.kind === "settings")?.value;
  const limit = Schema.decodeUnknownOption(
    Schema.Struct({ settings: Schema.Struct({ max_factory_depth: Schema.Int }) }),
  )(raw).pipe(
    Option.map(({ settings }) => settings.max_factory_depth),
    Option.getOrElse(() => 5),
  );
  return (entity: ConfigurationEntity) => {
    if (entity.key.kind !== "loop") return Option.none<ConfigFileError>();
    const loop = Schema.decodeOption(Schema.toCodecJson(LoopFile))(entity.value);
    if (Option.isNone(loop) || !isFactoryStream(loop.value.trigger.on))
      return Option.none<ConfigFileError>();
    const depth = loop.value.trigger.settings.depth;
    if (!Schema.is(Schema.Int)(depth) || depth <= limit) return Option.none<ConfigFileError>();
    const message = `Expected trigger.depth at most settings.max_factory_depth (${limit})`;
    return Option.some(
      ConfigFileError.make({
        file: loopPath(loop.value.name),
        stage: "reference",
        message,
        expression: Option.none(),
        details: [{ path: ["trigger", "depth"], message }],
      }),
    );
  };
};
/**
 * Separates the stored loops that validation rejects since an upgrade from the other entities: a
 * loop that still declares `outcomeLabels` or `onGreen` in its `ci` settings, or an item loop with
 * a CI policy and no `labels.onGreen`, and a loop on a stream that `parser` doesn't know. The store
 * quarantines such a loop and runs the others until the operator rewrites it, or until its stream
 * is registered again. The quarantined loop keeps its stored value, which the operator reads and
 * replaces as a change of that loop.
 */
export const retiredLoops = (
  entities: ReadonlyArray<ConfigurationEntity>,
  parser: Pick<
    ConfigParser["Service"],
    "unloadedStream" | "unknownStream" | "invalidEffects" | "allowsLabelChanges"
  >,
): RetiredLoops => {
  const settings = Object.fromEntries(
    entities.flatMap(({ key, value }) =>
      key.kind === "plugin"
        ? Option.toArray(
            Option.map(decodePluginEntry(value), (entry) => [key.identifier, entry.settings]),
          )
        : [],
    ),
  );
  const tooDeep = depthQuarantine(entities);
  const declared = declaredPluginNames(entities);
  const kept: Array<ConfigurationEntity> = [];
  const quarantined: Array<QuarantinedStoredLoop> = [];
  for (const entity of entities) {
    const file = loopPath(LoopName.make(entity.key.identifier));
    const retired =
      entity.key.kind === "loop"
        ? retiredLoopKeys(file, entity.value, "stored").pipe(
            Option.orElse(() => tooDeep(entity)),
            Option.orElse(() => parser.unloadedStream(file, entity.value, declared)),
            Option.orElse(() => parser.unknownStream(file, entity.value)),
            Option.orElse(() =>
              Option.flatMap(
                Schema.decodeOption(Schema.toCodecJson(LoopFile))(entity.value),
                (loop) => parser.invalidEffects(file, loop, settings),
              ),
            ),
            Option.orElse(() =>
              parser.allowsLabelChanges(entity.value)
                ? ciWithoutGreenLabels(file, entity.value)
                : Option.none(),
            ),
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
 * the empty `outcomeLabels` that earlier versions wrote. A stored `settings.poll_interval` and a
 * top-level `webhooks` move to the `github` plugin's entry, with `settings.ci_poll_interval` set
 * to the same interval and the webhook secret mapped to `USINE_GITHUB_WEBHOOK_SECRET` in
 * `endpoint` mode.
 */
export const removedKeyUpgrades = (
  entities: ReadonlyArray<ConfigurationEntity>,
): ReadonlyArray<StoredUpgrade> => {
  const removed = entities.flatMap((entity) =>
    Option.match(removeKeys(entity.key.kind, entity.value), {
      onNone: () => [],
      onSome: ({ value, removed: keys }) => [
        {
          change: ConfigurationChange.make({
            key: entity.key,
            before: Option.some(entity.value),
            after: Option.some(value),
          }),
          removed: keys,
          moved: [],
        },
      ],
    }),
  );
  const settings = entities.find(({ key }) => key.kind === "settings");
  if (settings === undefined) return removed;
  const current = removed.find(({ change }) => change.key.kind === "settings");
  const value = Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(current?.change.after), (after) => after),
    () => settings.value,
  );
  const moved = movedGitHubSettings(value);
  if (Option.isNone(moved)) return removed;
  const github = ConfigurationEntityKey.make({
    kind: "plugin",
    identifier: ConfigurationEntityId.make("github"),
  });
  const stored = Option.fromUndefinedOr(entities.find(({ key }) => key.key === github.key));
  const entry = {
    ...Option.getOrElse(
      Option.flatMap(stored, ({ value: entryValue }) => jsonObject(entryValue)),
      (): Schema.JsonObject => ({}),
    ),
    ...moved.value.entry,
  };
  return [
    ...removed.filter(({ change }) => change.key.kind !== "settings"),
    {
      change: ConfigurationChange.make({
        key: settings.key,
        before: Option.some(settings.value),
        after: Option.some(moved.value.settings),
      }),
      removed: current?.removed ?? [],
      moved: moved.value.moved,
    },
    {
      change: ConfigurationChange.make({
        key: github,
        before: Option.map(stored, ({ value: entryValue }) => entryValue),
        after: Option.some(entry),
      }),
      removed: [],
      moved: [],
    },
  ];
};

/**
 * Returns the fields of the `github` entry that a stored `interval` and `webhooks` become, with
 * the webhook secret mapped to `USINE_GITHUB_WEBHOOK_SECRET` when `endpoint` holds.
 */
const movedEntryFields = (
  interval: Option.Option<Schema.Json>,
  webhooks: Option.Option<Schema.JsonObject>,
  endpoint: boolean,
): Schema.JsonObject => {
  const entry: Record<string, Schema.Json> = {};
  if (Option.isSome(interval)) entry.poll_interval = interval.value;
  if (Option.isSome(webhooks)) entry.webhooks = webhooks.value;
  if (endpoint) entry.secrets = { webhook_secret: "USINE_GITHUB_WEBHOOK_SECRET" };
  return entry;
};

/** The stored keys that moved to the `github` plugin's entry. */
const MOVED_KEYS = ["settings.poll_interval", "webhooks"] as const;

/**
 * Returns the settings value `value` without `settings.poll_interval` and the top-level
 * `webhooks`, with `settings.ci_poll_interval`, and the fields of the `github` plugin's entry
 * that they become; `None` when `value` has neither key.
 */
const movedGitHubSettings = (value: Schema.Json) =>
  Option.flatMap(jsonObject(value), (fields) => {
    const settings = Option.getOrElse(jsonObject(fields.settings), (): Schema.JsonObject => ({}));
    const interval = Option.fromUndefinedOr(settings.poll_interval);
    const webhooks = Option.flatMap(Option.fromUndefinedOr(fields.webhooks), jsonObject);
    if (Option.isNone(interval) && !Object.hasOwn(fields, "webhooks")) return Option.none();
    const { webhooks: _webhooks, ...rest } = fields;
    const { poll_interval: _interval, ...otherSettings } = settings;
    const endpoint = Option.exists(webhooks, ({ mode }) => mode === "endpoint");
    return Option.some({
      settings: {
        ...rest,
        settings: Option.match(interval, {
          onNone: () => otherSettings,
          onSome: (seconds) => ({ ...otherSettings, ci_poll_interval: seconds }),
        }),
      },
      entry: movedEntryFields(interval, webhooks, endpoint),
      moved: MOVED_KEYS.filter((key) =>
        key === "webhooks" ? Option.isSome(webhooks) : Option.isSome(interval),
      ),
    });
  });

/**
 * Whether `upgrade` moves `settings.poll_interval` or `webhooks` to the `github` plugin's entry.
 * The parser refuses both keys in their old places, so a store keeps no such value.
 */
export const movesGitHubSettings = ({ change, moved }: StoredUpgrade): boolean =>
  change.key.key === githubEntryKey.key || moved.length > 0;

const githubEntryKey = ConfigurationEntityKey.make({
  kind: "plugin",
  identifier: ConfigurationEntityId.make("github"),
});

/** Returns `value` without the keys that moved to the `github` plugin's entry. */
const withoutMovedKeys = (value: Schema.Json): Schema.Json =>
  Option.match(movedGitHubSettings(value), {
    onNone: () => value,
    onSome: ({ settings }) => settings,
  });

/** Returns the fields of the `github` entry that the moved keys of a settings value give. */
const movedEntry = (value: Option.Option<Schema.Json>): Schema.JsonObject =>
  Option.match(Option.flatMap(value, movedGitHubSettings), {
    onNone: () => ({}),
    onSome: ({ entry }) => entry,
  });

/**
 * Returns the `changes` of a revision stored before `settings.poll_interval` and `webhooks` moved,
 * as the current rules write them, so that a replay over `entities` accepts them: the settings
 * change loses the moved keys, and the `github` plugin's entry gains what they held. In the
 * revision that recorded the move, the entry's change starts from the entry that the replay
 * derived from the earlier revisions.
 */
export const withMovedGitHubSettings = (
  entities: ReadonlyArray<ConfigurationEntity>,
  changes: ReadonlyArray<ConfigurationChange>,
): ReadonlyArray<ConfigurationChange> => {
  const settings = changes.find(({ key }) => key.kind === "settings");
  if (settings === undefined) return changes;
  const previous = movedEntry(settings.before);
  const next = movedEntry(settings.after);
  if (Object.keys(previous).length === 0 && Object.keys(next).length === 0) return changes;
  const stored = Option.map(
    Option.fromUndefinedOr(entities.find(({ key }) => key.key === githubEntryKey.key)),
    ({ value }) => value,
  );
  const settingsChange = ConfigurationChange.make({
    ...settings,
    before: Option.map(settings.before, withoutMovedKeys),
    after: Option.map(settings.after, withoutMovedKeys),
  });
  const own = changes.find(({ key }) => key.key === githubEntryKey.key);
  if (own !== undefined)
    return changes.map((change) => {
      if (change === settings) return settingsChange;
      return change === own ? ConfigurationChange.make({ ...own, before: stored }) : change;
    });
  const entry = Option.getOrElse(Option.flatMap(stored, jsonObject), (): Schema.JsonObject => ({}));
  const kept = Object.fromEntries(
    Object.entries(entry).filter(([key]) => key !== "secrets" && !Object.hasOwn(previous, key)),
  );
  const secrets = Object.fromEntries(
    Object.entries(
      Option.getOrElse(jsonObject(entry.secrets), (): Schema.JsonObject => ({})),
    ).filter(([id]) => !Object.hasOwn(previous, "secrets") || id !== "webhook_secret"),
  );
  const nextSecrets = { ...secrets, ...Option.getOrElse(jsonObject(next.secrets), () => ({})) };
  const { secrets: _secrets, ...fields } = { ...kept, ...next };
  const after: Schema.JsonObject =
    Object.keys(nextSecrets).length === 0 ? fields : { ...fields, secrets: nextSecrets };
  const entryChange = ConfigurationChange.make({
    key: githubEntryKey,
    before: stored,
    after:
      Option.isNone(stored) && Object.keys(after).length === 0 ? Option.none() : Option.some(after),
  });
  return [
    ...changes.map((change) => (change === settings ? settingsChange : change)),
    ...(Option.isNone(stored) && Option.isNone(entryChange.after) ? [] : [entryChange]),
  ];
};

/** Returns the message of the revision that records `upgrades`. */
export const upgradeMessage = (upgrades: ReadonlyArray<StoredUpgrade>): string => {
  const movedKeys = new Set(upgrades.flatMap(({ moved }) => moved));
  const removed = [
    ...(upgrades.some(({ change, removed: keys }) => change.key.kind !== "loop" && keys.length > 0)
      ? ["coordinator", "parent_model", "parent_effort"]
      : []),
    ...(upgrades.some(({ change }) => change.key.kind === "loop") ? ["empty outcome_labels"] : []),
  ];
  const moved = MOVED_KEYS.filter((key) => movedKeys.has(key));
  const listed =
    removed.length <= 2
      ? removed.join(" and ")
      : `${removed.slice(0, -1).join(", ")}, and ${removed.at(-1)}`;
  return [
    ...(removed.length === 0 ? [] : [`Removed ${listed}, which usine ignores`]),
    ...(moved.length === 0
      ? []
      : [
          `Moved ${moved.join(" and ")} to the github plugin's entry, and copied the interval to settings.ci_poll_interval`,
        ]),
  ].join(". ");
};

/**
 * The efforts that earlier versions replaced when they started a session, by harness ID, with the
 * value that they sent.
 */
const SENT_EFFORTS: Readonly<Record<string, Readonly<Record<string, Effort>>>> = {
  claude: { minimal: Effort.make("low") },
  codex: { off: Effort.make("none") },
  opencode: { off: Effort.make("none") },
};

/** Returns the effort that earlier versions sent to `harness` for `effort`, if it was another one. */
const sentEffort = (harness: string, effort: string): Option.Option<Effort> =>
  Record.get(SENT_EFFORTS, harness).pipe(Option.flatMap(Record.get(effort)));

/**
 * Returns the stored brain in the field `key` of `fields`, with the effort that earlier versions sent
 * to `harness`, or `None` when its effort stays.
 */
const sentBrain = (fields: Schema.JsonObject, key: string, harness: Schema.Json | undefined) =>
  Option.gen(function* () {
    const brain = yield* jsonObject(fields[key]);
    const effort = yield* sentEffort(String(harness), String(brain.effort));
    return { ...fields, [key]: { ...brain, effort } };
  });

/** Returns an agent value with the efforts that earlier versions sent, or `None` if they stay. */
const sentAgent = (agent: Schema.JsonObject): Option.Option<Schema.JsonObject> => {
  const own = Option.map(sentEffort(String(agent.harness), String(agent.effort)), (effort) => ({
    ...agent,
    effort,
  }));
  return sentBrain(
    Option.getOrElse(own, () => agent),
    "decision",
    agent.harness,
  ).pipe(Option.orElse(() => own));
};

/** Returns a settings value with the supervisor effort that earlier versions sent, or `None`. */
const sentSettings = (fields: Schema.JsonObject): Option.Option<Schema.JsonObject> =>
  Option.gen(function* () {
    const settings = yield* jsonObject(fields.settings);
    const supervisor = yield* jsonObject(settings.supervisor);
    return { ...fields, settings: yield* sentBrain(settings, "supervisor", supervisor.harness) };
  });

/** Returns the change of each entity whose value `upgrade` rewrites; `None` keeps a value. */
const brainChanges = (
  entities: ReadonlyArray<ConfigurationEntity>,
  upgrade: (kind: ConfigurationEntityKind, value: Schema.Json) => Option.Option<Schema.JsonObject>,
): ReadonlyArray<ConfigurationChange> =>
  entities.flatMap(({ key, value }) => {
    const after = upgrade(key.kind, value);
    return Option.isNone(after)
      ? []
      : [ConfigurationChange.make({ key, before: Option.some(value), after })];
  });

/**
 * Returns the changes that give the stored agents, their decision brains, and
 * `settings.supervisor` the effort that earlier versions sent to the harness. Apply them once per
 * store, before `optionsUpgrade`: a later save keeps the effort as written.
 */
export const effortUpgrade = (
  entities: ReadonlyArray<ConfigurationEntity>,
): ReadonlyArray<ConfigurationChange> =>
  brainChanges(entities, (kind, value) =>
    kind === "agent"
      ? Option.flatMap(jsonObject(value), sentAgent)
      : kind === "settings"
        ? Option.flatMap(jsonObject(value), sentSettings)
        : Option.none(),
  );

/** The message of the revision that records `effortUpgrade`. */
export const EFFORT_UPGRADE_MESSAGE =
  "Replaced each effort that usine mapped with the value that it sent: minimal with low for Claude Code, and off with none for Codex and OpenCode";

/**
 * Returns the changes that move the `effort` of the stored agents, their decision brains, and
 * `settings.supervisor` under `options`, where the current rules read it.
 */
export const optionsUpgrade = (
  entities: ReadonlyArray<ConfigurationEntity>,
): ReadonlyArray<ConfigurationChange> => brainChanges(entities, effortToOptions);

/** The message of the revision that records `optionsUpgrade`. */
export const OPTIONS_UPGRADE_MESSAGE =
  "Moved the effort of each agent, decision brain, and supervisor under options, where usine reads it now";

/** The move of the instance labels of an earlier version into projects. */
export interface ProjectLabelUpgrade {
  /** The removal of every instance label, then the addition of each copy in a project. */
  readonly changes: ReadonlyArray<ConfigurationChange>;
  /** Each instance label with the projects that it's copied into. */
  readonly moved: ReadonlyArray<{
    readonly label: string;
    readonly projects: ReadonlyArray<ProjectId>;
  }>;
  /** The instance labels removed without a copy, because the instance has no project. */
  readonly dropped: ReadonlyArray<string>;
}

const decodeLabelName = Schema.decodeUnknownOption(GitHubLabelName);

/** Returns every string in `value`, in its lists and objects too, in lower case. */
const strings = (value: Schema.Json | undefined): ReadonlyArray<string> => {
  if (Schema.is(Schema.String)(value)) return [value.toLowerCase()];
  if (Schema.is(Schema.Array(Schema.Json))(value)) return value.flatMap(strings);
  return Option.match(jsonObject(value), {
    onNone: () => [],
    onSome: (fields) => Object.values(fields).flatMap(strings),
  });
};

/**
 * Returns where the stored value of a quarantined loop can name a label, in lower case: `names`,
 * the strings of its trigger's `label` and `without` lists, of its `labels`, of the retired
 * outcome labels, and of its `ci` settings; and `condition`, the text of its trigger's `if`, which
 * can compare a label with a literal.
 */
const quarantinedLabelText = (value: Schema.Json) => {
  const fields = Option.getOrElse(jsonObject(value), (): Schema.JsonObject => ({}));
  const trigger = Option.getOrElse(jsonObject(fields.trigger), (): Schema.JsonObject => ({}));
  return {
    names: new Set(
      [trigger.label, trigger.without, fields.labels, fields.outcomeLabels, fields.ci].flatMap(
        strings,
      ),
    ),
    condition: strings(trigger.if).join("\n"),
  };
};

/**
 * Returns the upgrade that moves the instance `labels` of an earlier version into the projects of
 * `instance`, which is the stored configuration validated without them. A label is copied into
 * each project whose lanes or loops use it, as the undeclared-label warnings of `instance` report,
 * and a label that no project uses into every project. A project that already declares the name
 * gets no copy. Without projects, the labels are removed.
 *
 * Validation doesn't read the loops in `quarantined`. A label that validated lanes or loops use
 * is also copied into the project of a quarantined loop that names it in its trigger's `label` or
 * `without` list, its label changes, or its `ci` settings, or whose condition contains it; a loop
 * that names no project counts for every project. A quarantined loop never narrows a label that
 * nothing validated uses, which goes into every project.
 *
 * Two copies never get the same identifier, because a project identifier has no `/`: the copy of
 * `x` into `alpha` is `alpha/x`, and the copy of a label named `alpha/x` is `<project>/alpha/x`.
 * A copy can have the identifier of an instance label, which `changes` removes first.
 */
export const projectLabelUpgrade = (
  labels: ReadonlyArray<ConfigurationEntity>,
  instance: LoadedInstance,
  quarantined: ReadonlyArray<ConfigurationEntity>,
): ProjectLabelUpgrade => {
  const { config } = instance;
  const users = new Map<string, Set<ProjectId>>();
  const use = (label: string, project: ProjectId) => {
    const name = canonicalLabelName(label);
    users.set(name, (users.get(name) ?? new Set()).add(project));
  };
  for (const warning of instance.warnings) {
    const project =
      warning._tag === "UndeclaredLaneLabelWarning"
        ? repositoryProject(config, warning.repository)
        : loopProject(config, warning.loop);
    if (Option.isSome(project)) use(warning.label, project.value.id);
  }
  const validated = new Set(users.keys());
  // A quarantined loop adds its project only to a label that validated lanes or loops use: a
  // label that they don't use goes into every project anyway.
  for (const loop of quarantined) {
    const { names, condition } = quarantinedLabelText(loop.value);
    const projects = Option.match(loopProject(config, loop.key.identifier), {
      onNone: () => config.projects,
      onSome: (project) => [project],
    });
    for (const { key } of labels) {
      const name = canonicalLabelName(key.identifier);
      if (validated.has(name) && (names.has(name) || condition.includes(name)))
        for (const { id } of projects) use(key.identifier, id);
    }
  }
  const copies: Array<ConfigurationChange> = [];
  const moved: Array<ProjectLabelUpgrade["moved"][number]> = [];
  const dropped: Array<string> = [];
  for (const label of labels) {
    const name = decodeLabelName(label.key.identifier);
    // The store validated every label name with the same rule, so each one decodes.
    if (config.projects.length === 0 || Option.isNone(name)) {
      dropped.push(label.key.identifier);
      continue;
    }
    const used = users.get(canonicalLabelName(name.value));
    const projects = config.projects
      .filter(({ id }) => used === undefined || used.has(id))
      .filter(
        (project) =>
          !project.labels.some(
            (declared) => canonicalLabelName(declared.name) === canonicalLabelName(name.value),
          ),
      )
      .map(({ id }) => id);
    moved.push({ label: name.value, projects });
    for (const project of projects)
      copies.push(
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "label",
            identifier: labelIdentifier(project, name.value),
          }),
          before: Option.none(),
          after: Option.some(label.value),
        }),
      );
  }
  return {
    changes: [
      ...labels.map((label) =>
        ConfigurationChange.make({
          key: label.key,
          before: Option.some(label.value),
          after: Option.none(),
        }),
      ),
      ...copies,
    ],
    moved,
    dropped,
  };
};

/** Returns the message of the revision that records `upgrade`. */
export const projectLabelMessage = ({ moved }: ProjectLabelUpgrade): string =>
  moved.length === 0
    ? "Removed the declared labels: a label belongs to a project, and this instance has none"
    : "Moved each declared label into the projects that use it, or into every project when none does";

/**
 * Returns `changes`, the changes of one revision in the order they apply, with one change for each
 * entity: from its value before the first to its value after the last. Leaves out an entity that
 * the changes add and then remove.
 */
export const mergedChanges = (
  changes: ReadonlyArray<ConfigurationChange>,
): ReadonlyArray<ConfigurationChange> => {
  const merged = new Map<string, ConfigurationChange>();
  for (const change of changes) {
    const first = merged.get(change.key.key);
    merged.set(
      change.key.key,
      first === undefined
        ? change
        : ConfigurationChange.make({ key: change.key, before: first.before, after: change.after }),
    );
  }
  return [...merged.values()].filter(
    ({ before, after }) => Option.isSome(before) || Option.isSome(after),
  );
};
