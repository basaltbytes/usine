import {
  type ConfigurationChange,
  configurationEntities,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationInvalid,
  ConfigurationStore,
  configurationDiff,
  StaleRevision,
} from "@usine/config/configuration";
import { parseConfigurationEntity } from "@usine/config/folder-codec";
import type { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { localActor } from "@usine/core/operator";
import type { PluginName } from "@usine/core/plugin";
import type { AnyPlugin } from "@usine/orchestrator/plugins/registry";
import { manifestJson } from "@usine/plugin/manifest";
import { Effect, Equal, Option, Predicate, Schema } from "effect";
import { initializeConfiguration } from "../configuration/runtime.ts";
import { withStoredConfiguration } from "../configuration/stored.ts";
import { PluginCommandError } from "./command.ts";
import { exclusively, type Installation, readInstallation } from "./folder.ts";
import type { InstalledPlugin } from "./loader.ts";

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

const commit = Effect.fn("PluginEntry.commit")(function* (
  expected: Parameters<ConfigurationStore["Service"]["commit"]>[0]["expected"],
  changes: ReadonlyArray<ConfigurationChange>,
  message: string,
) {
  const store = yield* ConfigurationStore;
  return yield* store.commit({
    expected,
    changes,
    message: Option.some(message),
    actor: Option.some(localActor),
  });
});

const entitiesOf = (instance: LoadedInstance, key: ConfigurationEntityKey) =>
  configurationEntities(instance).filter((entity) => entity.key.key === key.key);

/**
 * Stores the entry of `undeclared` that `write` returns as YAML, as a configuration revision, and
 * returns the entry. Stores nothing when `write` returns `None`. Fills in `package` when the text
 * has none. Fails without a revision when the plugin has an entry, when the configuration changes
 * while `write` runs, when the install is no longer `installation`, and when the entry doesn't match
 * the plugin's manifest or names another package.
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
    const { instance, number } = yield* initializeConfiguration(directory);
    const key = entryKey(origin.name);
    if (entitiesOf(instance, key).length > 0) {
      return yield* PluginCommandError.make({
        message: `${origin.name} already has an entry. It is unchanged.`,
      });
    }
    const text = yield* write;
    if (Option.isNone(text)) {
      yield* Effect.logInfo("The entry of a plugin wasn't saved", { plugin: origin.name });
      return Option.none<Schema.JsonObject>();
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
    const store = Effect.gen(function* () {
      const current = yield* readInstallation(directory, origin.package);
      if (!Equal.equals(current, installation)) {
        yield* Effect.logInfo("Refused an entry: another command changed the plugin first", {
          plugin: origin.name,
        });
        return yield* PluginCommandError.make({
          message: `Another command changed ${origin.name}. Its entry wasn't saved.`,
        });
      }
      yield* commit(
        number,
        configurationDiff([], [ConfigurationEntity.make({ key, value })]),
        `Declared the plugin ${origin.name}`,
      );
    });
    yield* exclusively(directory, Effect.uninterruptible(store));
    if (Option.isSome(plugin.checkSettings)) {
      yield* Effect.logInfo("The plugin checks its settings at the next start, with its secrets", {
        plugin: origin.name,
      });
    }
    return Option.some<Schema.JsonObject>(value);
  },
  (effect, directory, undeclared) =>
    withStoredConfiguration(directory, Option.some(undeclared), effect),
);

/** Removes an entry in one transaction, or only checks that the configuration didn't change. */
type EntryRemoval = Effect.Effect<
  void,
  Effect.Error<ReturnType<ConfigurationStore["Service"]["commit"]>>
>;

const removeEntry = Effect.fn("PluginEntry.undeclare")(function* <E, R, E2, R2>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
  publish: (removal: EntryRemoval) => Effect.Effect<void, E2, R2>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: name });
  const store = yield* ConfigurationStore;
  const { instance, number } = yield* initializeConfiguration(directory);
  const before = entitiesOf(instance, entryKey(name));
  yield* check(instance, before.length > 0);
  const removal = commit(number, configurationDiff(before, []), `Removed the plugin ${name}`).pipe(
    Effect.provideService(ConfigurationStore, store),
    Effect.asVoid,
  );
  const unchanged = store.read.pipe(
    Effect.flatMap((latest) =>
      latest.number === number
        ? Effect.void
        : Effect.fail(StaleRevision.make({ expected: number, actual: latest.number })),
    ),
  );
  yield* publish(before.length === 0 ? unchanged : removal);
});

/**
 * Removes the entry of the plugin `name`, if it has one, as a configuration revision. Runs
 * `check` on the stored configuration first, and removes nothing when it fails. `publish` runs the
 * removal together with the changes that belong to it.
 */
export const undeclarePlugin = <E, R, E2, R2>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
  publish: (removal: EntryRemoval) => Effect.Effect<void, E2, R2>,
) =>
  withStoredConfiguration(directory, Option.none(), removeEntry(directory, name, check, publish));
