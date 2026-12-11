import { Layer, Option } from "effect";
import { LoadedPlugins } from "../../src/plugins/loaded/loaded.ts";
import { type AnyPlugin, PluginRegistry } from "../../src/plugins/registry.ts";

/** Provides each plugin of `plugins` as loaded and bundled with the server. */
export const loadedBundled = (plugins: ReadonlyArray<AnyPlugin>): Layer.Layer<LoadedPlugins> =>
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

/**
 * Provides the registry of `plugins`, each loaded and bundled with the server, with the catalogs
 * of their streams and settings.
 */
export const bundledRegistry = (plugins: ReadonlyArray<AnyPlugin>) =>
  PluginRegistry.loaded.pipe(Layer.provide(loadedBundled(plugins)));
