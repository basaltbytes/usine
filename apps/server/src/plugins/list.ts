import { createRequire } from "node:module";
import type { InstanceDirectory } from "@usine/core/instance";
import { PluginName } from "@usine/core/plugin";
import { Effect, Option, Path, Schema } from "effect";
import { pluginDependencies, readPluginsManifest } from "./folder.ts";
import {
  bundledPluginName,
  declaredPackage,
  type DeclaredPlugin,
  hasContractPeer,
  installedVersion,
  listedDependencies,
  pluginsFolder,
} from "./loader.ts";
import { bundledPluginPackages, readDeclaredPlugins, serverModule } from "./plugins.ts";
import { isGitSpec } from "./source.ts";

/** What installed a plugin. */
type PluginPlace = "server" | "plugins" | "instance";

/** A plugin that ships with the server or is installed in the instance. */
export interface ListedPlugin {
  readonly name: string;
  readonly package: string;
  readonly version: Option.Option<string>;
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

/** Returns the command that installs `plugin` in the `plugins` folder at the version it has. */
const addCommand = (plugin: ListedPlugin): string =>
  `usine plugin add ${Option.getOrElse(Option.filter(plugin.spec, isGitSpec), () =>
    [plugin.package, ...Option.toArray(plugin.version)].join("@"),
  )}`;

/**
 * Returns the plugins that ship with the server, those that usine installed, and those that the
 * instance's own `package.json` lists, for an instance that declares `declared`. Reads no plugin
 * code: an undeclared package of the instance's `package.json` has the name that its package name
 * ends with.
 */
const listPlugins = Effect.fn("Plugins.list")(function* (
  directory: InstanceDirectory,
  declared: ReadonlyArray<DeclaredPlugin>,
) {
  const path = yield* Path.Path;
  const manifest = yield* readPluginsManifest(directory);
  const declaredNames = new Set(declared.map(({ name }) => name));
  const declaredName = (packageName: string) =>
    declared.find(({ entry }) => Option.contains(declaredPackage(entry), packageName))?.name;
  const serverRequire = createRequire(serverModule);
  const pluginsRequire = createRequire(path.join(pluginsFolder(directory), "package.json"));
  const instanceRequire = createRequire(path.join(directory, "package.json"));

  const bundled = bundledPluginPackages.map((packageName): ListedPlugin => {
    const name = bundledPluginName(packageName);
    return {
      name,
      package: packageName,
      version: installedVersion(serverRequire, packageName),
      place: "server",
      spec: Option.none(),
      declared: declaredNames.has(name),
    };
  });
  const installed = Object.entries(pluginDependencies(manifest)).map(
    ([packageName, spec]): ListedPlugin => {
      const name = manifest.usine.plugins[packageName] ?? bundledPluginName(packageName);
      return {
        name,
        package: packageName,
        version: installedVersion(pluginsRequire, packageName),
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
      if (entryName === undefined && !hasContractPeer(directory, packageName)) return [];
      return [
        {
          name: entryName ?? bundledPluginName(packageName),
          package: packageName,
          version: installedVersion(instanceRequire, packageName),
          place: "instance",
          spec: Option.some(spec),
          declared: entryName !== undefined,
        },
      ];
    },
  );
  return [...bundled, ...installed, ...own];
});

/** Returns {@link listPlugins} for what the instance in `directory` declares. */
export const readPlugins = Effect.fn("Plugins.read")(function* (directory: InstanceDirectory) {
  const declared = yield* readDeclaredPlugins(directory);
  return yield* listPlugins(directory, declared);
});

/** Logs, for each declared plugin of the instance's own `package.json`, the command that moves it. */
export const logInstancePackages = Effect.fn("Plugins.logInstancePackages")(
  function* (directory: InstanceDirectory) {
    for (const plugin of yield* readPlugins(directory)) {
      if (plugin.place !== "instance" || !plugin.declared) continue;
      yield* Effect.logInfo(
        `The plugin ${plugin.name} loads from the instance's package.json. To move it, run ${addCommand(plugin)}`,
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
