import {
  type ConfigurationChange,
  configurationEntities,
  ConfigurationEntity,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationInvalid,
  ConfigurationStore,
  configurationDiff,
} from "@usine/config/configuration";
import { parseConfigurationEntity } from "@usine/config/folder-codec";
import type { LoadedInstance } from "@usine/config/instance";
import { ConfigParser } from "@usine/config/parser";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { jsonKey } from "@usine/core/json-key";
import { localActor } from "@usine/core/operator";
import type { PluginName } from "@usine/core/plugin";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { LoadedPlugins, type PluginLoad } from "@usine/orchestrator/plugins/loaded";
import type { AnyPlugin } from "@usine/orchestrator/plugins/registry";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { manifestJson } from "@usine/plugin/manifest";
import { changeBusLayer } from "@usine/core/changes";
import { Effect, Layer, Option, Predicate, Schema } from "effect";
import { configurationLayer, initializeConfiguration } from "../configuration/runtime.ts";
import { instancePlugins } from "./plugins.ts";

/** An installed plugin that the loader took, with its manifest. */
export type InstalledPlugin = Extract<PluginLoad, { readonly _tag: "Loaded" }>;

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
 * Provides the configuration store and parser of the instance in `directory`, which know the
 * plugins that it declares and the manifest of `undeclared`. The server checks the settings of a
 * plugin that it hasn't loaded against the plugin's tool at the next start, once its secrets are
 * set, so a commit checks only the manifest.
 */
const pluginConfiguration = (
  directory: InstanceDirectory,
  undeclared: Option.Option<InstalledPlugin>,
) => {
  const database = localSqliteLayer(directory);
  const plugins = Layer.effect(
    LoadedPlugins,
    Effect.gen(function* () {
      const context = yield* instancePlugins(directory).pipe(Effect.flatMap(Layer.build));
      const { loads } = yield* LoadedPlugins.pipe(Effect.provideContext(context));
      return {
        loads: [
          ...loads,
          ...Option.toArray(undeclared).map(({ origin, plugin }): PluginLoad => ({
            _tag: "Failed",
            origin,
            reason: "it loads at the next start",
            plugin: Option.some(plugin),
          })),
        ],
      };
    }),
  );
  return configurationLayer.pipe(
    Layer.provide(
      Layer.merge(plugins, SourceFailures.layer).pipe(
        Layer.provide(database),
        Layer.provide(changeBusLayer),
      ),
    ),
    Layer.provide(database),
  );
};

/** Runs `effect` with {@link pluginConfiguration}, and closes its database at the end. */
const withConfiguration = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  directory: InstanceDirectory,
  undeclared: Option.Option<InstalledPlugin>,
) =>
  pluginConfiguration(directory, undeclared).pipe(
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(effect, context)),
    Effect.scoped,
  );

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

/**
 * Stores `text`, the entry of `undeclared` as YAML, as a configuration revision, and returns the
 * entry. Fills in `package` when `text` has none. Fails without a revision when the entry doesn't
 * match the plugin's manifest or names another package.
 */
export const declarePlugin = Effect.fn("PluginEntry.declare")(
  function* (directory: InstanceDirectory, undeclared: InstalledPlugin, text: string) {
    const { origin } = undeclared;
    yield* Effect.annotateCurrentSpan({ plugin: origin.name, package: origin.package });
    const { instance, number } = yield* initializeConfiguration(directory);
    const parser = yield* ConfigParser;
    const key = entryKey(origin.name);
    const parsed = yield* parseConfigurationEntity(parser, key, text);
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
    const before = configurationEntities(instance);
    yield* commit(
      number,
      configurationDiff(
        before.filter((entity) => entity.key.key === key.key),
        [ConfigurationEntity.make({ key, value })],
      ),
      `Declared the plugin ${origin.name}`,
    );
    return value;
  },
  (effect, directory, undeclared) => withConfiguration(effect, directory, Option.some(undeclared)),
);

const removeEntry = Effect.fn("PluginEntry.undeclare")(function* <E, R>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
) {
  yield* Effect.annotateCurrentSpan({ plugin: name });
  const { instance, number } = yield* initializeConfiguration(directory);
  const key = entryKey(name);
  const before = configurationEntities(instance).filter((entity) => entity.key.key === key.key);
  yield* check(instance, before.length > 0);
  if (before.length === 0) return;
  yield* commit(number, configurationDiff(before, []), `Removed the plugin ${name}`);
});

/**
 * Removes the entry of the plugin `name`, if it has one, as a configuration revision. Runs
 * `check` on the stored configuration first, and removes nothing when it fails.
 */
export const undeclarePlugin = <E, R>(
  directory: InstanceDirectory,
  name: PluginName,
  check: (instance: LoadedInstance, declared: boolean) => Effect.Effect<void, E, R>,
) => withConfiguration(removeEntry(directory, name, check), directory, Option.none());
