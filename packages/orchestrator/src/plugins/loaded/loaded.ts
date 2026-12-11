import type { PluginName } from "@usine/core/plugin";
import { Context, Effect, Layer, Option } from "effect";
import { coreFailure, pluginNotLoaded, pluginThroughAdapter } from "../core-messages.ts";
import type { AnyPlugin } from "../registry.ts";
import { SourceFailures } from "../source/failures.ts";

/** Where the server took a plugin from. */
export interface PluginOrigin {
  readonly name: PluginName;
  /** Whether the plugin ships with the server. */
  readonly bundled: boolean;
  /** The package that holds the plugin. */
  readonly package: string;
  /** The package's version, or `None` when the loader couldn't read it. */
  readonly version: Option.Option<string>;
}

/**
 * How the loader ended for one plugin: `Loaded`, `Refused` before any of its code ran, or `Failed`
 * at or after its import. A plugin that failed after its import keeps its manifest.
 */
export type PluginLoad =
  | {
      readonly _tag: "Loaded";
      readonly origin: PluginOrigin;
      readonly plugin: AnyPlugin;
      /** The contract level that the plugin was written for, such as `0.4`. */
      readonly level: string;
      /** The level of the adapter that serves the plugin, or `None` when it needs none. */
      readonly adapter: Option.Option<string>;
    }
  | { readonly _tag: "Refused"; readonly origin: PluginOrigin; readonly reason: string }
  | {
      readonly _tag: "Failed";
      readonly origin: PluginOrigin;
      readonly reason: string;
      readonly plugin: Option.Option<AnyPlugin>;
    };

/** Returns the plugins that `loads` holds as loaded, in order. */
export const loadedPlugins = (loads: ReadonlyArray<PluginLoad>): ReadonlyArray<AnyPlugin> =>
  loads.flatMap((load) => (load._tag === "Loaded" ? [load.plugin] : []));

/** The key of the failure that a plugin that wasn't loaded, or runs through an adapter, shows. */
const LOAD_KEY = "loader:load";

/** What the loader did with each plugin, bundled or declared, in the order it loaded them. */
export class LoadedPlugins extends Context.Service<
  LoadedPlugins,
  { readonly loads: ReadonlyArray<PluginLoad> }
>()("@usine/orchestrator/plugins/loaded/loaded/LoadedPlugins") {
  /** Provides `loads`. */
  static readonly layer = (loads: ReadonlyArray<PluginLoad>): Layer.Layer<LoadedPlugins> =>
    Layer.succeed(LoadedPlugins, { loads });

  /** Provides every plugin of `plugins` as a loaded plugin bundled with the server. */
  static readonly bundled = (plugins: ReadonlyArray<AnyPlugin>): Layer.Layer<LoadedPlugins> =>
    LoadedPlugins.layer(
      plugins.map((plugin) => ({
        _tag: "Loaded",
        origin: {
          name: plugin.name,
          bundled: true,
          package: `@usine/plugin-${plugin.name}`,
          version: Option.none(),
        },
        plugin,
        level: "0",
        adapter: Option.none(),
      })),
    );
}

/**
 * Shows each plugin that the loader didn't load as a failure of that plugin, with the reason, and
 * each plugin that runs through an adapter as a warning that asks for its update.
 */
export const reportLoads = Effect.fn("LoadedPlugins.report")(function* () {
  const { loads } = yield* LoadedPlugins;
  const failures = yield* SourceFailures;
  for (const load of loads) {
    const plugin = load.origin.name;
    if (load._tag === "Loaded") {
      if (Option.isNone(load.adapter)) continue;
      const failure = yield* coreFailure(
        pluginThroughAdapter,
        { plugin, level: load.level, adapter: load.adapter.value },
        { key: LOAD_KEY, severity: "warning" },
      );
      yield* failures.report(plugin, failure);
      continue;
    }
    const failure = yield* coreFailure(
      pluginNotLoaded,
      { plugin, package: load.origin.package, reason: load.reason },
      { key: LOAD_KEY },
    );
    yield* failures.report(plugin, failure);
  }
});
