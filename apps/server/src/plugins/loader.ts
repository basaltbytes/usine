// The loader resolves packages as Node's own module resolution does, synchronously, before it
// imports any of them.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginEntryFromYaml, pluginEntryProblems } from "@usine/config/plugin";
import { PluginName } from "@usine/core/plugin";
import { FIRST_ADAPTING_MAJOR, type PluginAdapter } from "@usine/orchestrator/plugins/adapters";
import {
  loadedPlugins,
  type PluginLoad,
  type PluginOrigin,
} from "@usine/orchestrator/plugins/loaded";
import { admitPlugins, type AnyPlugin, knownPlugin } from "@usine/orchestrator/plugins/registry";
import { manifestJson } from "@usine/plugin/manifest";
import { Cause, Duration, Effect, Layer, Option, Predicate, Result, Schema } from "effect";
import { resolve as resolveImport } from "import-meta-resolve";
import semver from "semver";
import { usineCommand } from "../instance/usine-command.ts";
import { addArguments } from "./source.ts";

/** The package of the plugin contract, whose version is the contract's level. */
export const CONTRACT_PACKAGE = "@usine/plugin";

/** The packages that a plugin must share with the server, beside those of the host services. */
const SHARED_PACKAGES = ["effect", CONTRACT_PACKAGE] as const;

/** Returns every package that a plugin must share with a server that provides `hostServices`. */
export const sharedPackages = (
  hostServices: ReadonlyMap<string, string>,
): ReadonlyArray<string> => [...SHARED_PACKAGES, ...hostServices.values()];

/** The folder of the instance that usine installs plugins in. */
export const pluginsFolder = (directory: string): string => join(directory, "plugins");

/** The fields of a plugin package's `package.json` that the loader reads. */
const PackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

type PackageManifest = typeof PackageManifest.Type;

const decodeManifest = Schema.decodeUnknownResult(Schema.fromJsonString(PackageManifest));

/** The field of the instance's `package.json` that the loader reads; the scaffold writes no name. */
const InstanceManifest = Schema.Struct({
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const decodeInstanceManifest = Schema.decodeUnknownResult(Schema.fromJsonString(InstanceManifest));

/** A plugin that the instance declares under `plugins`, with its entry as it is written. */
export interface DeclaredPlugin {
  readonly name: string;
  readonly entry: Schema.Json;
}

/** What the loader reads and where it resolves packages from. */
export interface LoaderInput {
  /** The instance folder, whose own `package.json` can list declared plugin packages. */
  readonly directory: string;
  /**
   * The folder whose `package.json` lists the plugins that usine installed, which is the
   * instance's `plugins` folder by default.
   */
  readonly plugins?: string;
  /** The plugins that the instance declares, with their entries. */
  readonly declared: ReadonlyArray<DeclaredPlugin>;
  /** The packages of the plugins that ship with the server, always loaded. */
  readonly bundled: ReadonlyArray<string>;
  /** The URL of a server file, from which the bundled plugins and the shared packages resolve. */
  readonly server: string;
  /** The version of `@usine/plugin` that the server ships. */
  readonly contract: string;
  readonly adapters: ReadonlyArray<PluginAdapter>;
  /** The package of each optional host service that the server provides, by name. */
  readonly hostServices: ReadonlyMap<string, string>;
}

/** A plugin package that the loader found, before its code runs. */
interface FoundPackage {
  readonly directory: string;
  readonly manifest: PackageManifest;
  /** The URL of the file that the package's main export resolves to for `import()`. */
  readonly entry: string;
}

/** An installed plugin that the loader took, with its manifest. */
export type InstalledPlugin = Extract<PluginLoad, { readonly _tag: "Loaded" }>;

/** How a step of the loader ended for one plugin: the next value, or the plugin's load. */
type Step<A> = Result.Result<A, PluginLoad>;

const refused = (origin: PluginOrigin, reason: string): PluginLoad => ({
  _tag: "Refused",
  origin,
  reason,
});

const failed = (
  origin: PluginOrigin,
  reason: string,
  plugin: Option.Option<AnyPlugin> = Option.none(),
): PluginLoad => ({ _tag: "Failed", origin, reason, plugin });

/**
 * Returns the directory of the package `name` that `require` resolves, read from the
 * `node_modules` folders it searches, without importing anything. `None` when none holds it.
 */
const packageDirectory = (require: NodeJS.Require, name: string): Option.Option<string> =>
  Option.fromUndefinedOr(
    (require.resolve.paths(name) ?? [])
      .map((folder) => join(folder, name))
      .find((folder) => existsSync(join(folder, "package.json"))),
  );

/** The real path of `name`'s package as `require` resolves it, or `None`. */
export const realPackage = (require: NodeJS.Require, name: string) =>
  Option.map(packageDirectory(require, name), (folder) => realpathSync(folder));

/** Returns the level of the contract version `version`: its major from 1, its minor in 0.x. */
const contractLevel = (version: semver.SemVer): string =>
  version.major >= 1 ? `${version.major}` : `0.${version.minor}`;

/** The range on `@usine/plugin` that `manifest` declares, as a peer or else as a dependency. */
export const contractRange = (
  manifest: Pick<PackageManifest, "dependencies" | "peerDependencies">,
): Option.Option<string> =>
  Option.fromUndefinedOr(
    manifest.peerDependencies?.[CONTRACT_PACKAGE] ?? manifest.dependencies?.[CONTRACT_PACKAGE],
  );

/** How the server serves a plugin's contract range: as it is, through an adapter, or not. */
export type Compatibility<Adapter> =
  | { readonly _tag: "Current"; readonly level: string }
  | { readonly _tag: "Adapted"; readonly level: string; readonly adapter: Adapter }
  | { readonly _tag: "Incompatible"; readonly reason: string };

/**
 * Returns how a server that ships `contract` serves a plugin whose range on `@usine/plugin` is
 * `range`. Below 2.0.0 the range must accept `contract`. From 2.0.0, a range that accepts only
 * the previous major is served through that major's adapter, when the server has one. A
 * `workspace:` range, which only a plugin of this repository's workspace has, is current.
 */
export const compatibility = <Adapter extends Pick<PluginAdapter, "major">>(
  range: string,
  contract: string,
  adapters: ReadonlyArray<Adapter>,
): Compatibility<Adapter> => {
  const server = semver.parse(contract);
  if (server === null) {
    return { _tag: "Incompatible", reason: `the server's contract ${contract} isn't a version` };
  }
  if (range.startsWith("workspace:") || semver.satisfies(server, range)) {
    return { _tag: "Current", level: contractLevel(server) };
  }
  const previous = server.major - 1;
  const adapter = adapters.find(({ major }) => major === previous);
  if (
    server.major >= FIRST_ADAPTING_MAJOR &&
    adapter !== undefined &&
    semver.validRange(range) !== null &&
    semver.intersects(range, `>=${previous}.0.0 <${server.major}.0.0`)
  ) {
    return { _tag: "Adapted", level: `${previous}`, adapter };
  }
  return {
    _tag: "Incompatible",
    reason: `it accepts ${CONTRACT_PACKAGE} ${range}, and this server serves ${contract} (contract ${contractLevel(server)})`,
  };
};

const readJson = <A>(
  folder: string,
  decode: (text: string) => Result.Result<A, Schema.SchemaError>,
): Result.Result<A, string> =>
  Result.mapError(
    Result.flatMap(
      Result.try({
        try: () => readFileSync(join(folder, "package.json"), "utf8"),
        catch: (error) => String(error),
      }),
      (text) => Result.mapError(decode(text), (error) => error.message),
    ),
    (message) => `its package.json can't be read: ${message}`,
  );

const readPackage = (folder: string): Result.Result<PackageManifest, string> =>
  readJson(folder, decodeManifest);

/** Where a plugin package is installed. */
interface PackageLocation {
  /** The URL of the module that the package resolves from. */
  readonly parent: string;
  /** The package's own folder. */
  readonly directory: string;
}

/**
 * Checks the package of `origin` at `location` before any of its code runs: its `package.json`
 * reads, it resolves no second copy of a package that it must share with the server, and its main
 * export resolves with the conditions of `import()`.
 */
const findPackage = (
  origin: PluginOrigin,
  { parent, directory }: PackageLocation,
  serverRequire: NodeJS.Require,
  shared: ReadonlyArray<string>,
): Step<FoundPackage> => {
  const manifest = readPackage(directory);
  if (Result.isFailure(manifest)) return Result.fail(refused(origin, manifest.failure));
  const pluginRequire = createRequire(join(directory, "package.json"));
  for (const name of shared) {
    const own = realPackage(pluginRequire, name);
    const server = realPackage(serverRequire, name);
    if (Option.isSome(own) && Option.isSome(server) && own.value !== server.value) {
      return Result.fail(
        refused(
          origin,
          `it would load a second copy of ${name} from ${own.value}, beside the server's ${server.value}`,
        ),
      );
    }
  }
  const entry = Result.try({
    try: () => resolveImport(origin.package, parent),
    catch: (error) => `its main export doesn't resolve: ${String(error)}`,
  });
  if (Result.isFailure(entry)) return Result.fail(refused(origin, entry.failure));
  return Result.succeed({
    directory,
    manifest: manifest.success,
    entry: entry.success,
  });
};

/**
 * Returns why `entry` doesn't match the manifest of `plugin`: its settings, its secrets, or a
 * `package` on a bundled plugin. `None` when it matches.
 */
export const entryRefusal = (
  plugin: AnyPlugin,
  bundled: boolean,
  entry: Schema.Json,
): Option.Option<string> => {
  const decoded = Schema.decodeUnknownOption(PluginEntryFromYaml)(entry);
  if (Option.isNone(decoded)) return Option.some(`its entry under plugins isn't a table`);
  const problems = pluginEntryProblems(
    { plugins: [knownPlugin(plugin, bundled)], bundled: [] },
    plugin.name,
    decoded.value,
  );
  if (problems.length === 0) return Option.none();
  return Option.some(
    problems
      .map(({ path, message }) => `plugins.${[plugin.name, ...path].join(".")}: ${message}`)
      .join("; "),
  );
};

/**
 * Checks what a plugin's default export declares against its package: its host services, the
 * packages it names for them, and whether its manifest encodes.
 */
const checkManifest = Effect.fn("PluginLoader.checkManifest")(function* (
  origin: PluginOrigin,
  plugin: AnyPlugin,
  found: FoundPackage,
  hostServices: ReadonlyMap<string, string>,
) {
  for (const service of plugin.uses) {
    if (!hostServices.has(service)) {
      return failed(
        origin,
        `it lists the host service ${service} in uses, which the server doesn't provide`,
        Option.some(plugin),
      );
    }
  }
  const { dependencies = {}, peerDependencies = {} } = found.manifest;
  for (const [service, servicePackage] of hostServices) {
    const listed = plugin.uses.some((name) => name === service);
    const named =
      Object.hasOwn(dependencies, servicePackage) ||
      Object.hasOwn(peerDependencies, servicePackage);
    if (listed !== named) {
      return failed(
        origin,
        listed
          ? `it lists ${service} in uses, and its package.json doesn't name ${servicePackage}`
          : `its package.json names ${servicePackage}, and its manifest doesn't list ${service} in uses`,
        Option.some(plugin),
      );
    }
  }
  return yield* manifestJson(plugin).pipe(
    Effect.as<PluginLoad | undefined>(undefined),
    Effect.catch((error) => Effect.succeed(failed(origin, error.message, Option.some(plugin)))),
  );
});

/** Each field that a plugin's manifest holds, with the check of its kind. */
const PLUGIN_FIELDS: ReadonlyArray<readonly [string, Predicate.Predicate<unknown>]> = [
  ["name", Predicate.isString],
  ["settings", Schema.isSchema],
  ...(
    ["secrets", "egress", "uses", "streams", "factoryEvents", "messages", "operations"] as const
  ).map((field) => [field, Array.isArray] as const),
  ...(["webhook", "checkSettings"] as const).map((field) => [field, Option.isOption] as const),
  ["layer", Layer.isLayer],
];

/**
 * Returns the fields of a package's default export that a plugin needs and that are missing or
 * of the wrong kind, so that the registry's checks and `manifestJson` read only plugins.
 */
// oxlint-disable-next-line usine/no-unknown-parameters -- an import's default export, parsed here
const exportProblems = (value: unknown): ReadonlyArray<string> =>
  Predicate.isObject(value)
    ? PLUGIN_FIELDS.filter(
        ([field, holds]) => !(Predicate.hasProperty(value, field) && holds(value[field])),
      ).map(([field]) => field)
    : ["default export"];

/** Returns a package's default export as a plugin, or why it isn't one. */
// oxlint-disable-next-line usine/no-unknown-parameters -- an import's default export, parsed here
const pluginExport = (value: unknown): Result.Result<AnyPlugin, string> => {
  const problems = exportProblems(value);
  if (problems.length > 0) {
    return Result.fail(
      `its default export isn't a plugin: it lacks a valid ${problems.join(", ")}`,
    );
  }
  // SAFETY: `exportProblems` checked the kind of each field of a plugin; the registry's checks and
  // `manifestJson` check their contents.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked field by field above
  return Result.succeed(value as AnyPlugin);
};

/** How long a plugin's import may take before the loader fails the plugin. */
const IMPORT_TIMEOUT = Duration.seconds(30);

/**
 * Loads the plugin of the package at `location`: checks its contract range and its shared packages before any of its code runs, imports
 * it, takes its default export through the adapter its range needs, and checks it against its
 * package. Doesn't check the plugin's name or its entry.
 */
const loadPackage = Effect.fn("PluginLoader.loadPackage")(function* (
  origin: PluginOrigin,
  location: PackageLocation,
  input: LoaderInput,
) {
  yield* Effect.annotateCurrentSpan({ plugin: origin.name, package: origin.package });
  const found = findPackage(
    origin,
    location,
    createRequire(input.server),
    sharedPackages(input.hostServices),
  );
  if (Result.isFailure(found)) return found.failure;
  const located = { ...origin, version: Option.fromUndefinedOr(found.success.manifest.version) };
  const range = contractRange(found.success.manifest);
  if (Option.isNone(range)) {
    return refused(located, `its package.json declares no peer range on ${CONTRACT_PACKAGE}`);
  }
  const served = compatibility(range.value, input.contract, input.adapters);
  if (served._tag === "Incompatible") return refused(located, served.reason);
  // A module that never settles keeps running beside the server: `import()` can't be cancelled.
  const imported = yield* Effect.tryPromise({
    // SAFETY: a module namespace of code that the loader doesn't know; its default export is
    // checked before it is used.
    try: () => import(found.success.entry) as Promise<unknown>,
    catch: (error) => `its import failed: ${String(error)}`,
  }).pipe(
    Effect.timeoutOrElse({
      duration: IMPORT_TIMEOUT,
      orElse: () =>
        Effect.fail(
          `its import didn't settle within ${Duration.toSeconds(IMPORT_TIMEOUT)} seconds`,
        ),
    }),
    Effect.result,
  );
  if (Result.isFailure(imported)) return failed(located, imported.failure);
  const exported = Predicate.hasProperty(imported.success, "default")
    ? imported.success.default
    : undefined;
  const adapted =
    served._tag === "Adapted"
      ? yield* served.adapter.adapt(exported).pipe(Effect.result)
      : pluginExport(exported);
  if (Result.isFailure(adapted)) return failed(located, adapted.failure);
  const plugin = adapted.success;
  const problem = yield* checkManifest(located, plugin, found.success, input.hostServices);
  if (problem !== undefined) return problem;
  return {
    _tag: "Loaded",
    origin: located,
    plugin,
    level: served.level,
    adapter: served._tag === "Adapted" ? Option.some(`${served.adapter.major}`) : Option.none(),
  } satisfies PluginLoad;
});

/** The origin of a plugin, before its package is read. */
const originOf = (name: PluginName, bundled: boolean, packageName: string): PluginOrigin => ({
  name,
  bundled,
  package: packageName,
  version: Option.none(),
});

/** Returns `load`, or its failure when the plugin's name or entry isn't the declared one. */
const checkDeclaration = (load: PluginLoad, entry: Schema.Json): PluginLoad => {
  if (load._tag !== "Loaded") return load;
  const { origin, plugin } = load;
  if (plugin.name !== origin.name) {
    return failed(
      origin,
      `its manifest is named ${plugin.name}, and its entry under plugins is ${origin.name}`,
      Option.some(plugin),
    );
  }
  return Option.match(entryRefusal(plugin, origin.bundled, entry), {
    onNone: () => load,
    onSome: (reason) => failed(origin, reason, Option.some(plugin)),
  });
};

/**
 * Runs `load`, and fails its plugin, with the reason, when it dies, such as on a default export
 * whose fields hold values of the wrong kind.
 */
const isolated = (
  origin: PluginOrigin,
  load: Effect.Effect<PluginLoad>,
): Effect.Effect<PluginLoad> =>
  load.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.succeed(failed(origin, `its load failed: ${String(Cause.squash(cause))}`)),
    ),
  );

/** Loads the plugin that `origin` names, and checks it against its entry. */
const loadDeclared = (
  origin: PluginOrigin,
  location: PackageLocation,
  entry: Schema.Json,
  input: LoaderInput,
): Effect.Effect<PluginLoad> =>
  isolated(
    origin,
    loadPackage(origin, location, input).pipe(Effect.map((load) => checkDeclaration(load, entry))),
  );

/**
 * Returns the plugin name that `packageName` ends with, such as `sentry` for
 * `@usine/plugin-sentry`, or `packageName` when it doesn't have that form.
 */
export const bundledPluginName = (packageName: string): string =>
  /^.*plugin-(.+)$/u.exec(packageName)?.[1] ?? packageName;

/** Returns the dependencies that the `package.json` in `folder` lists, or none without one. */
export const listedDependencies = (folder: string): Readonly<Record<string, string>> =>
  Result.match(readJson(folder, decodeInstanceManifest), {
    onFailure: () => ({}),
    onSuccess: ({ dependencies = {} }) => dependencies,
  });

/** The URL of the `package.json` in `folder`, from which that folder's packages resolve. */
const packageParent = (folder: string): string => pathToFileURL(join(folder, "package.json")).href;

/** The folder whose `package.json` lists a plugin package. */
export interface PluginHome {
  readonly folder: string;
  /** Whether it is the folder that usine installs plugins in. */
  readonly managed: boolean;
  /** The package's spec in the `package.json`. */
  readonly spec: string;
  /** The package's own folder, or `None` when the package isn't installed. */
  readonly package: Option.Option<string>;
}

/**
 * Returns where the plugin package `name` is listed: in the folder that usine installs plugins in,
 * or else in the instance's own `package.json`. In the first one, the package must be in the
 * folder's own `node_modules`: Node's search would go on to the instance's packages.
 */
export const pluginHome = (
  { directory, plugins = pluginsFolder(directory) }: Pick<LoaderInput, "directory" | "plugins">,
  name: string,
): Option.Option<PluginHome> => {
  const managedSpec = listedDependencies(plugins)[name];
  if (managedSpec !== undefined) {
    const own = join(plugins, "node_modules", name);
    return Option.some({
      folder: plugins,
      managed: true,
      spec: managedSpec,
      package: existsSync(join(own, "package.json")) ? Option.some(own) : Option.none(),
    });
  }
  const spec = listedDependencies(directory)[name];
  return spec === undefined
    ? Option.none()
    : Option.some({
        folder: directory,
        managed: false,
        spec,
        package: packageDirectory(createRequire(packageParent(directory)), name),
      });
};

/**
 * Returns why the `package.json` in `folder` can't be read, or `None` when it reads or is missing.
 */
const unreadableManifest = (folder: string): Option.Option<string> =>
  existsSync(join(folder, "package.json"))
    ? Result.getFailure(readJson(folder, decodeInstanceManifest))
    : Option.none();

/** Returns where the plugin package `name` is installed, or why it can't load. */
const locatePlugin = Effect.fnUntraced(function* (input: LoaderInput, name: string) {
  const home = pluginHome(input, name);
  const location = Option.flatMap(home, ({ folder, package: installed }) =>
    Option.map(installed, (directory) => ({ parent: packageParent(folder), directory })),
  );
  if (Option.isSome(location)) return Result.succeed<PackageLocation>(location.value);
  const folder = input.plugins ?? pluginsFolder(input.directory);
  const unreadable = unreadableManifest(folder);
  if (Option.isSome(unreadable)) {
    yield* Effect.logWarning("Could not look for a plugin in the plugins folder", {
      package: name,
      folder,
      reason: unreadable.value,
    });
    // `usine plugin add` fails on the same file, so the reason names no command.
    return Result.fail("plugins/package.json isn't valid JSON");
  }
  const spec = Option.match(home, { onNone: () => "", onSome: (found) => found.spec });
  const usine = yield* usineCommand(input.directory);
  return Result.fail(`${name} isn't installed; run ${usine(addArguments(name, spec))}`);
});

const PackageOfEntry = Schema.Struct({ package: Schema.optionalKey(Schema.String) });

/** Returns the npm package that a declared plugin's entry names, or `None`. */
export const declaredPackage = (entry: Schema.Json): Option.Option<string> =>
  Option.flatMap(Schema.decodeUnknownOption(PackageOfEntry)(entry), (value) =>
    Option.fromUndefinedOr(value.package),
  );

/**
 * Loads the plugins that ship with the server and those that the instance declares, each on its
 * own: a plugin that is refused or fails leaves the others loaded. A bundled plugin resolves from
 * the server's dependencies, and a declared one from the folder that {@link pluginHome} returns.
 * Returns how each one ended, bundled plugins first; the loaded plugins went through the
 * same checks as the registry's.
 */
export const loadPlugins = Effect.fn("PluginLoader.load")(function* (input: LoaderInput) {
  const serverRequire = createRequire(input.server);
  const loads: Array<PluginLoad> = [];
  const entries = new Map(input.declared.map(({ name, entry }) => [name, entry]));
  for (const bundledPackage of input.bundled) {
    const folder = packageDirectory(serverRequire, bundledPackage);
    // A bundled plugin's name comes from its manifest; its package's last segment names it until
    // then.
    const name = PluginName.make(bundledPluginName(bundledPackage));
    const origin = originOf(name, true, bundledPackage);
    if (Option.isNone(folder)) {
      loads.push(refused(origin, `${bundledPackage} isn't installed beside the server`));
      continue;
    }
    const location = { parent: input.server, directory: folder.value };
    const load = yield* loadDeclared(origin, location, entries.get(name) ?? {}, input);
    loads.push(load);
  }
  const bundledNames = new Set(loads.map(({ origin }) => origin.name));
  for (const { name: key, entry } of input.declared) {
    // A key that isn't a plugin name names no plugin; the configuration's parser refuses it at
    // `plugins.<key>`.
    const decodedName = Schema.decodeResult(PluginName)(key);
    if (Result.isFailure(decodedName)) {
      yield* Effect.logError("A key under plugins isn't a plugin name; no plugin loads from it", {
        key,
        reason: decodedName.failure.message,
      });
      continue;
    }
    const name = decodedName.success;
    if (bundledNames.has(name)) continue;
    const packageName = declaredPackage(entry);
    if (Option.isNone(packageName)) {
      loads.push(
        refused(
          originOf(name, false, name),
          "its entry names no package, and no plugin of that name ships with the server",
        ),
      );
      continue;
    }
    const origin = originOf(name, false, packageName.value);
    const location = yield* locatePlugin(input, packageName.value);
    if (Result.isFailure(location)) {
      loads.push(refused(origin, location.failure));
      continue;
    }
    const load = yield* loadDeclared(origin, location.success, entry, input);
    loads.push(load);
  }
  // The registry's checks: names, contributions, and streams that another plugin declares.
  const candidates = loads.flatMap((load) => (load._tag === "Loaded" ? [load.plugin] : []));
  const { refused: unadmitted } = yield* admitPlugins(
    candidates,
    new Set(input.hostServices.keys()),
  );
  const outcome = loads.map((load): PluginLoad => {
    if (load._tag !== "Loaded") return load;
    const refusal = unadmitted.find(({ plugin }) => plugin === load.plugin);
    return refusal === undefined
      ? load
      : failed(load.origin, refusal.message, Option.some(load.plugin));
  });
  for (const load of outcome) {
    if (load._tag === "Loaded") {
      yield* Effect.logInfo("Loaded a plugin", {
        plugin: load.origin.name,
        package: load.origin.package,
        bundled: load.origin.bundled,
        level: load.level,
        adapter: Option.getOrNull(load.adapter),
      });
    } else {
      yield* Effect.logError("A plugin isn't loaded; the server runs without it", {
        plugin: load.origin.name,
        package: load.origin.package,
        outcome: load._tag,
        reason: load.reason,
      });
    }
  }
  return outcome;
});

/**
 * Loads the plugin of the package `packageName` on its own, without an entry. The load has the name
 * of the plugin's manifest.
 */
export const loadUndeclared = Effect.fn("PluginLoader.loadUndeclared")(function* (
  input: LoaderInput,
  packageName: string,
) {
  const provisional = originOf(
    Option.getOrElse(Schema.decodeOption(PluginName)(bundledPluginName(packageName)), () =>
      PluginName.make("plugin"),
    ),
    false,
    packageName,
  );
  const location = yield* locatePlugin(input, packageName);
  if (Result.isFailure(location)) return refused(provisional, location.failure);
  const load = yield* isolated(provisional, loadPackage(provisional, location.success, input));
  return load._tag === "Loaded"
    ? { ...load, origin: { ...load.origin, name: load.plugin.name } }
    : load;
});

/**
 * Loads the plugin of the package `packageName`, which the folder `input.plugins` or the instance
 * folder installs, without an entry: with the checks of {@link loadPlugins} except those of the
 * entry, and beside the plugins that `input` loads, whose names it can't take. The load has the
 * name of the plugin's manifest.
 */
export const loadCandidate = Effect.fn("PluginLoader.loadCandidate")(function* (
  input: LoaderInput,
  packageName: string,
) {
  const load = yield* loadUndeclared(input, packageName);
  if (load._tag !== "Loaded") return load;
  const others = yield* loadPlugins({
    ...input,
    declared: input.declared.filter(
      ({ entry }) => !Option.contains(declaredPackage(entry), packageName),
    ),
  });
  const { refused: unadmitted } = yield* admitPlugins(
    [...loadedPlugins(others), load.plugin],
    new Set(input.hostServices.keys()),
  );
  const refusal = unadmitted.find(({ plugin }) => plugin === load.plugin);
  return refusal === undefined
    ? load
    : failed(load.origin, refusal.message, Option.some(load.plugin));
});

/** Returns the version of `name` that `require` resolves, read from its `package.json`. */
export const installedVersion = (require: NodeJS.Require, name: string): Option.Option<string> =>
  Option.flatMap(packageDirectory(require, name), (folder) =>
    Option.flatMap(Result.getSuccess(readPackage(folder)), ({ version }) =>
      Option.fromUndefinedOr(version),
    ),
  );

/** Returns the `package.json` of the plugin package that `home` installs, if it reads. */
const homeManifest = (home: PluginHome): Option.Option<PackageManifest> =>
  Option.flatMap(home.package, (folder) => Result.getSuccess(readPackage(folder)));

/** Returns the version of the plugin package that `home` installs, or `None`. */
export const homeVersion = (home: PluginHome): Option.Option<string> =>
  Option.flatMap(homeManifest(home), ({ version }) => Option.fromUndefinedOr(version));

/**
 * Returns the range on `@usine/plugin` that the plugin package `name` of the instance in
 * `directory` declares, without importing it: `None` inside when it declares none. `None` outside
 * when it isn't installed or its `package.json` doesn't read.
 */
export const installedContractRange = (
  directory: string,
  name: string,
): Option.Option<Option.Option<string>> =>
  Option.map(
    Option.match(pluginHome({ directory }, name), {
      onNone: () =>
        Option.flatMap(packageDirectory(createRequire(packageParent(directory)), name), (folder) =>
          Result.getSuccess(readPackage(folder)),
        ),
      onSome: homeManifest,
    }),
    contractRange,
  );

/** Whether the plugin package that `home` installs has a peer range on `@usine/plugin`. */
export const hasContractPeer = (home: PluginHome): boolean =>
  Option.exists(homeManifest(home), ({ peerDependencies = {} }) =>
    Object.hasOwn(peerDependencies, CONTRACT_PACKAGE),
  );
