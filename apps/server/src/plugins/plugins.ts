import { createRequire } from "node:module";
import { declaredPluginEntries } from "@usine/config/plugin";
import { storedPluginEntities } from "@usine/config/sqlite";
import { InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { pluginAdapters } from "@usine/orchestrator/plugins/adapters";
import { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import { runtimeStoreReaderLayer } from "@usine/engine/local-sqlite";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import {
  CONTRACT_PACKAGE,
  type DeclaredPlugin,
  installedVersion,
  type LoaderInput,
  loadPlugins,
} from "./loader.ts";

/** The packages of the plugins that ship with the server, which it always loads. */
export const bundledPluginPackages = [
  "@usine/plugin-github",
  "@usine/plugin-schedule",
  "@usine/plugin-webhook",
] as const;

/**
 * Reads the plugins that the stored `plugin` entities declare with the instance's `SqlClient`.
 * Returns `None` while the store holds no revision, such as before the first import.
 */
export const storedPlugins = storedPluginEntities.pipe(
  Effect.map(
    Option.map((entities) =>
      entities.map(({ key, value }): DeclaredPlugin => ({ name: key.identifier, entry: value })),
    ),
  ),
);

/**
 * Returns the plugins that the instance declares: `stored`, or, when it's `None`, the `plugins`
 * table of the instance folder's `usine.yaml`. A file that is missing or doesn't read declares
 * none; the import reports it.
 */
export const declaredPlugins = Effect.fn("Plugins.declared")(function* (
  directory: InstanceDirectory,
  stored: Option.Option<ReadonlyArray<DeclaredPlugin>>,
) {
  if (Option.isSome(stored)) return stored.value;
  const fs = yield* FileSystem.FileSystem;
  const file = `${directory}/usine.yaml`;
  const read = yield* fs.readFileString(file).pipe(
    Effect.asSome,
    Effect.catchTag("PlatformError", (error) =>
      (error.reason._tag === "NotFound"
        ? Effect.void
        : Effect.logWarning("usine.yaml can't be read; no declared plugin is loaded", {
            file,
            message: error.message,
          })
      ).pipe(Effect.as(Option.none<string>())),
    ),
  );
  if (Option.isNone(read)) return [];
  const source = read.value;
  return yield* declaredPluginEntries(InstancePath.make("usine.yaml"), source).pipe(
    Effect.map((entries) =>
      Object.entries(entries).map(([name, entry]): DeclaredPlugin => ({ name, entry })),
    ),
    Effect.catchTag("ConfigFileError", (error) =>
      Effect.logWarning("usine.yaml doesn't read; no declared plugin is loaded", {
        message: error.message,
      }).pipe(Effect.as<ReadonlyArray<DeclaredPlugin>>([])),
    ),
  );
});

/**
 * Returns the plugins that the instance in `directory` declares, from its runtime store or, before
 * the first import, from `usine.yaml`. Opens the store only to read it.
 */
export const readDeclaredPlugins = Effect.fn("Plugins.readDeclared")(function* (
  directory: InstanceDirectory,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeStore = path.join(directory, ".usine", "runtime.sqlite");
  const stored = (yield* fileSystem.exists(runtimeStore))
    ? yield* runtimeStoreReaderLayer(directory).pipe(
        Layer.build,
        Effect.flatMap((context) => storedPlugins.pipe(Effect.provideContext(context))),
        Effect.scoped,
      )
    : Option.none();
  return yield* declaredPlugins(directory, stored);
});

/** The URL of a server file, from which the bundled plugins and the shared packages resolve. */
export const serverModule = import.meta.url;

/** Returns what the loader reads for the instance in `directory`, which declares `declared`. */
export const loaderInput = Effect.fn("Plugins.loaderInput")(function* (
  directory: InstanceDirectory,
  declared: ReadonlyArray<DeclaredPlugin>,
) {
  const contract = installedVersion(createRequire(serverModule), CONTRACT_PACKAGE);
  if (Option.isNone(contract)) {
    return yield* Effect.die(new Error(`${CONTRACT_PACKAGE} isn't installed beside the server`));
  }
  return {
    directory,
    declared,
    bundled: bundledPluginPackages,
    server: serverModule,
    contract: contract.value,
    adapters: pluginAdapters,
    hostServices: hostServicePackages,
  } satisfies LoaderInput;
});

/**
 * Loads the bundled plugins and those that the instance in `directory` declares, and provides
 * what the loader did with each one. Reads the stored entries with the instance's `SqlClient`.
 */
export const instancePlugins = Effect.fn("Plugins.load")(function* (directory: InstanceDirectory) {
  const stored = yield* storedPlugins;
  const declared = yield* declaredPlugins(directory, stored);
  const input = yield* loaderInput(directory, declared);
  const loads = yield* loadPlugins(input);
  return LoadedPlugins.layer(loads);
});

/** Provides the loaded plugins of the instance in `directory`. */
export const instancePluginsLayer = (directory: InstanceDirectory) =>
  Layer.unwrap(instancePlugins(directory));
