import { InstanceScope, permits, RequestPermissions } from "@usine/core/access";
import { allowed, refused } from "@usine/core/can";
import { renderFromCatalog } from "@usine/core/message";
import type { PluginName } from "@usine/core/plugin";
import { manifestJson } from "@usine/plugin/manifest";
import type { LoadedInstance } from "@usine/config/instance";
import {
  type PluginManifestView,
  PluginPreflightView,
  PluginsView,
  PluginView,
} from "@usine/api/configuration";
import { Context, DateTime, Effect, Layer, Option } from "effect";
import { CurrentInstance } from "../../current-instance/current-instance.ts";
import { pluginEntry, secretValues, unconfigured } from "../../plugins/host/host.ts";
import { LoadedPlugins, type PluginLoad } from "../../plugins/loaded/loaded.ts";
import { PluginPreflights, type PreflightResult } from "../../plugins/preflight/preflight.ts";
import type { AnyPlugin } from "../../plugins/registry.ts";
import { PluginSupervisor, TriggerSources } from "../../plugins/supervisor.ts";
import { PluginNotFoundError } from "../errors.ts";
import { BackendUnavailableError } from "../setup.ts";
import {
  factoryEventSentence,
  pluginAgentOperations,
  pluginNotLoaded,
  pluginTrust,
  sentence,
  usesSentence,
} from "./messages.ts";

/** Returns the view of a plugin's preflight. */
const pluginPreflightView = (result: PreflightResult): PluginPreflightView =>
  PluginPreflightView.make({
    plugin: result.plugin,
    outcome: result.outcome,
    findings: result.findings.map(({ code, title, message }) => ({ code, title, message })),
    at: DateTime.formatIso(result.at),
  });

/** The label of `operation` from `plugin`'s catalog, or its code when the entry doesn't render. */
const operationLabel = (plugin: AnyPlugin, label: string) =>
  renderFromCatalog(plugin.messages, label, {}).pipe(
    Effect.map(({ message }) => message),
    Effect.catch((error) =>
      Effect.logWarning("A plugin's operation label doesn't render; the view shows its code", {
        plugin: plugin.name,
        label,
        message: error.message,
      }).pipe(Effect.as(label)),
    ),
  );

/**
 * Builds the manifest of `plugin` as the plugins view shows it, with the variable that `instance`
 * maps each secret to and whether that variable is set. It reads each variable and keeps only
 * whether it is set. `None` when the manifest doesn't encode, which the loader already refuses.
 */
const manifestView = Effect.fn("Operator.pluginManifest")(function* (
  plugin: AnyPlugin,
  instance: LoadedInstance,
) {
  yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
  const json = yield* manifestJson(plugin).pipe(Effect.option);
  if (Option.isNone(json)) {
    yield* Effect.logWarning("A plugin's manifest doesn't encode; the view leaves it out", {
      plugin: plugin.name,
    });
    return Option.none<PluginManifestView>();
  }
  const { secrets } = Option.getOrElse(
    pluginEntry(instance.config, plugin.name),
    () => unconfigured,
  );
  const variables = new Map(Object.entries(secrets));
  const set = yield* secretValues(plugin.name, secrets);
  const manifest: PluginManifestView = {
    settings: json.value.settings,
    secrets: plugin.secrets.map(({ id, description, required }) => ({
      id,
      description,
      required,
      variable: variables.get(id) ?? null,
      set: set.has(id),
    })),
    egress: json.value.egress,
    streams: plugin.streams.map((stream, index) => ({
      name: stream.name,
      label: stream.label,
      settings: json.value.streams[index]?.settings ?? {},
    })),
    webhook: Option.isSome(plugin.webhook),
    uses: yield* Effect.forEach(plugin.uses, (service) =>
      Effect.map(usesSentence(service), (text) => ({ service, sentence: text })),
    ),
    factoryEvents: yield* Effect.forEach(plugin.factoryEvents, (event) =>
      Effect.map(factoryEventSentence(event), (text) => ({ event, sentence: text })),
    ),
    operations: yield* Effect.forEach(plugin.operations, (operation) =>
      Effect.map(operationLabel(plugin, operation.label), (label) => ({
        name: operation.name,
        label,
        permission: operation.permission,
        scope: operation.scope,
        confirm: operation.confirm,
      })),
    ),
  };
  return Option.some(manifest);
});

/** The plugin whose manifest the server read: a loaded one, or one that failed after its import. */
const importedPlugin = (load: PluginLoad): Option.Option<AnyPlugin> =>
  load._tag === "Loaded"
    ? Option.some(load.plugin)
    : load._tag === "Failed"
      ? load.plugin
      : Option.none();

const make = Effect.gen(function* () {
  const instances = yield* CurrentInstance;
  const loaded = yield* Effect.serviceOption(LoadedPlugins);
  const sources = yield* Effect.serviceOption(TriggerSources);
  const preflights = yield* Effect.serviceOption(PluginPreflights);
  const supervisor = yield* Effect.serviceOption(PluginSupervisor);
  const loads = Option.match(loaded, { onNone: () => [], onSome: ({ loads }) => loads });

  const pluginView = Effect.fn("Operator.plugin")(function* (
    load: PluginLoad,
    instance: LoadedInstance,
    running: ReadonlySet<PluginName>,
  ) {
    const name = load.origin.name;
    const manifest = yield* Option.match(importedPlugin(load), {
      onNone: () => Effect.succeedNone,
      onSome: (plugin) => manifestView(plugin, instance),
    });
    const last = yield* Option.match(preflights, {
      onNone: () => Effect.succeedNone,
      onSome: (service) => service.last(name),
    });
    const runPreflight =
      load._tag === "Loaded"
        ? allowed
        : yield* Effect.map(sentence(pluginNotLoaded, { plugin: name }), refused);
    return PluginView.make({
      name,
      bundled: load.origin.bundled,
      package: load.origin.package,
      version: Option.getOrNull(load.origin.version),
      level: load._tag === "Loaded" ? load.level : null,
      adapter: load._tag === "Loaded" ? Option.getOrNull(load.adapter) : null,
      load: load._tag,
      reason: load._tag === "Loaded" ? null : load.reason,
      running: running.has(name),
      preflight: Option.getOrNull(Option.map(last, pluginPreflightView)),
      manifest: Option.getOrNull(manifest),
      can: { runPreflight },
    });
  });

  const view = Effect.gen(function* () {
    const trust = yield* sentence(pluginTrust, {});
    const agentOperations = yield* sentence(pluginAgentOperations, {});
    const grants = yield* RequestPermissions;
    if (!permits(grants, "admin", InstanceScope.make())) {
      yield* Effect.logDebug("Plugins read without instance admin; no plugin is shown");
      return PluginsView.make({ trust, agentOperations, plugins: [] });
    }
    const instance = yield* instances.get;
    const running = yield* Option.match(sources, {
      onNone: () => Effect.succeed<ReadonlySet<PluginName>>(new Set()),
      onSome: (service) => service.attached,
    });
    const plugins = yield* Effect.forEach(loads, (load) => pluginView(load, instance, running));
    yield* Effect.logDebug("Read the plugins", {
      plugins: plugins.length,
      running: running.size,
    });
    return PluginsView.make({ trust, agentOperations, plugins });
  }).pipe(Effect.withSpan("Operator.plugins"));

  const preflight = Effect.fn("Operator.pluginPreflight")(function* (name: PluginName) {
    yield* Effect.annotateCurrentSpan({ plugin: name });
    if (!loads.some((load) => load.origin.name === name)) {
      yield* Effect.logInfo("Preflight refused: no plugin of the instance has this name", {
        plugin: name,
      });
      return yield* PluginNotFoundError.make({ plugin: name });
    }
    if (Option.isNone(supervisor)) {
      yield* Effect.logInfo("Preflight refused: no plugin runs", { plugin: name });
      return yield* BackendUnavailableError.make({
        message: "No plugin runs until the server's runtime starts.",
      });
    }
    const result = yield* supervisor.value.preflight(name);
    yield* Effect.logInfo("Ran a plugin's preflight on demand", {
      plugin: name,
      outcome: Option.getOrElse(
        Option.map(result, ({ outcome }) => outcome),
        () => "none",
      ),
    });
    return Option.getOrNull(Option.map(result, pluginPreflightView));
  });

  return OperatorPlugins.of({ view, preflight });
});

/**
 * The plugins of the instance as the server loaded them, and their preflight on demand. Reads the
 * loaded plugins and the services of the running ones when the context provides them: in setup
 * mode, no plugin runs and none has a preflight.
 */
export class OperatorPlugins extends Context.Service<
  OperatorPlugins,
  {
    /**
     * Lists the plugins in load order, with their manifests, whether each runs, and its last
     * preflight. A member who isn't instance admin gets no plugin.
     */
    readonly view: Effect.Effect<PluginsView>;
    /**
     * Runs the preflight of `name` on demand, as `PluginSupervisor.preflight` does. Fails with
     * `PluginNotFoundError` for a name that no plugin of the instance has, and with
     * `BackendUnavailableError` when no plugin runs, as in setup mode.
     */
    readonly preflight: (
      name: PluginName,
    ) => Effect.Effect<PluginPreflightView | null, PluginNotFoundError | BackendUnavailableError>;
  }
>()("@usine/orchestrator/operator/plugins/plugins/OperatorPlugins") {
  static readonly layer: Layer.Layer<OperatorPlugins, never, CurrentInstance> = Layer.effect(
    OperatorPlugins,
    make,
  );
}
