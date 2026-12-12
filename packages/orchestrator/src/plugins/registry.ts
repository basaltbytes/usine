import { factoryStreams } from "../factory/streams.ts";
import { acceptsPluginTool } from "@usine/agents/harness";
import { ToolRegistry } from "@usine/config/tool";
import { EffectRegistry } from "@usine/config/effect";
import { CORE_ENTRY_KEYS, type KnownPlugins, PluginCatalog } from "@usine/config/plugin";
import { CORE_TRIGGER_KEYS, makeStreamCatalog, StreamCatalog } from "@usine/config/stream";
import { coreNamespaces } from "@usine/api/messages";
import { checkEntry } from "@usine/core/message";
import type { PluginName, StreamName } from "@usine/core/plugin";
import type { Plugin } from "@usine/plugin";
import { manifestJson } from "@usine/plugin/manifest";
import { type Brand, Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import { importedPlugin, loadedPlugins, LoadedPlugins, type PluginLoad } from "./loaded/loaded.ts";

/** A plugin of any settings and optional services, as the registry holds it. */
// oxlint-disable-next-line typescript/no-explicit-any -- a list of plugins has one settings type per plugin
export type AnyPlugin = Plugin<any, any, any>;

/** Why {@link admitPlugins} refuses a plugin. */
class PluginLoadError extends Schema.TaggedError<
  PluginLoadError,
  Brand.Brand<"@usine/orchestrator/plugins/registry/PluginLoadError">
>()("PluginLoadError", {
  plugin: Schema.String,
  message: Schema.String,
}) {}

/** The plugin named `schedule` owns the bare stream `schedule`. */
const SCHEDULE = "schedule";

const DEFINITION = /^#\/\$defs\//u;

const PropertiesOf = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});
const decodeProperties = Schema.decodeUnknownOption(PropertiesOf);

/** The top-level keys that a settings schema declares, read from its JSON Schema. */
const declaredKeys = (schema: Schema.Codec<unknown, Schema.JsonObject>): ReadonlyArray<string> => {
  const document = Schema.toJsonSchemaDocument(schema);
  const reference = document.schema.$ref;
  const root = Predicate.isString(reference)
    ? document.definitions[reference.replace(DEFINITION, "")]
    : document.schema;
  return Option.match(decodeProperties(root), {
    onNone: () => [],
    onSome: ({ properties }) => Object.keys(properties ?? {}),
  });
};

const coreTriggerKeys = new Set<string>(CORE_TRIGGER_KEYS);

const coreEntryKeys = new Set<string>(CORE_ENTRY_KEYS);

const refuse = (plugin: string, message: string) => PluginLoadError.make({ plugin, message });

/** Checks what a plugin contributes against its own name. */
const checkContributions = Effect.fn("PluginRegistry.checkContributions")(function* (
  plugin: AnyPlugin,
  provided: ReadonlySet<string>,
) {
  const prefix = `${plugin.name}.`;
  for (const service of plugin.uses) {
    if (!provided.has(service)) {
      return yield* refuse(
        plugin.name,
        `${plugin.name} lists the host service ${service} in uses, which the server doesn't provide`,
      );
    }
  }
  for (const stream of plugin.streams) {
    if (
      !stream.name.startsWith(prefix) &&
      !(plugin.name === SCHEDULE && stream.name === SCHEDULE)
    ) {
      return yield* refuse(
        plugin.name,
        `The stream ${stream.name} of ${plugin.name} doesn't start with ${prefix}`,
      );
    }
    if (stream.loopKeys.includes("check") && !stream.pullRequest) {
      return yield* refuse(
        plugin.name,
        `The stream ${stream.name} lists the loop key check, which only a pullRequest stream can`,
      );
    }
    const keys = yield* Effect.try({
      try: () => declaredKeys(stream.settings),
      catch: (cause) =>
        refuse(plugin.name, `The settings of ${stream.name} have no JSON Schema: ${String(cause)}`),
    });
    const core = keys.filter((key) => coreTriggerKeys.has(key));
    if (core.length > 0) {
      return yield* refuse(
        plugin.name,
        `The settings of ${stream.name} declare ${core.join(", ")}, which the core's trigger keys take`,
      );
    }
  }
  const settingsKeys = yield* Effect.try({
    try: () => declaredKeys(plugin.settings),
    catch: (cause) =>
      refuse(plugin.name, `The settings of ${plugin.name} have no JSON Schema: ${String(cause)}`),
  });
  const reserved = settingsKeys.filter((key) => coreEntryKeys.has(key));
  if (reserved.length > 0) {
    return yield* refuse(
      plugin.name,
      `The settings of ${plugin.name} declare ${reserved.join(", ")}, which the core's keys of a plugin's entry take`,
    );
  }
  const codes = new Set<string>();
  for (const message of plugin.messages) {
    if (!message.code.startsWith(prefix)) {
      return yield* refuse(
        plugin.name,
        `The message code ${message.code} of ${plugin.name} doesn't start with ${prefix}`,
      );
    }
    if (codes.has(message.code)) {
      return yield* refuse(
        plugin.name,
        `Two catalog entries of ${plugin.name} have the code ${message.code}`,
      );
    }
    codes.add(message.code);
    yield* checkEntry(message).pipe(Effect.mapError((error) => refuse(plugin.name, error.message)));
  }
  const names = new Set<string>();
  for (const spec of plugin.effects ?? []) {
    if (!spec.name.startsWith(prefix) || names.has(spec.name))
      return yield* refuse(plugin.name, `Invalid or duplicate effect name ${spec.name}`);
    if (!Predicate.isFunction(spec.plan?.check) || !Predicate.isFunction(spec.plan?.bind))
      return yield* refuse(plugin.name, `Missing plan for ${spec.name}`);
    names.add(spec.name);
  }
  const tools = new Set<string>();
  for (const spec of plugin.tools ?? []) {
    if (
      !spec.name.startsWith(prefix) ||
      tools.has(spec.name) ||
      !acceptsPluginTool(plugin.name, spec.name)
    )
      return yield* refuse(plugin.name, `Invalid or duplicate tool name ${spec.name}`);
    tools.add(spec.name);
  }
  const operations = new Set<string>();
  for (const operation of plugin.operations) {
    if (!operation.name.startsWith(prefix)) {
      return yield* refuse(
        plugin.name,
        `The operation ${operation.name} of ${plugin.name} doesn't start with ${prefix}`,
      );
    }
    if (operations.has(operation.name)) {
      return yield* refuse(
        plugin.name,
        `Two operations of ${plugin.name} are named ${operation.name}`,
      );
    }
    operations.add(operation.name);
    if (operation.scope === "target") {
      return yield* refuse(
        plugin.name,
        `The operation ${operation.name} has the scope target, which only the core's operations can`,
      );
    }
    if (!codes.has(operation.label)) {
      return yield* refuse(
        plugin.name,
        `The label of the operation ${operation.name} names ${operation.label}, which isn't in the plugin's catalog`,
      );
    }
  }
  if (Option.isSome(plugin.webhook)) {
    const { secret } = plugin.webhook.value.signature;
    if (!plugin.secrets.some(({ id }) => id === secret)) {
      return yield* refuse(
        plugin.name,
        `The webhook of ${plugin.name} is verified with the secret ${secret}, which the plugin doesn't declare`,
      );
    }
  }
  yield* manifestJson(plugin).pipe(Effect.mapError((error) => refuse(plugin.name, error.message)));
});

/** A plugin that {@link admitPlugins} refused, with the reason. */
export interface RefusedPlugin {
  readonly plugin: AnyPlugin;
  readonly message: string;
}

/**
 * Checks each plugin of `plugins` in order, against the host services named in `provided` and the
 * plugins admitted before it, and returns those it admits and those it refuses: a plugin with a
 * taken or reserved name, one that lists a host service the server doesn't provide, contributes a
 * name outside its own or one that an admitted plugin declares, declares a stream or an operation
 * twice or wrongly, holds a catalog entry that `checkEntry` refuses, declares an operation whose
 * label isn't in its catalog or whose scope is `target`, verifies its webhook with a secret it
 * doesn't declare, declares a setting named `package` or `secrets`, or has a manifest that
 * doesn't encode.
 */
export const admitPlugins = Effect.fn("PluginRegistry.admit")(function* (
  plugins: ReadonlyArray<AnyPlugin>,
  provided: ReadonlySet<string>,
) {
  const admitted: Array<AnyPlugin> = [];
  const refused: Array<RefusedPlugin> = [];
  for (const plugin of plugins) {
    const checked = yield* Effect.gen(function* () {
      if (admitted.some(({ name }) => name === plugin.name)) {
        return yield* refuse(plugin.name, `Two plugins are named ${plugin.name}`);
      }
      if (coreNamespaces.has(plugin.name)) {
        return yield* refuse(
          plugin.name,
          `The plugin name ${plugin.name} is reserved for the core's own streams, events, and messages`,
        );
      }
      yield* checkContributions(plugin, provided);
      yield* makeStreamCatalog([...admitted, plugin].flatMap(({ streams }) => streams)).pipe(
        Effect.mapError((error) => refuse(plugin.name, error.message)),
      );
    }).pipe(Effect.result);
    if (checked._tag === "Success") admitted.push(plugin);
    else {
      yield* Effect.logError("Refused a plugin; the server runs without it", {
        plugin: plugin.name,
        message: checked.failure.message,
      });
      refused.push({ plugin, message: checked.failure.message });
    }
  }
  return { admitted, refused } as const;
});

/**
 * The settings and secrets that a configuration's entries are checked against: those of each
 * plugin that the loader imported, loaded or failed after its import under its own name, with the
 * names of the plugins that ship with the server, whatever their load.
 */
const knownPlugins = (loads: ReadonlyArray<PluginLoad>): KnownPlugins => ({
  plugins: loads.flatMap((load) =>
    Option.match(
      Option.filter(importedPlugin(load), ({ name }) => name === load.origin.name),
      {
        onNone: () => [],
        onSome: ({ name, settings, secrets, secretSettings }) => [
          {
            name,
            settings,
            secrets,
            secretSettings: secretSettings ?? [],
            bundled: load.origin.bundled,
          },
        ],
      },
    ),
  ),
  bundled: loads.filter(({ origin }) => origin.bundled).map(({ origin }) => origin.name),
});

/**
 * Returns the registry of `plugins`, the catalog of their streams, and `known`, which the
 * configuration's plugin entries are checked against.
 */
const registryContext = Effect.fn("PluginRegistry.context")(function* (
  plugins: ReadonlyArray<AnyPlugin>,
  known: KnownPlugins,
) {
  const catalog = yield* makeStreamCatalog([
    ...plugins.flatMap(({ streams }) => streams),
    ...factoryStreams,
  ]).pipe(Effect.orDie);
  const owners = new Map<string, AnyPlugin>(
    plugins.flatMap((plugin) => plugin.streams.map(({ name }) => [name, plugin] as const)),
  );
  yield* Effect.logInfo("Registered plugins", {
    plugins: plugins.map(({ name }) => name),
    streams: catalog.streams.map(({ name }) => name),
  });
  return Context.make(PluginRegistry, {
    plugins,
    owner: (stream) => Option.fromUndefinedOr(owners.get(stream)),
    get: (name) => Option.fromUndefinedOr(plugins.find((plugin) => plugin.name === name)),
  }).pipe(
    Context.add(StreamCatalog, catalog),
    Context.add(PluginCatalog, known),
    Context.add(
      ToolRegistry,
      plugins.flatMap((plugin) => plugin.tools ?? []),
    ),
    Context.add(EffectRegistry, {
      specs: plugins.flatMap((plugin) => plugin.effects ?? []),
    }),
  );
});

/** The plugins that the server loaded, checked at startup. */
export class PluginRegistry extends Context.Service<
  PluginRegistry,
  {
    readonly plugins: ReadonlyArray<AnyPlugin>;
    /** The plugin that declares `stream`. */
    readonly owner: (stream: StreamName) => Option.Option<AnyPlugin>;
    readonly get: (name: PluginName) => Option.Option<AnyPlugin>;
  }
>()("@usine/orchestrator/plugins/registry/PluginRegistry") {
  /**
   * Provides the registry of the plugins that `LoadedPlugins` holds as loaded, which the loader
   * admitted, with the catalogs of their streams and settings.
   */
  static readonly loaded: Layer.Layer<
    PluginRegistry | StreamCatalog | EffectRegistry,
    never,
    LoadedPlugins
  > = Layer.effectContext(
    Effect.gen(function* () {
      const { loads } = yield* LoadedPlugins;
      return yield* registryContext(loadedPlugins(loads), knownPlugins(loads));
    }),
  );
}
