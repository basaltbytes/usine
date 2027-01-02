import {
  configurationEntities,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationInvalid,
  ConfigurationStore,
  StaleRevision,
} from "@usine/config/configuration";
import { parseConfigurationEntity } from "@usine/config/folder-codec";
import type { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import type { PluginName } from "@usine/core/plugin";
import type { AnyPlugin } from "@usine/orchestrator/plugins/registry";
import { manifestJson } from "@usine/plugin/manifest";
import { Array as Arr, Effect, Option, Predicate, Schema } from "effect";
import {
  afterSameImport,
  commitOf,
  FOLDER_IMPORTED,
  readConfiguration,
} from "../configuration/runtime.ts";
import { withStoredConfiguration } from "../configuration/stored.ts";
import { PluginCommandError } from "./command.ts";
import type { Installation } from "./folder.ts";
import type { DeclaredPlugin, InstalledPlugin } from "./loader.ts";
import { commitEntries, loadEntries } from "./save.ts";

const SettingsSchema = Schema.Struct({
  properties: Schema.Record(Schema.String, Schema.Json).pipe(Schema.optionalKey),
  required: Schema.Array(Schema.String).pipe(Schema.optionalKey),
});

const SettingSchema = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
});

const RootReference = Schema.Struct({
  $ref: Schema.String,
  $defs: Schema.Record(Schema.String, Schema.Json),
});

/** Returns `schema`, or the definition that its root refers to. */
const rootOf = (schema: Schema.Json): Schema.Json =>
  Option.match(Schema.decodeUnknownOption(RootReference)(schema), {
    onNone: () => schema,
    onSome: ({ $ref, $defs }) => $defs[$ref.replace(/^#\/\$defs\//u, "")] ?? schema,
  });

/** Joins the parts of a comment of one line, and marks a required value. */
const hint = (required: boolean, text: string | undefined) => {
  const parts = [required ? "required" : "", text?.replace(/\s+/gu, " ").trim() ?? ""].filter(
    (part) => part !== "",
  );
  return parts.length === 0 ? "" : ` # ${parts.join(": ")}`;
};

/**
 * Returns the entry of `plugin` to edit: its `package`, then one commented line for each setting
 * and each secret of its manifest.
 */
export const entryTemplate = Effect.fn("PluginEntry.template")(function* (
  plugin: AnyPlugin,
  packageName: string,
) {
  // The loader refuses a plugin whose manifest doesn't encode.
  const manifest = yield* Effect.orDie(manifestJson(plugin));
  const { properties = {}, required = [] } = Option.getOrElse(
    Schema.decodeUnknownOption(SettingsSchema)(rootOf(manifest.settings)),
    (): typeof SettingsSchema.Type => ({}),
  );
  const settings = Object.entries(properties).map(([name, schema]) => {
    const { type, description } = Option.getOrElse(
      Schema.decodeUnknownOption(SettingSchema)(schema),
      (): typeof SettingSchema.Type => ({}),
    );
    return `# ${name}:${hint(required.includes(name), description ?? type)}`;
  });
  const variable = (id: string) =>
    `${plugin.name}_${id}`.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase();
  const secrets = plugin.secrets.map(
    ({ id, required, description }) => `#   ${id}: ${variable(id)}${hint(required, description)}`,
  );
  return [
    `# The ${plugin.name} plugin. Uncomment the lines to set.`,
    `package: ${jsonKey(packageName)}`,
    ...settings,
    ...(secrets.length === 0 ? [] : ["# secrets: # environment variable names", ...secrets]),
    "",
  ].join("\n");
});

const entryKey = (name: PluginName) =>
  ConfigurationEntityKey.make({ kind: "plugin", identifier: ConfigurationEntityId.make(name) });

/**
 * Returns `error` with `file`, which the entry of the plugin `name` was read from, as the file of
 * that entry's problems. The problems of the instance folder's other files keep theirs.
 */
export const inEntryFile = (
  { problems }: ConfigurationInvalid,
  name: PluginName,
  file: string,
): ConfigurationInvalid => {
  const entryFile = InstancePath.make(file);
  const entity: ReadonlyArray<string> = [entryKey(name).key, `plugin/${name}`];
  const field = `plugins.${name}`;
  return ConfigurationInvalid.make({
    problems: Arr.map(problems, (problem) => {
      const { message } = problem;
      if (entity.includes(problem.file)) {
        return ConfigFileError.make({ ...problem, message, file: entryFile });
      }
      const separator = [".", ": "].find((text) => message.startsWith(`${field}${text}`));
      return separator === undefined
        ? problem
        : ConfigFileError.make({
            ...problem,
            file: entryFile,
            message: message.slice(field.length + separator.length),
          });
    }),
  });
};

/** A plugin's entry that is in the configuration. */
export interface DeclaredEntry {
  readonly entry: Schema.JsonObject;
  /** Whether the revision with the entry is the first one, with the files of the instance folder. */
  readonly importedFolder: boolean;
}

/**
 * Stores the entry of `undeclared` that `write` returns as YAML, as a configuration revision, and
 * returns the entry. Before the first import, that revision has the rest of the instance folder's
 * configuration. Stores nothing when `write` returns `None`. Fills in `package` when the text has
 * none. Fails without a revision when the plugin has an entry, when the configuration changes
 * while `write` runs, except by an import of the same files, when the install is no longer
 * `installation`, and when the entry doesn't match the plugin's manifest or names another package.
 */
export const declarePlugin = Effect.fn("PluginEntry.declare")(
  function* <E, R>(
    directory: InstanceDirectory,
    undeclared: InstalledPlugin,
    installation: Option.Option<Installation>,
    write: Effect.Effect<Option.Option<string>, E, R>,
  ) {
    const { origin, plugin } = undeclared;
    yield* Effect.annotateCurrentSpan({ plugin: origin.name, package: origin.package });
    const current = yield* readConfiguration(directory);
    const entities = configurationEntities(current.instance);
    const key = entryKey(origin.name);
    if (entities.some((entity) => entity.key.key === key.key)) {
      return yield* PluginCommandError.make({
        message: `${origin.name} already has an entry. It is unchanged.`,
      });
    }
    // Before the first import, the commit also saves the other entries. `write` can take long, so
    // their refusal comes before it. `commitEntries` checks them again.
    const checkOthers = yield* loadEntries(
      directory,
      new Map(),
      commitOf(current, entities, Option.none()),
    );
    yield* checkOthers();
    const text = yield* write;
    if (Option.isNone(text)) {
      yield* Effect.logInfo("The entry of a plugin wasn't saved", { plugin: origin.name });
      return Option.none<DeclaredEntry>();
    }
    const parser = yield* ConfigParser;
    const parsed = yield* parseConfigurationEntity(parser, key, text.value);
    const invalid = (message: string) =>
      ConfigurationInvalid.make({
        problems: [
          ConfigFileError.make({
            file: InstancePath.make(key.key),
            stage: "schema",
            expression: Option.none(),
            message,
          }),
        ],
      });
    const fields = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(parsed.value).pipe(
      Effect.mapError(() => invalid("Expected a table of settings.")),
    );
    if (Predicate.hasProperty(fields, "package") && fields.package !== origin.package) {
      return yield* invalid(`Expected package: ${origin.package}.`);
    }
    const value = { package: origin.package, ...fields };
    const latest = yield* afterSameImport(current);
    yield* commitEntries(
      directory,
      new Map([[origin.package, installation]]),
      commitOf(
        latest,
        [...entities, ConfigurationEntity.make({ key, value })],
        Option.some(`Declared the plugin ${origin.name}`),
      ),
    );
    if (Option.isSome(plugin.checkSettings)) {
      yield* Effect.logInfo("The plugin checks its settings at the next start, with its secrets", {
        plugin: origin.name,
      });
    }
    return Option.some<DeclaredEntry>({
      entry: value,
      importedFolder: Option.contains(latest.initial, FOLDER_IMPORTED),
    });
  },
  (effect, directory, undeclared) =>
    withStoredConfiguration(directory, Option.some(undeclared), effect),
);

/** The removal of an entry, to run while no other command changes the plugins. */
interface EntryRemoval {
  /** The plugin entries that the configuration keeps. */
  readonly kept: ReadonlyArray<DeclaredPlugin>;
  /** Checks the entries that `commit` saves. Runs before the installed plugins change. */
  readonly check: Effect.Success<ReturnType<typeof loadEntries>>;
  /** Removes the entry in one transaction, or only checks that the configuration didn't change. */
  readonly commit: Effect.Effect<
    void,
    Effect.Error<ReturnType<ConfigurationStore["Service"]["commit"]>>
  >;
}

const removeEntry = Effect.fn("PluginEntry.undeclare")(function* <E, R, E2, R2>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
  publish: (removal: EntryRemoval) => Effect.Effect<void, E2, R2>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: name });
  const store = yield* ConfigurationStore;
  const current = yield* readConfiguration(directory);
  const entities = configurationEntities(current.instance);
  const after = entities.filter(({ key }) => key.key !== entryKey(name).key);
  yield* check(current.instance, after.length < entities.length);
  const request = commitOf(current, after, Option.some(`Removed the plugin ${name}`));
  const unchanged = store.read.pipe(
    Effect.flatMap(({ number }) =>
      number === current.number
        ? Effect.void
        : Effect.fail(StaleRevision.make({ expected: current.number, actual: number })),
    ),
  );
  // Before the first import, the commit also saves the entries that stay. npm can take long, so
  // their refusal comes before it. `publish` checks them again.
  const checkKept = yield* loadEntries(directory, new Map(), request);
  yield* checkKept();
  yield* publish({
    kept: after.flatMap(({ key, value }) =>
      key.kind === "plugin" ? [{ name: key.identifier, entry: value }] : [],
    ),
    check: checkKept,
    commit: request.changes.length === 0 ? unchanged : Effect.asVoid(store.commit(request)),
  });
});

/**
 * Removes the entry of the plugin `name`, if it has one, as a configuration revision. Before the
 * first import, that revision has the rest of the instance folder's configuration. Runs `check` on
 * the configuration first, and stores nothing when it fails. `publish` runs the removal together
 * with the changes that belong to it. The removal fails when the configuration changed since
 * `check`.
 */
export const undeclarePlugin = <E, R, E2, R2>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
  publish: (removal: EntryRemoval) => Effect.Effect<void, E2, R2>,
) =>
  withStoredConfiguration(directory, Option.none(), removeEntry(directory, name, check, publish));
