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
  pluginHome,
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

/** Returns the plugin entries that `changes` adds or changes. */
const savedEntries = (changes: ConfigurationCommit["changes"]): ReadonlyArray<DeclaredPlugin> =>
  changes.flatMap(({ key, after }) =>
    key.kind === "plugin" && Option.isSome(after)
      ? [{ name: key.identifier, entry: after.value }]
      : [],
  );

/**
 * Loads the plugin of each entry that `request` adds or changes. Returns the check of
 * {@link commitEntries}, to run before the commit while no other command changes the plugins.
 */
export const loadEntries = Effect.fn("PluginSave.load")(function* (
  directory: InstanceDirectory,
  installations: ReadInstallations,
  request: ConfigurationCommit,
) {
  const entries = savedEntries(request.changes);
  yield* Effect.annotateCurrentSpan({ plugins: entries.map(({ name }) => name) });
  const input = yield* loaderInput(directory, []);
  // A plugin can take long to load, so the lock isn't held yet.
  const read = yield* Effect.forEach(
    entries,
    Effect.fnUntraced(function* (declared) {
      const packageName = declaredPackage(declared.entry);
      if (Option.isNone(packageName)) {
        return {
          declared,
          unchanged: Effect.succeed(true),
          plugin: Option.none<AnyPlugin>(),
          unreadable: Option.none<string>(),
        };
      }
      const current = readInstallation(directory, packageName.value);
      const installation = installations.get(packageName.value) ?? (yield* current);
      const installed = Option.exists(
        pluginHome(input, packageName.value),
        (home) => home.managed && Option.isSome(home.package),
      );
      const load = yield* loadUndeclared(input, packageName.value);
      const plugin = importedPlugin(load);
      return {
        declared,
        unchanged: Effect.map(current, (latest) => Equal.equals(latest, installation)),
        plugin,
        unreadable:
          installed && load._tag !== "Loaded" && Option.isNone(plugin)
            ? Option.some(load.reason)
            : Option.none<string>(),
      };
    }),
  );
  return Effect.fn("PluginSave.check")(function* () {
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
    for (const { declared, unreadable } of read) {
      if (Option.isNone(unreadable)) continue;
      const { name } = declared;
      yield* Effect.logInfo("Refused an entry: the installed plugin doesn't load", {
        plugin: name,
        reason: unreadable.value,
      });
      return yield* PluginCommandError.make({
        message: `The entry of ${name} wasn't saved. The installed plugin doesn't load: ${unreadable.value}`,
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
});

/**
 * Commits `request`. Each plugin entry that it adds or changes is checked against the plugin that
 * is installed at the moment of the commit, while no other command changes the plugins. An entry
 * whose package isn't installed is kept as written, and so is one whose package only the
 * instance's own `package.json` lists and that has no readable manifest. `installations` has the
 * installs from before the command loaded their manifests.
 *
 * Fails, and stores nothing, when an entry doesn't match the manifest of its plugin, when its
 * package is in the `plugins` folder and its manifest can't be read, or when the install of its
 * plugin changed since the command read it. Can't be interrupted once it has the lock on the
 * plugins.
 */
export const commitEntries = Effect.fn("PluginSave.commit")(function* (
  directory: InstanceDirectory,
  installations: ReadInstallations,
  request: ConfigurationCommit,
) {
  const store = yield* ConfigurationStore;
  if (savedEntries(request.changes).length === 0) return yield* store.commit(request);
  const check = yield* loadEntries(directory, installations, request);
  return yield* exclusively(
    directory,
    Effect.uninterruptible(check().pipe(Effect.andThen(store.commit(request)))),
  );
});
