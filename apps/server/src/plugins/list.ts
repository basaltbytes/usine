import { createRequire } from "node:module";
import type { InstanceDirectory } from "@usine/core/instance";
import { PluginName } from "@usine/core/plugin";
import { Effect, Option, Schema } from "effect";
import { readUnloadedPlugins } from "../instance/operator-api.ts";
import { probeInstance } from "../instance/state.ts";
import { usineCommand } from "../instance/usine-command.ts";
import { pluginDependencies, readPluginsManifest } from "./folder.ts";
import {
  bundledPluginName,
  declaredPackage,
  type DeclaredPlugin,
  hasContractPeer,
  homeVersion,
  installedVersion,
  listedDependencies,
  loadPlugins,
  loadUndeclared,
  pluginHome,
} from "./loader.ts";
import {
  bundledPluginPackages,
  loaderInput,
  readDeclaredPlugins,
  serverModule,
} from "./plugins.ts";
import { addArguments, isGitSpec } from "./source.ts";

/** What installed a plugin. */
type PluginPlace = "server" | "plugins" | "instance";

/** A plugin that ships with the server or is installed in the instance. */
export interface ListedPlugin {
  readonly name: string;
  readonly package: string;
  readonly version: Option.Option<string>;
  /** Whether the package is on disk. A `package.json` can list one that isn't. */
  readonly installed: boolean;
  readonly place: PluginPlace;
  /** The package's spec in the `package.json` that lists it, or `None` for a bundled plugin. */
  readonly spec: Option.Option<string>;
  readonly declared: boolean;
}

/** Returns what `usine plugin list` shows as the source of `plugin`. */
export const sourceLabel = ({ place, spec }: ListedPlugin): string => {
  if (place === "server") return "bundled";
  if (place === "instance") return "instance package.json";
  return Option.getOrElse(Option.filter(spec, isGitSpec), () => "npm");
};

/** Returns the arguments of `usine` that install `plugin` in `plugins` at the version it has. */
export const installArguments = (plugin: ListedPlugin): string =>
  addArguments(
    plugin.package,
    Option.filter(plugin.spec, isGitSpec).pipe(
      Option.orElse(() => plugin.version),
      Option.orElse(() => plugin.spec),
      Option.getOrElse(() => ""),
    ),
  );

/**
 * Returns the plugins that ship with the server, those that usine installed, and those that the
 * instance's own `package.json` lists, for an instance that declares `declared`. Reads no plugin
 * code: an undeclared package of the instance's `package.json` has its package name as its name.
 */
const listPlugins = Effect.fn("Plugins.list")(function* (
  directory: InstanceDirectory,
  declared: ReadonlyArray<DeclaredPlugin>,
) {
  const manifest = yield* readPluginsManifest(directory);
  const names: Readonly<Record<string, PluginName>> = manifest.usine.plugins;
  const declaredNames = new Set(declared.map(({ name }) => name));
  const declaredName = (packageName: string) =>
    declared.find(({ entry }) => Option.contains(declaredPackage(entry), packageName))?.name;
  const serverRequire = createRequire(serverModule);

  const bundled = bundledPluginPackages.map((packageName): ListedPlugin => {
    const name = bundledPluginName(packageName);
    return {
      name,
      package: packageName,
      version: installedVersion(serverRequire, packageName),
      installed: true,
      place: "server",
      spec: Option.none(),
      declared: declaredNames.has(name),
    };
  });
  const installed = Object.entries(pluginDependencies(manifest)).map(
    ([packageName, spec]): ListedPlugin => {
      const name = names[packageName] ?? packageName;
      const home = pluginHome({ directory }, packageName);
      return {
        name,
        package: packageName,
        version: Option.flatMap(home, homeVersion),
        installed: Option.exists(home, (found) => Option.isSome(found.package)),
        place: "plugins",
        spec: Option.some(spec),
        declared: declaredNames.has(name),
      };
    },
  );
  const known = new Set([...bundled, ...installed].map((plugin) => plugin.package));
  const own = Object.entries(listedDependencies(directory)).flatMap(
    ([packageName, spec]): ReadonlyArray<ListedPlugin> => {
      const entryName = declaredName(packageName);
      if (known.has(packageName)) return [];
      const home = pluginHome({ directory }, packageName);
      if (entryName === undefined && !Option.exists(home, hasContractPeer)) return [];
      return [
        {
          name: entryName ?? packageName,
          package: packageName,
          version: Option.flatMap(home, homeVersion),
          installed: Option.exists(home, (found) => Option.isSome(found.package)),
          place: "instance",
          spec: Option.some(spec),
          declared: entryName !== undefined,
        },
      ];
    },
  );
  return [...bundled, ...installed, ...own];
});

/**
 * Returns {@link listPlugins} for what the instance in `directory` declares. Imports each undeclared
 * package of the instance's `package.json` for the name in its manifest: nothing else records it.
 * A package that doesn't load keeps its package name.
 */
export const readPlugins = Effect.fn("Plugins.read")(function* (directory: InstanceDirectory) {
  const declared = yield* readDeclaredPlugins(directory);
  const plugins = yield* listPlugins(directory, declared);
  const input = yield* loaderInput(directory, declared);
  return yield* Effect.forEach(
    plugins,
    Effect.fnUntraced(function* (plugin) {
      if (plugin.place !== "instance" || plugin.declared) return plugin;
      const load = yield* loadUndeclared(input, plugin.package);
      if (load._tag === "Loaded") return { ...plugin, name: load.origin.name };
      yield* Effect.logInfo("An undeclared plugin doesn't load; its package names it", {
        package: plugin.package,
        reason: load.reason,
      });
      return plugin;
    }),
  );
});

/**
 * Returns the names of the plugins that the instance in `directory` doesn't load: those that its
 * running server reports, or, when no server answers, those that the loader refuses or fails now.
 */
export const unloadedPlugins = Effect.fn("Plugins.unloaded")(function* (
  directory: InstanceDirectory,
) {
  const state = yield* probeInstance(directory);
  if (state._tag === "Running") {
    const reported = yield* readUnloadedPlugins(state.record.launch.port, directory).pipe(
      Effect.tapError((error) =>
        Effect.logInfo("The running instance doesn't list its plugins; loading them to check", {
          errorTag: error._tag,
        }),
      ),
      Effect.option,
    );
    if (Option.isSome(reported)) return new Set<string>(reported.value);
  }
  const declared = yield* readDeclaredPlugins(directory);
  const input = yield* loaderInput(directory, declared);
  const loads = yield* loadPlugins(input);
  return new Set<string>(
    loads.flatMap(({ _tag, origin }) => (_tag === "Loaded" ? [] : [origin.name])),
  );
});

/** Logs, for each declared plugin of the instance's own `package.json`, the command that moves it. */
export const logInstancePackages = Effect.fn("Plugins.logInstancePackages")(
  function* (directory: InstanceDirectory) {
    const declared = yield* readDeclaredPlugins(directory);
    for (const plugin of yield* listPlugins(directory, declared)) {
      if (plugin.place !== "instance" || !plugin.declared) continue;
      const usine = yield* usineCommand(directory);
      yield* Effect.logInfo(
        `The plugin ${plugin.name} loads from the instance's package.json. To move it, run ${usine(installArguments(plugin))}`,
      );
    }
  },
  (effect) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not list the plugins of the instance's package.json", {
          errorTag: error._tag,
        }),
      ),
      Effect.ignore,
    ),
);

/** `text` as a plugin name, or `None`. */
export const pluginName = Schema.decodeUnknownOption(PluginName);
