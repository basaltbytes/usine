import type { PluginName } from "@usine/core/plugin";
import type { InstanceDirectory } from "@usine/core/instance";
import { Array as Arr, type Brand, Effect, Option, Predicate, Result, Schema } from "effect";
import {
  MANIFESTS_PER_READ,
  publishedManifests,
  publishedVersions,
  resolveVersion,
} from "../registry.ts";
import { loadKept } from "./kept.ts";
import {
  bundledPluginName,
  compatibility,
  CONTRACT_PACKAGE,
  contractRange,
  declaredPackage,
  type DeclaredPlugin,
  entryRefusal,
  hasContractPeer,
  type InstalledPlugin,
  loadCandidate,
  type LoaderInput,
  pluginHome,
} from "./loader.ts";
import { refuseOlderStore } from "../configuration/stored.ts";
import { type UsineCommand, usineCommand } from "../instance/usine-command.ts";
import { type DeclaredEntry, declarePlugin } from "./entry.ts";
import { readInstallation, readSnapshot, type StagedPlugins, stagePlugins } from "./folder.ts";
import { bundledPluginPackages, loaderInput, readDeclaredPlugins } from "./plugins.ts";
import { isFromRepository, isSameRef, type PluginSource, sourceText } from "./source.ts";

/** A plugin wasn't installed, and the instance is as it was. */
export class PluginNotInstalledError extends Schema.TaggedError<
  PluginNotInstalledError,
  Brand.Brand<"@usine/server/plugins/add/PluginNotInstalledError">
>("@usine/server/PluginNotInstalledError")("PluginNotInstalledError", {
  source: Schema.String,
  reason: Schema.String,
}) {}

const UNREADABLE = "The repository can't be read. Check its name and your access to it.";
const NO_PLUGIN = "The root of the repository has no usine plugin. A subfolder isn't supported.";

/**
 * Returns the version of the npm package `source` to install: the one that its spec names, or the
 * newest one that this server's `@usine/plugin` accepts, a release before a prerelease. Fails
 * before anything is installed when the server serves none.
 */
const chooseVersion = Effect.fn("PluginAdd.chooseVersion")(function* (
  folder: string,
  source: Extract<PluginSource, { readonly _tag: "Npm" }>,
  { contract, adapters }: LoaderInput,
) {
  const versions = yield* Option.match(source.spec, {
    onNone: () => publishedVersions(folder, source.name),
    onSome: (spec) => resolveVersion(folder, source.name, spec).pipe(Effect.map(Array.of)),
  });
  let newest: (Parameters<typeof contractRange>[0] & { readonly version: string }) | undefined;
  for (const batch of Arr.chunksOf(versions, MANIFESTS_PER_READ)) {
    const manifests = yield* publishedManifests(folder, source.name, batch);
    newest ??= manifests[0];
    const served = manifests.find((manifest) =>
      Option.exists(
        contractRange(manifest),
        (range) => compatibility(range, contract, adapters)._tag !== "Incompatible",
      ),
    );
    yield* Effect.logInfo("Looked for a version of a plugin that the server accepts", {
      package: source.name,
      contract,
      published: versions.length,
      read: manifests.length,
      chosen: served?.version,
    });
    if (served !== undefined) return served.version;
  }
  return yield* PluginNotInstalledError.make({
    source: sourceText(source),
    reason: Option.match(newest === undefined ? Option.none() : contractRange(newest), {
      onNone: () => `it has no range on ${CONTRACT_PACKAGE}, so it isn't a usine plugin.`,
      onSome: (range) =>
        `${newest?.version} needs ${CONTRACT_PACKAGE} ${range}, and this server has ${contract}.`,
    }),
  });
});

/** Installs `source` in `staged`, and returns the name of its package. */
const installSource = Effect.fn("PluginAdd.installSource")(function* (
  staged: StagedPlugins,
  source: PluginSource,
  input: LoaderInput,
  usine: UsineCommand,
) {
  if (source._tag === "Npm") {
    const version = yield* chooseVersion(staged.directory, source, input);
    yield* staged.install({
      spec: `${source.name}@${version}`,
      scripts: source.name,
      without: [],
      rewritten: [source.name],
    });
    return source.name;
  }
  const fromRepository = (specs: Readonly<Record<string, string>>) =>
    Object.keys(specs).filter((name) => isFromRepository(specs[name] ?? "", source.repository));
  const replaced = fromRepository(staged.installed.dependencies);
  const known = Object.values(staged.installed.dependencies).some((spec) =>
    isSameRef(spec, source),
  );
  if (known) {
    yield* Effect.logInfo("Installing the commit in the lockfile: the ref is the same", {
      source: sourceText(source),
    });
  }
  // npm reads the ref again for a source that it is given, so the same one comes from the lockfile.
  const installed = yield* (
    known
      ? staged.restore
      : staged.install({
          spec: sourceText(source),
          scripts: source.repository,
          without: replaced,
          rewritten: [],
        })
  ).pipe(
    Effect.catchTag("NpmError", (error) => {
      const reason = error.reason.includes("unknown git error")
        ? UNREADABLE
        : error.reason.includes("package.json")
          ? NO_PLUGIN
          : undefined;
      return Effect.fail(
        reason === undefined
          ? error
          : PluginNotInstalledError.make({ source: sourceText(source), reason }),
      );
    }),
  );
  const [name] = fromRepository(installed);
  if (name === undefined) {
    return yield* PluginNotInstalledError.make({
      source: sourceText(source),
      reason: "npm installed no package from it.",
    });
  }
  const other = replaced.find((packageName) => packageName !== name);
  if (other !== undefined) {
    const names: Readonly<Record<string, PluginName>> = staged.installed.usine.plugins;
    return yield* PluginNotInstalledError.make({
      source: sourceText(source),
      reason: `its package is ${name}, not ${other}. Run ${usine(`plugin remove ${names[other] ?? other}`)} first.`,
    });
  }
  return name;
});

/** Returns why `plugin` can't take its place among the plugins of the instance, or `None`. */
const conflict = (
  { origin, plugin }: InstalledPlugin,
  installed: Readonly<Record<string, PluginName>>,
  declared: ReadonlyArray<DeclaredPlugin>,
  usine: UsineCommand,
): Option.Option<string> => {
  const { name } = origin;
  if (bundledPluginPackages.some((bundled) => bundledPluginName(bundled) === name)) {
    return Option.some(`usine ships with a plugin named ${name}.`);
  }
  const other = Object.keys(installed).find(
    (packageName) => packageName !== origin.package && installed[packageName] === name,
  );
  const entry = declared.find((candidate) => candidate.name === name)?.entry;
  const entryPackage = Option.filter(
    entry === undefined ? Option.none<string>() : declaredPackage(entry),
    (packageName) => packageName !== origin.package,
  );
  const holder = other ?? Option.getOrUndefined(entryPackage);
  if (holder !== undefined) {
    return Option.some(
      `${holder} is already the plugin ${name}. Run ${usine(`plugin remove ${name}`)}.`,
    );
  }
  const renamed = declared.find(
    (candidate) =>
      candidate.name !== name && Option.contains(declaredPackage(candidate.entry), origin.package),
  );
  if (renamed !== undefined) {
    return Option.some(
      `it is now named ${name}, and its entry is ${renamed.name}. Run ${usine(`plugin remove ${renamed.name}`)}.`,
    );
  }
  return entry === undefined
    ? Option.none()
    : Option.map(
        entryRefusal(plugin, false, entry),
        (reason) => `its entry doesn't fit: ${reason}`,
      );
};

/** Ends `text` with a period. */
const sentence = (text: string) => `${text.trim().replace(/\.$/u, "")}.`;

/**
 * Installs the plugin of `source` in the `plugins` folder of the instance, loads it once with the
 * loader's checks, and declares it. Before the checks pass, the installed plugins don't change, and
 * a running server isn't affected at any time.
 *
 * `entry` returns the entry of a plugin that has none, as YAML, or `None` to leave it undeclared,
 * as without an `entry`. It runs once the plugin is installed, so its failure leaves the plugin
 * installed.
 *
 * Returns the installed plugin, whether it kept an earlier entry, and its entry: `None` when it has
 * none yet, or the failure of `entry` or of storing it.
 */
export const addPlugin = Effect.fn("PluginAdd.add")(function* <E, R>(
  directory: InstanceDirectory,
  source: PluginSource,
  entry: Option.Option<(plugin: InstalledPlugin) => Effect.Effect<Option.Option<string>, E, R>>,
) {
  yield* Effect.annotateCurrentSpan({ source: sourceText(source) });
  const snapshot = yield* readSnapshot(directory);
  const declared = yield* readDeclaredPlugins(directory);
  const usine = yield* usineCommand(directory);
  const refuse = (reason: string) =>
    PluginNotInstalledError.make({ source: sourceText(source), reason: sentence(reason) });
  const { plugin, installation } = yield* Effect.scoped(
    Effect.gen(function* () {
      const staged = yield* stagePlugins(directory, snapshot);
      const input = { ...(yield* loaderInput(directory, declared)), plugins: staged.directory };
      const packageName = yield* installSource(staged, source, input, usine);
      const load = yield* loadCandidate(input, packageName);
      if (load._tag !== "Loaded") {
        yield* Effect.logInfo("A plugin failed its trial load", {
          package: packageName,
          outcome: load._tag,
          reason: load.reason,
        });
        return yield* refuse(
          source._tag === "Git" && !Option.exists(pluginHome(input, packageName), hasContractPeer)
            ? NO_PLUGIN
            : load.reason,
        );
      }
      const installed = staged.installed.usine.plugins;
      const keptRefusal = yield* loadKept(directory, staged, packageName);
      return yield* staged.commit({
        names: { ...installed, [packageName]: load.origin.name },
        // The entries can have changed while npm ran.
        check: Effect.gen(function* () {
          const latest = yield* readDeclaredPlugins(directory);
          const problem = conflict(load, installed, latest, usine);
          if (Option.isSome(problem)) return yield* refuse(problem.value);
          const kept = yield* keptRefusal(latest);
          if (Option.isSome(kept)) return yield* refuse(kept.value);
          // Storing the entry opens the configuration store, and would fail once it's installed.
          if (Option.isSome(entry) && !latest.some(({ name }) => name === load.origin.name)) {
            yield* refuseOlderStore(directory);
          }
        }),
        last: readInstallation(directory, packageName).pipe(
          Effect.map((installation) => ({ plugin: load, installation })),
        ),
      });
    }),
  );
  const latest = yield* readDeclaredPlugins(directory);
  const existing = latest.find(({ name }) => name === plugin.origin.name);
  if (existing !== undefined) {
    const kept = Schema.decodeUnknownOption(Schema.JsonObject)(existing.entry);
    return {
      plugin,
      kept: true,
      entry: Result.succeed(
        Option.map(kept, (entry): DeclaredEntry => ({ entry, importedFolder: false })),
      ),
    };
  }
  const stored = yield* Option.match(entry, {
    onNone: () => Effect.succeedNone,
    onSome: (write) => declarePlugin(directory, plugin, installation, write(plugin)),
  }).pipe(Effect.result);
  return { plugin, kept: false, entry: stored };
});

const SecretVariables = Schema.Struct({
  secrets: Schema.Record(Schema.String, Schema.String),
});

/** Returns the environment variables that `entry` maps secrets to. */
export const secretVariables = (entry: Schema.JsonObject): ReadonlyArray<string> =>
  Option.match(Schema.decodeUnknownOption(SecretVariables)(entry), {
    onNone: () => [],
    onSome: ({ secrets }) => [...new Set(Object.values(secrets).filter(Predicate.isString))],
  });
