import type { InstanceDirectory } from "@usine/core/instance";
import { changeBusLayer } from "@usine/core/changes";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { LoadedPlugins, type PluginLoad } from "@usine/orchestrator/plugins/loaded";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { Effect, Layer, Option } from "effect";
import type { InstalledPlugin } from "../plugins/loader.ts";
import { instancePlugins } from "../plugins/plugins.ts";
import { configurationLayer } from "./runtime.ts";

/**
 * Runs `effect` with the configuration store and parser of the instance in `directory`, and closes
 * its database at the end. They know the plugins that the instance declares, and the manifest of
 * `undeclared`. The server checks the settings of `undeclared` against the plugin's tool at the
 * next start, once its secrets are set, so a commit checks only the manifest.
 */
export const withStoredConfiguration = <A, E, R>(
  directory: InstanceDirectory,
  undeclared: Option.Option<InstalledPlugin>,
  effect: Effect.Effect<A, E, R>,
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
    Layer.build,
    Effect.flatMap((context) => Effect.provideContext(effect, context)),
    Effect.scoped,
  );
};
