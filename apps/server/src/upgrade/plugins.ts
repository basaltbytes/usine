import type { InstanceDirectory } from "@usine/core/instance";
import { FIRST_ADAPTING_MAJOR } from "@usine/orchestrator/plugins/adapters";
import {
  type Brand,
  Context,
  Effect,
  Layer,
  Match,
  Option,
  Result,
  Schema,
  SchemaGetter,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import semver from "semver";
import { InstanceManifestError, SERVER_PACKAGE } from "../instance/manifest.ts";
import { usineCommand } from "../instance/usine-command.ts";
import {
  CONTRACT_PACKAGE,
  bundledPluginName,
  compatibility,
  contractRange,
  declaredPackage,
  installedContractRange,
  pluginHome,
} from "../plugins/loader.ts";
import { bundledPluginPackages, readDeclaredPlugins } from "../plugins/plugins.ts";
import { addArguments, isGitSpec } from "../plugins/source.ts";
import { type PackageLookupError, dependenciesOf, resolveVersion } from "../registry.ts";

/**
 * Where `usine upgrade` reads plugin compatibility from: the npm registry, which `npm view` reads
 * in `folder` so that its `.npmrc` applies.
 */
export class PluginUpgradeSources extends Context.Service<
  PluginUpgradeSources,
  {
    /**
     * Returns the version of `@usine/plugin` that `@usine/server@target` depends on, or `None`
     * when it depends on none.
     */
    readonly releaseContract: (
      folder: string,
      target: string,
    ) => Effect.Effect<Option.Option<string>, PackageLookupError>;
    /**
     * Returns the range on `@usine/plugin` that the published `name@spec` declares, as a peer or
     * else as a dependency, or `None` when it declares none.
     */
    readonly publishedRange: (
      folder: string,
      name: string,
      spec: string,
    ) => Effect.Effect<Option.Option<string>, PackageLookupError>;
  }
>()("@usine/server/upgrade/plugins/PluginUpgradeSources") {
  /** Reads the npm registry with `npm view`. */
  static readonly layer = Layer.effect(
    PluginUpgradeSources,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const provide = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
      const releaseContract = Effect.fn("PluginUpgradeSources.releaseContract")(function* (
        directory: string,
        target: string,
      ) {
        yield* Effect.annotateCurrentSpan({ target });
        const dependencies = yield* dependenciesOf(directory, SERVER_PACKAGE, target);
        const spec = dependencies[CONTRACT_PACKAGE];
        if (spec === undefined) return Option.none<string>();
        if (semver.valid(spec) !== null) return Option.some(spec);
        const version = yield* resolveVersion(directory, CONTRACT_PACKAGE, spec);
        return Option.some(version);
      });
      const publishedRange = Effect.fn("PluginUpgradeSources.publishedRange")(function* (
        directory: string,
        name: string,
        spec: string,
      ) {
        yield* Effect.annotateCurrentSpan({ package: name, spec });
        const version = yield* resolveVersion(directory, name, spec);
        const peerDependencies = yield* dependenciesOf(
          directory,
          name,
          version,
          "peerDependencies",
        );
        const dependencies = yield* dependenciesOf(directory, name, version);
        return contractRange({ peerDependencies, dependencies });
      });
      return {
        releaseContract: (directory, target) => releaseContract(directory, target).pipe(provide),
        publishedRange: (directory, name, spec) =>
          publishedRange(directory, name, spec).pipe(provide),
      };
    }),
  );
}

/** A plugin that the instance declares with an npm package. */
interface DeclaredPackage {
  readonly name: string;
  readonly package: string;
}

/** How the target release serves one declared plugin. */
export type PluginVerdict =
  | { readonly _tag: "Current"; readonly plugin: DeclaredPackage; readonly range: string }
  | {
      readonly _tag: "Adapted";
      readonly plugin: DeclaredPackage;
      readonly range: string;
      /** The major of `@usine/plugin` whose adapter serves the plugin. */
      readonly major: number;
    }
  | { readonly _tag: "Refused"; readonly plugin: DeclaredPackage; readonly reason: string };

/** What `usine upgrade` does for the declared plugins on its way to a release. */
export interface PluginPlan {
  /** The version of `@usine/plugin` that the target release ships, or `None` if it ships none. */
  readonly contract: Option.Option<string>;
  readonly verdicts: ReadonlyArray<PluginVerdict>;
  /** The instance's `package.json`, with the `overrides` entries of the adapted plugins. */
  readonly text: string;
}

/** A declared plugin doesn't accept the `@usine/plugin` version of the target release. */
export class PluginRefusedError extends Schema.TaggedError<
  PluginRefusedError,
  Brand.Brand<"@usine/server/upgrade/plugins/PluginRefusedError">
>("@usine/server/PluginRefusedError")("PluginRefusedError", {
  target: Schema.String,
  contract: Schema.String,
  plugins: Schema.Array(
    Schema.Struct({ name: Schema.String, package: Schema.String, reason: Schema.String }),
  ),
}) {}

const decodePackageJson = Schema.decodeEffect(Schema.fromJsonString(Schema.JsonObject));

/** Returns the encoder that writes a `package.json` value as text indented with `space`. */
const encodePackageJson = (space: string) =>
  Schema.encodeEffect(
    Schema.String.pipe(
      Schema.decodeTo(Schema.Json, {
        decode: SchemaGetter.parseJson(),
        encode: SchemaGetter.stringifyJson({ space }),
      }),
    ),
  );

/** `value` as a JSON object, or `None` when it's another JSON value or absent. */
const tableOf = Schema.decodeUnknownOption(Schema.JsonObject);

const Dependencies = Schema.Record(Schema.String, Schema.String);

const DependencyFields = Schema.Struct({
  dependencies: Schema.optionalKey(Dependencies),
  devDependencies: Schema.optionalKey(Dependencies),
  optionalDependencies: Schema.optionalKey(Dependencies),
});

/** The indentation of the first indented line of `text`, which `package.json` keeps. */
const indentOf = (text: string): string => /^[ \t]+(?=")/mu.exec(text)?.[0] ?? "  ";

/** The spec that `manifest` lists for `name`, or `latest`. */
const specOf = (manifest: Schema.JsonObject, name: string): string =>
  Option.match(Schema.decodeOption(DependencyFields)(manifest), {
    onNone: () => "latest",
    onSome: ({ dependencies = {}, devDependencies = {}, optionalDependencies = {} }) =>
      dependencies[name] || devDependencies[name] || optionalDependencies[name] || "latest",
  });

/**
 * Returns `manifest`'s `overrides` with an entry that pins `@usine/plugin` to `contract` for
 * each package in `adapted`, and without the `@usine/plugin` entry of any other package.
 */
const pluginOverrides = (
  manifest: Schema.JsonObject,
  adapted: ReadonlyArray<string>,
  contract: Option.Option<string>,
) => {
  const current = Option.getOrElse(tableOf(manifest.overrides), () => ({}));
  const overrides: Record<string, Schema.Json> = {};
  const removed: Array<string> = [];
  for (const [key, value] of Object.entries(current)) {
    const entry = tableOf(value);
    if (
      Option.isNone(entry) ||
      !Object.hasOwn(entry.value, CONTRACT_PACKAGE) ||
      adapted.includes(key)
    ) {
      overrides[key] = value;
      continue;
    }
    removed.push(key);
    const rest = Object.fromEntries(
      Object.entries(entry.value).filter(([name]) => name !== CONTRACT_PACKAGE),
    );
    if (Object.keys(rest).length > 0) overrides[key] = rest;
  }
  const written: Array<string> = [];
  if (Option.isSome(contract)) {
    for (const name of adapted) {
      const entry = Option.getOrElse(tableOf(overrides[name]), (): Schema.JsonObject => ({}));
      if (entry[CONTRACT_PACKAGE] === contract.value) continue;
      overrides[name] = { ...entry, [CONTRACT_PACKAGE]: contract.value };
      written.push(name);
    }
  }
  return { overrides, written, removed };
};

/** Returns the declared plugins that name a package, without those that ship with the server. */
const declaredPackages = Effect.fn("Upgrade.declaredPackages")(function* (
  directory: InstanceDirectory,
) {
  const declared = yield* readDeclaredPlugins(directory);
  const bundled = new Set<string>(bundledPluginPackages.map(bundledPluginName));
  return declared.flatMap(({ name, entry }): Array<DeclaredPackage> =>
    bundled.has(name)
      ? []
      : Option.match(declaredPackage(entry), {
          onNone: () => [],
          onSome: (packageName) => [{ name, package: packageName }],
        }),
  );
});

/**
 * Returns the adapters that a release that ships `@usine/plugin` `contract` has, by major: the
 * adapter of the previous major, from `FIRST_ADAPTING_MAJOR`. The adapters of the running server don't
 * tell, because `usine upgrade` runs the release that the instance leaves.
 */
export const releaseAdapters = (contract: string): ReadonlyArray<{ readonly major: number }> => {
  const server = semver.parse(contract);
  return server !== null && server.major >= FIRST_ADAPTING_MAJOR
    ? [{ major: server.major - 1 }]
    : [];
};

/** Returns how a release that ships `contract` serves `plugin`, whose range is `range`. */
const verdictOf = (
  plugin: DeclaredPackage,
  range: Option.Option<string>,
  contract: string,
): PluginVerdict => {
  if (Option.isNone(range)) {
    return {
      _tag: "Refused",
      plugin,
      reason: `its package.json declares no peer range on ${CONTRACT_PACKAGE}`,
    };
  }
  return Match.valueTags(compatibility(range.value, contract, releaseAdapters(contract)), {
    Current: (): PluginVerdict => ({ _tag: "Current", plugin, range: range.value }),
    Adapted: ({ adapter }): PluginVerdict => ({
      _tag: "Adapted",
      plugin,
      range: range.value,
      major: adapter.major,
    }),
    Incompatible: ({ reason }): PluginVerdict => ({ _tag: "Refused", plugin, reason }),
  });
};

const logVerdict = (verdict: PluginVerdict, contract: string) => {
  const fields = { plugin: verdict.plugin.name, package: verdict.plugin.package, contract };
  return Match.valueTags(verdict, {
    Current: ({ range }) =>
      Effect.logInfo("A declared plugin accepts the target release", { ...fields, range }),
    Adapted: ({ range, major }) =>
      Effect.logInfo("A declared plugin runs through an adapter on the target release", {
        ...fields,
        range,
        adapter: major,
      }),
    Refused: ({ reason }) =>
      Effect.logWarning("A declared plugin refuses the target release", { ...fields, reason }),
  });
};

/**
 * Reads how the release `target` serves each plugin that the instance in `directory` declares:
 * the plugin's peer range on `@usine/plugin` from its installed package, in the `plugins` folder or
 * the instance's own, or from the npm registry of the folder that lists it
 * when it isn't installed, against the `@usine/plugin` version that the release ships. Returns
 * the instance's `package.json` text with the `overrides` entries that let npm install the
 * plugins that an adapter serves, and without those of plugins that are current or no longer
 * declared. Writes nothing.
 */
export const planPlugins = Effect.fn("Upgrade.planPlugins")(function* (
  directory: InstanceDirectory,
  target: string,
  manifestPath: string,
  text: string,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, target });
  const sources = yield* PluginUpgradeSources;
  const manifestError = (error: { readonly message: string }) =>
    InstanceManifestError.make({ path: manifestPath, reason: error.message });
  const manifest = yield* decodePackageJson(text).pipe(Effect.mapError(manifestError));
  const declared = yield* declaredPackages(directory);
  const contract =
    declared.length === 0
      ? Option.none<string>()
      : yield* sources.releaseContract(directory, target);
  if (declared.length > 0 && Option.isNone(contract)) {
    yield* Effect.logWarning(
      "The target release doesn't depend on @usine/plugin; the declared plugins aren't checked",
      { target, plugins: declared.map(({ name }) => name) },
    );
  }
  const verdicts: Array<PluginVerdict> = [];
  if (Option.isSome(contract)) {
    for (const plugin of declared) {
      const managed = Option.filter(
        pluginHome({ directory }, plugin.package),
        (home) => home.managed,
      );
      const installed = installedContractRange(directory, plugin.package);
      const { folder, spec } = Option.getOrElse(managed, () => ({
        folder: directory,
        spec: specOf(manifest, plugin.package),
      }));
      if (Option.isNone(installed) && Option.isSome(managed) && isGitSpec(spec)) {
        // npm has another package at the name of a plugin that comes from a Git repository.
        const usine = yield* usineCommand(directory);
        const missing: PluginVerdict = {
          _tag: "Refused",
          plugin,
          reason: `it isn't installed; run ${usine(addArguments(plugin.package, spec))}`,
        };
        verdicts.push(missing);
        yield* logVerdict(missing, contract.value);
        continue;
      }
      const range = yield* Option.match(installed, {
        onSome: Effect.succeed,
        onNone: () => sources.publishedRange(folder, plugin.package, spec),
      }).pipe(Effect.result);
      const verdict = Result.match(range, {
        onFailure: ({ packageName, spec, reason }): PluginVerdict => ({
          _tag: "Refused",
          plugin,
          reason: `it isn't installed, and the registry doesn't answer for ${packageName}@${spec} (${reason})`,
        }),
        onSuccess: (accepted) => verdictOf(plugin, accepted, contract.value),
      });
      verdicts.push(verdict);
      yield* logVerdict(verdict, contract.value);
    }
  }
  // npm in the instance folder doesn't install the plugins of the `plugins` folder.
  const adapted = verdicts.flatMap((verdict) =>
    verdict._tag === "Adapted" &&
    !Option.exists(pluginHome({ directory }, verdict.plugin.package), ({ managed }) => managed)
      ? [verdict.plugin.package]
      : [],
  );
  const { overrides, written, removed } = pluginOverrides(manifest, adapted, contract);
  for (const packageName of written) {
    yield* Effect.logInfo("Writing a plugin's overrides entry", {
      package: packageName,
      contract: Option.getOrNull(contract),
    });
  }
  for (const packageName of removed) {
    const verdict = verdicts.find(({ plugin }) => plugin.package === packageName);
    yield* Effect.logInfo("Removing a plugin's overrides entry", {
      package: packageName,
      reason: verdict === undefined ? "undeclared" : verdict._tag,
    });
  }
  if (written.length === 0 && removed.length === 0) {
    return { contract, verdicts, text } satisfies PluginPlan;
  }
  const { overrides: _previous, ...rest } = manifest;
  const rewritten = Object.keys(overrides).length === 0 ? rest : { ...rest, overrides };
  const encoded = yield* encodePackageJson(indentOf(text))(rewritten).pipe(
    Effect.mapError(manifestError),
  );
  const newline = text.endsWith("\n") ? "\n" : "";
  return { contract, verdicts, text: `${encoded}${newline}` } satisfies PluginPlan;
});

/** Fails with the plugins that refuse the target release, if any. */
export const refuseIncompatiblePlugins = (
  target: string,
  plan: PluginPlan,
): Effect.Effect<void, PluginRefusedError> => {
  const refused = plan.verdicts.flatMap((verdict) =>
    verdict._tag === "Refused"
      ? [{ name: verdict.plugin.name, package: verdict.plugin.package, reason: verdict.reason }]
      : [],
  );
  if (refused.length === 0 || Option.isNone(plan.contract)) return Effect.void;
  return Effect.fail(
    PluginRefusedError.make({ target, contract: plan.contract.value, plugins: refused }),
  );
};

/** Returns the lines that tell the operator how the target release serves the declared plugins. */
export const pluginLines = (plan: PluginPlan): ReadonlyArray<string> =>
  plan.verdicts.flatMap((verdict) =>
    Match.valueTags(verdict, {
      Current: () => [],
      Adapted: ({ plugin, major }) => [
        `The plugin ${plugin.name} (${plugin.package}) runs through the adapter for ${CONTRACT_PACKAGE} ${major}.x until it is updated.`,
      ],
      Refused: ({ plugin, reason }) => [
        `The plugin ${plugin.name} (${plugin.package}) refuses this release: ${reason}.`,
      ],
    }),
  );
