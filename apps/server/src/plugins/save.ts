import {
  type ConfigurationCommit,
  ConfigurationInvalid,
  ConfigurationStore,
} from "@usine/config/configuration";
import { PluginEntryFromYaml, pluginEntryProblems } from "@usine/config/plugin";
import { ConfigFileError, InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { PluginName } from "@usine/core/plugin";
import { importedPlugin } from "@usine/orchestrator/plugins/loaded";
import { type AnyPlugin, knownPlugin } from "@usine/orchestrator/plugins/registry";
import { Array as Arr, Effect, Equal, Option, Schema } from "effect";
import { PluginCommandError } from "./command.ts";
import { exclusively, type Installation, readInstallation } from "./folder.ts";
import {
  bundledPluginName,
  declaredPackage,
  type DeclaredPlugin,
  loadUndeclared,
} from "./loader.ts";
import { bundledPluginPackages, loaderInput, readDeclaredPlugins } from "./plugins.ts";

/** The install of each plugin package that a command read, by package. */
export type ReadInstallations = ReadonlyMap<string, Option.Option<Installation>>;

/** Returns the install of each plugin package that an entry of the instance names, by package. */
export const declaredInstallations = Effect.fn("PluginSave.installations")(function* (
  directory: InstanceDirectory,
) {
  const declared = yield* readDeclaredPlugins(directory);
  const packages = declared.flatMap(({ entry }) => Option.toArray(declaredPackage(entry)));
  const installations = yield* Effect.forEach(packages, (packageName) =>
    readInstallation(directory, packageName).pipe(
      Effect.map((installation) => [packageName, installation] as const),
    ),
  );
  return new Map(installations);
});

/** Returns the problems of a declared entry against the manifest of `plugin`. */
const entryProblems = (
  declared: DeclaredPlugin,
  plugin: Option.Option<AnyPlugin>,
): ReadonlyArray<ConfigFileError> => {
  const name = Schema.decodeOption(PluginName)(declared.name);
  const entry = Schema.decodeUnknownOption(PluginEntryFromYaml)(declared.entry);
  // The parser of the configuration refuses these.
  if (Option.isNone(name) || Option.isNone(entry)) return [];
  const catalog = {
    plugins: Option.toArray(plugin).map((manifest) => knownPlugin(manifest, false)),
    bundled: bundledPluginPackages.map((bundled) => PluginName.make(bundledPluginName(bundled))),
  };
  return pluginEntryProblems(catalog, name.value, entry.value).map(({ path, message }) =>
    ConfigFileError.make({
      file: InstancePath.make("usine.yaml"),
      stage: "schema",
      expression: Option.none(),
      message: `plugins.${[name.value, ...path].join(".")}: ${message}`,
    }),
  );
};

/**
 * Commits `request`. Each plugin entry that it adds or changes is checked against the plugin that
 * is installed at the moment of the commit, while no other command changes the plugins. An entry
 * whose package isn't installed is kept as written. `installations` has the installs from before
 * the command loaded their manifests.
 *
 * Fails, and stores nothing, when an entry doesn't match the manifest of its plugin, or when the
 * install of its plugin changed since the command read it. Can't be interrupted once it has the
 * lock on the plugins.
 */
export const commitEntries = Effect.fn("PluginSave.commit")(function* (
  directory: InstanceDirectory,
  installations: ReadInstallations,
  request: ConfigurationCommit,
) {
  const store = yield* ConfigurationStore;
  const entries = request.changes.flatMap(({ key, after }) =>
    key.kind === "plugin" && Option.isSome(after)
      ? [{ name: key.identifier, entry: after.value }]
      : [],
  );
  if (entries.length === 0) return yield* store.commit(request);
  yield* Effect.annotateCurrentSpan({ plugins: entries.map(({ name }) => name) });
  const input = yield* loaderInput(directory, []);
  // A plugin can take long to load, so the lock isn't held yet.
  const read = yield* Effect.forEach(
    entries,
    Effect.fnUntraced(function* (declared) {
      const packageName = declaredPackage(declared.entry);
      if (Option.isNone(packageName)) {
        return { declared, unchanged: Effect.succeed(true), plugin: Option.none<AnyPlugin>() };
      }
      const current = readInstallation(directory, packageName.value);
      const installation = installations.get(packageName.value) ?? (yield* current);
      const load = yield* loadUndeclared(input, packageName.value);
      return {
        declared,
        unchanged: Effect.map(current, (latest) => Equal.equals(latest, installation)),
        plugin: importedPlugin(load),
      };
    }),
  );
  const check = Effect.gen(function* () {
    for (const { declared, unchanged } of read) {
      if (yield* unchanged) continue;
      const { name } = declared;
      yield* Effect.logInfo("Refused an entry: another command changed the plugin first", {
        plugin: name,
      });
      return yield* PluginCommandError.make({
        message: `Another command changed ${name}. Its entry wasn't saved.`,
      });
    }
    const problems = read.flatMap(({ declared, plugin }) => entryProblems(declared, plugin));
    if (Arr.isReadonlyArrayNonEmpty(problems)) {
      yield* Effect.logInfo("Refused an entry that doesn't match the installed plugin", {
        problems: problems.map(({ message }) => message),
      });
      return yield* ConfigurationInvalid.make({ problems });
    }
  });
  return yield* exclusively(
    directory,
    Effect.uninterruptible(check.pipe(Effect.andThen(store.commit(request)))),
  );
});
