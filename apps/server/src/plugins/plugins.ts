import { createRequire } from "node:module";
import { declaredPluginEntries } from "@usine/config/plugin";
import { storedPluginEntities } from "@usine/config/sqlite";
import { InstancePath } from "@usine/core/configuration";
import type { InstanceDirectory } from "@usine/core/instance";
import { pluginAdapters } from "@usine/orchestrator/plugins/adapters";
import { LoadedPlugins } from "@usine/orchestrator/plugins/loaded";
import { hostServicePackages } from "@usine/orchestrator/runtime";
import { Effect, FileSystem, Layer, Option } from "effect";
import { CONTRACT_PACKAGE, type DeclaredPlugin, installedVersion, loadPlugins } from "./loader.ts";

/** The packages of the plugins that ship with the server, which it always loads. */
export const bundledPluginPackages = ["@usine/plugin-github", "@usine/plugin-schedule"] as const;

/**
 * Reads the plugins that the instance declares: the stored `plugin` entities, or, before the
 * first import, the `plugins` table of the instance folder's `usine.yaml`. A file that doesn't
 * read declares none; the import reports it.
 */
const declaredPlugins = Effect.fn("Plugins.declared")(function* (directory: InstanceDirectory) {
  const stored = yield* storedPluginEntities;
  if (Option.isSome(stored)) {
    return stored.value.map(
      ({ key, value }): DeclaredPlugin => ({ name: key.identifier, entry: value }),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const file = `${directory}/usine.yaml`;
  if (!(yield* fs.exists(file))) return [];
  const source = yield* fs.readFileString(file);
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
 * Loads the bundled plugins and those that the instance in `directory` declares, and provides
 * what the loader did with each one. Reads the stored entries with the instance's `SqlClient`.
 */
export const instancePlugins = Effect.fn("Plugins.load")(function* (directory: InstanceDirectory) {
  const declared = yield* declaredPlugins(directory);
  const server = import.meta.url;
  const contract = installedVersion(createRequire(server), CONTRACT_PACKAGE);
  if (Option.isNone(contract)) {
    return yield* Effect.die(new Error(`${CONTRACT_PACKAGE} isn't installed beside the server`));
  }
  const loads = yield* loadPlugins({
    directory,
    declared,
    bundled: bundledPluginPackages,
    server,
    contract: contract.value,
    adapters: pluginAdapters,
    hostServices: hostServicePackages,
  });
  return LoadedPlugins.layer(loads);
});

/** Provides the loaded plugins of the instance in `directory`. */
export const instancePluginsLayer = (directory: InstanceDirectory) =>
  Layer.unwrap(instancePlugins(directory));
