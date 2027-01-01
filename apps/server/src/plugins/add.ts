import type { PluginName } from "@usine/core/plugin";
import type { InstanceDirectory } from "@usine/core/instance";
import { type Brand, Effect, Option, Predicate, Result, Schema } from "effect";
import semver from "semver";
import { newestVersions, publishedManifests, resolveVersion } from "../registry.ts";
import {
  bundledPluginName,
  compatibility,
  CONTRACT_PACKAGE,
  contractRange,
  declaredPackage,
  type DeclaredPlugin,
  entryRefusal,
  hasContractPeer,
  loadCandidate,
  type LoaderInput,
} from "./loader.ts";
import { declarePlugin, type InstalledPlugin } from "./entry.ts";
import { type StagedPlugins, stagePlugins } from "./folder.ts";
import { bundledPluginPackages, loaderInput, readDeclaredPlugins } from "./plugins.ts";
import { isFromRepository, type PluginSource, sourceText } from "./source.ts";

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
    onNone: () => newestVersions(folder, source.name),
    onSome: (spec) => resolveVersion(folder, source.name, spec).pipe(Effect.map(Array.of)),
  });
  const manifests = yield* publishedManifests(folder, source.name, versions);
  const isRelease = ({ version }: { readonly version: string }) =>
    semver.prerelease(version) === null;
  const preferred = [
    ...manifests.filter(isRelease),
    ...manifests.filter((manifest) => !isRelease(manifest)),
  ];
  const served = preferred.find((manifest) =>
    Option.exists(
      contractRange(manifest),
      (range) => compatibility(range, contract, adapters)._tag !== "Incompatible",
    ),
  );
  yield* Effect.logInfo("Chose the version of a plugin", {
    package: source.name,
    contract,
    versions: manifests.length,
    chosen: served?.version,
  });
  if (served !== undefined) return served.version;
  const newest = preferred[0];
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
) {
  if (source._tag === "Npm") {
    const version = yield* chooseVersion(staged.directory, source, input);
    yield* staged.install({
      spec: `${source.name}@${version}`,
      scripts: source.name,
      without: [],
    });
    return source.name;
  }
  const fromRepository = (specs: Readonly<Record<string, string>>) =>
    Object.keys(specs).filter((name) => isFromRepository(specs[name] ?? "", source.repository));
  // npm keeps the commit of a repository that it has in the lockfile, unless it is a new dependency.
  const installed = yield* staged
    .install({
      spec: sourceText(source),
      scripts: source.repository,
      without: fromRepository(staged.installed.dependencies),
    })
    .pipe(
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
  return name;
});

/** Returns why `plugin` can't take its place among the plugins of the instance, or `None`. */
const conflict = (
  { origin, plugin }: InstalledPlugin,
  installed: Readonly<Record<string, PluginName>>,
  declared: ReadonlyArray<DeclaredPlugin>,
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
    return Option.some(`${holder} is already the plugin ${name}. Run usine plugin remove ${name}.`);
  }
  const renamed = declared.find(
    (candidate) =>
      candidate.name !== name && Option.contains(declaredPackage(candidate.entry), origin.package),
  );
  if (renamed !== undefined) {
    return Option.some(
      `it is now named ${name}, and its entry is ${renamed.name}. Run usine plugin remove ${renamed.name}.`,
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
 * `entry` returns the entry of a plugin that has none, as YAML, or `None` to leave it undeclared.
 * It runs once the plugin is installed, so its failure leaves the plugin installed.
 *
 * Returns the installed plugin, whether it kept an earlier entry, and its entry: `None` when it has
 * none yet, or the failure of `entry` or of storing it.
 */
export const addPlugin = Effect.fn("PluginAdd.add")(function* <E, R>(
  directory: InstanceDirectory,
  source: PluginSource,
  entry: (plugin: InstalledPlugin) => Effect.Effect<Option.Option<string>, E, R>,
) {
  yield* Effect.annotateCurrentSpan({ source: sourceText(source) });
  const declared = yield* readDeclaredPlugins(directory);
  const refuse = (reason: string) =>
    PluginNotInstalledError.make({ source: sourceText(source), reason: sentence(reason) });
  const plugin = yield* Effect.scoped(
    Effect.gen(function* () {
      const staged = yield* stagePlugins(directory);
      const input = { ...(yield* loaderInput(directory, declared)), plugins: staged.directory };
      const packageName = yield* installSource(staged, source, input);
      const load = yield* loadCandidate(input, packageName);
      if (load._tag !== "Loaded") {
        yield* Effect.logInfo("A plugin failed its trial load", {
          package: packageName,
          outcome: load._tag,
          reason: load.reason,
        });
        return yield* refuse(
          source._tag === "Git" && !hasContractPeer(staged.directory, packageName)
            ? NO_PLUGIN
            : load.reason,
        );
      }
      const problem = conflict(load, staged.installed.usine.plugins, declared);
      if (Option.isSome(problem)) return yield* refuse(problem.value);
      yield* staged.commit({
        ...staged.installed.usine.plugins,
        [packageName]: load.origin.name,
      });
      return load;
    }),
  );
  const existing = declared.find(({ name }) => name === plugin.origin.name);
  if (existing !== undefined) {
    const kept = Schema.decodeUnknownOption(Schema.JsonObject)(existing.entry);
    return { plugin, kept: true, entry: Result.succeed(kept) };
  }
  const stored = yield* entry(plugin).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        onSome: (text) => declarePlugin(directory, plugin, text).pipe(Effect.asSome),
      }),
    ),
    Effect.result,
  );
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
