import {
  ConfigurationInvalid,
  ConfigurationStoreError,
  StaleRevision,
} from "@usine/config/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { EnginePersistenceError } from "@usine/engine/engine";
import {
  type Brand,
  Config,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  PlatformError,
  Result,
  Schema,
} from "effect";
import { CliVersionError } from "../cli.ts";
import { ConfigCommandError } from "../configuration/command.ts";
import { editText } from "../configuration/editor.ts";
import { readManifest } from "../instance/manifest.ts";
import { probeInstance } from "../instance/state.ts";
import { type UsineCommand, usineCommand } from "../instance/usine-command.ts";
import { addPlugin, secretVariables } from "./add.ts";
import {
  type PluginAddCommand,
  type PluginCommand,
  PluginCommandError,
  type PluginRemoveCommand,
} from "./command.ts";
import { type DeclaredEntry, declarePlugin, entryTemplate, inEntryFile } from "./entry.ts";
import { PluginsFolderError, readInstallation } from "./folder.ts";
import {
  installArguments,
  type ListedPlugin,
  pluginName,
  readPlugins,
  sourceLabel,
  unloadedPlugins,
} from "./list.ts";
import { bundledPluginName, type InstalledPlugin, loadCandidate } from "./loader.ts";
import { bundledPluginPackages, loaderInput, readDeclaredPlugins } from "./plugins.ts";
import { removePlugin } from "./remove.ts";
import { parsePluginSource } from "./source.ts";

const howToDeclare = (usine: UsineCommand, name: string) =>
  `Run ${usine(`config edit plugin ${name}`)} to declare it.`;

/** Whether `usine up` runs in `directory`, also when its lock can't be read. */
const isRunning = Effect.fn("Cli.pluginInstanceRuns")(function* (directory: InstanceDirectory) {
  yield* Effect.annotateCurrentSpan({ directory });
  return yield* probeInstance(directory).pipe(
    Effect.map(({ _tag }) => _tag !== "Stopped"),
    Effect.catchTag("InstanceLockError", ({ reason }) =>
      Effect.logWarning("The instance lock can't be read; the instance counts as running", {
        directory,
        reason,
      }).pipe(Effect.as(true)),
    ),
  );
});

/** Opens the entry of `plugin` in the editor. Returns `None` when the admin doesn't save it. */
const editEntry = Effect.fn("Cli.editPluginEntry")(function* (plugin: InstalledPlugin) {
  const template = yield* entryTemplate(plugin.plugin, plugin.origin.package);
  const { text, saved } = yield* Effect.scoped(editText(template, "yaml"));
  return saved ? Option.some(text) : Option.none<string>();
});

/**
 * Prints what is left to do for a declared plugin: the variables of its secrets that the
 * environment doesn't set, and the command that loads it. Says first when its entry was stored
 * together with the files of the instance folder.
 */
const printDeclared = Effect.fn("Cli.printDeclared")(function* (
  directory: InstanceDirectory,
  usine: UsineCommand,
  { entry, importedFolder }: DeclaredEntry,
) {
  yield* Effect.annotateCurrentSpan({ directory });
  if (importedFolder) {
    yield* Console.log(`Stored usine.yaml. Change it with ${usine("config")} from now on.`);
  }
  const unset = yield* Effect.filter(secretVariables(entry), (variable) =>
    Config.option(Config.String(variable)).pipe(Effect.orDie, Effect.map(Option.isNone)),
  );
  if (unset.length > 0) yield* Console.log(`Set ${unset.join(", ")} in .env.`);
  const running = yield* isRunning(directory);
  yield* Console.log(`Run ${usine(running ? "restart" : "up")} to load it.`);
});

const isConfigurationInvalid = Schema.is(ConfigurationInvalid);

/** Why {@link declarePlugin} stored no entry that the editor or a file gave. */
const DeclareFailure = Schema.Union([
  CliVersionError,
  ConfigCommandError,
  ConfigurationInvalid,
  ConfigurationStoreError,
  EnginePersistenceError,
  Schema.declare(PlatformError.isPlatformError),
  PluginCommandError,
  PluginsFolderError,
  StaleRevision,
]);

/** A plugin is installed, and its entry wasn't stored. */
export class PluginNotDeclaredError extends Schema.TaggedError<
  PluginNotDeclaredError,
  Brand.Brand<"@usine/server/plugins/cli/PluginNotDeclaredError">
>("@usine/server/PluginNotDeclaredError")("PluginNotDeclaredError", {
  failure: DeclareFailure,
  /** The command that declares the plugin, as a sentence. */
  next: Schema.String,
}) {}

const add = Effect.fn("Cli.pluginAdd")(function* (
  directory: InstanceDirectory,
  command: PluginAddCommand,
) {
  const source = parsePluginSource(command.source);
  if (Option.isNone(source)) {
    return yield* PluginCommandError.make({
      message: `${command.source} isn't an npm package or a GitHub repository.`,
    });
  }
  const wanted = source.value;
  if (wanted._tag === "Npm" && bundledPluginPackages.some((bundled) => bundled === wanted.name)) {
    // A log entry would repeat the error that the command prints.
    yield* Effect.annotateCurrentSpan({ package: wanted.name, refused: "bundled" });
    return yield* PluginCommandError.make({
      message: `${bundledPluginName(wanted.name)} ships with usine.`,
    });
  }
  const usine = yield* usineCommand(directory);
  const given = yield* Effect.transposeOption(
    Option.map(command.entry, (file) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        return yield* fileSystem.readFileString(path.resolve(directory, file));
      }).pipe(
        Effect.mapError((error) =>
          PluginCommandError.make({ message: `Could not read ${file}: ${error.message}` }),
        ),
      ),
    ),
  );
  yield* Console.log(
    "Installing runs the package's install scripts, and the plugin runs inside the server.",
  );
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const writeEntry = Option.match(given, {
    onNone: () => (interactive ? Option.some(editEntry) : Option.none()),
    onSome: (text) => Option.some(() => Effect.succeedSome(text)),
  });
  const { plugin, kept, entry } = yield* addPlugin(directory, wanted, writeEntry);
  const { name, version } = plugin.origin;
  yield* Console.log(`Installed ${[name, ...Option.toArray(version)].join(" ")}.`);
  if (Result.isFailure(entry)) {
    const failure =
      Option.isSome(command.entry) && isConfigurationInvalid(entry.failure)
        ? inEntryFile(entry.failure, name, command.entry.value)
        : entry.failure;
    return yield* PluginNotDeclaredError.make({ failure, next: howToDeclare(usine, name) });
  }
  if (kept && Option.isSome(given)) {
    yield* Console.log(
      `The entry of ${name} is unchanged. Run ${usine(`config edit plugin ${name}`)} to change it.`,
    );
  }
  if (Option.isNone(entry.success)) return yield* Console.log(howToDeclare(usine, name));
  yield* printDeclared(directory, usine, entry.success.value);
});

/** Returns `rows` as lines whose columns line up. */
const table = (rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
};

const list = Effect.fn("Cli.pluginList")(function* (directory: InstanceDirectory) {
  const plugins = yield* readPlugins(directory);
  const unloaded = yield* unloadedPlugins(directory);
  const usine = yield* usineCommand(directory);
  const row = (plugin: ListedPlugin) => [
    plugin.name,
    plugin.package,
    Option.getOrElse(plugin.version, () => "-"),
    sourceLabel(plugin),
    plugin.declared ? "yes" : "no",
    unloaded.has(plugin.name) ? "not loaded" : "",
  ];
  const lines = table([
    // The last column, without a header, marks the plugins that aren't loaded.
    ["NAME", "PACKAGE", "VERSION", "SOURCE", "DECLARED", ""],
    ...plugins.map(row),
  ]);
  const missing = plugins
    .filter(({ installed }) => !installed)
    .map((plugin) => `${plugin.name} isn't installed. Run ${usine(installArguments(plugin))}.`);
  yield* Effect.forEach([...lines, ...missing], (line) => Console.log(line), { discard: true });
});

const remove = Effect.fn("Cli.pluginRemove")(function* (
  directory: InstanceDirectory,
  command: PluginRemoveCommand,
) {
  const name = pluginName(command.name);
  if (Option.isNone(name)) {
    return yield* PluginCommandError.make({ message: `No plugin is named ${command.name}.` });
  }
  const left = yield* removePlugin(directory, name.value);
  yield* Console.log(`Removed ${name.value}.`);
  if (Option.isSome(left)) {
    const manifest = yield* readManifest(directory);
    const manager = Option.match(manifest, {
      onNone: () => "npm",
      onSome: ({ packageManager }) => packageManager,
    });
    yield* Console.log(`Run ${manager} remove ${left.value} to remove the package.`);
  }
  if (!(yield* isRunning(directory))) return;
  const usine = yield* usineCommand(directory);
  yield* Console.log(`Run ${usine("restart")} to unload it.`);
});

/** Runs a `usine plugin` command in the instance folder `directory`. */
export const pluginCommand = Effect.fn("Cli.plugin")(function* (
  directory: InstanceDirectory,
  command: PluginCommand,
) {
  switch (command._tag) {
    case "PluginAddCommand":
      return yield* add(directory, command);
    case "PluginListCommand":
      return yield* list(directory);
    case "PluginRemoveCommand":
      return yield* remove(directory, command);
  }
});

/**
 * Creates the entry of the plugin `name` in the editor, when the plugin is installed and the
 * instance doesn't declare it. Returns whether it is such a plugin.
 */
export const declareInEditor = Effect.fn("Cli.declarePlugin")(function* (
  directory: InstanceDirectory,
  name: string,
) {
  const declared = yield* readDeclaredPlugins(directory);
  const plugins = yield* readPlugins(directory);
  const plugin = plugins.find(
    (candidate) => candidate.name === name && candidate.place !== "server" && !candidate.declared,
  );
  if (plugin === undefined) return false;
  const installation = yield* readInstallation(directory, plugin.package);
  const input = yield* loaderInput(directory, declared);
  const load = yield* loadCandidate(input, plugin.package);
  if (load._tag !== "Loaded") {
    return yield* PluginCommandError.make({ message: `${name} doesn't load: ${load.reason}.` });
  }
  const entry = yield* declarePlugin(directory, load, installation, editEntry(load));
  if (Option.isNone(entry)) {
    yield* Console.log("No configuration changes.");
    return true;
  }
  yield* Console.log(`Declared ${load.origin.name}.`);
  const usine = yield* usineCommand(directory);
  yield* printDeclared(directory, usine, entry.value);
  return true;
});
