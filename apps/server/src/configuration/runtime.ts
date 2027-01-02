import { NodeServices } from "@effect/platform-node";
import { localActor } from "@usine/core/operator";
import { LoadedInstance } from "@usine/config/instance";
import { InstancePath } from "@usine/config/file";
import {
  type ConfigurationCommit,
  type ConfigurationEntity,
  type ConfigurationRevisionNumber,
  ConfigurationStore,
  ConfigurationStoreError,
  configurationDiff,
  configurationEntities,
  storedEntities,
} from "@usine/config/configuration";
import { ConfigurationFolder } from "@usine/config/folder-codec";
import { migrateProjects } from "@usine/config/project";
import { ConfigParser } from "@usine/config/parser";
import { type KnownPlugin, PluginCatalog } from "@usine/config/plugin";
import { sqliteConfigurationLayer } from "@usine/config/sqlite";
import type { InstanceDirectory } from "@usine/core/instance";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { LoopControl } from "@usine/engine/loop-control";
import { timedStep } from "@usine/orchestrator/current-instance";
import { SqlClient } from "effect/sql";
import { configurationLoopControlLayer } from "./store.ts";
import { commitEntries } from "../plugins/save.ts";
import { Effect, FileSystem, Layer, Option } from "effect";
import { configurationPluginRegistry } from "@usine/orchestrator/runtime";
import { pluginCheckedStore } from "@usine/orchestrator/plugins/save-checks";
import { PluginSettingsChecks } from "@usine/orchestrator/plugins/settings-check";
import { FetchHttpClient } from "effect/http";

/** The catalog of the loaded plugins' manifests, with `candidates`. */
const catalogWith = (candidates: ReadonlyArray<KnownPlugin>) =>
  Layer.effect(
    PluginCatalog,
    Effect.map(PluginCatalog, (known) => ({
      ...known,
      plugins: [...known.plugins, ...candidates],
    })),
  );

const controlledStore = configurationLoopControlLayer.pipe(
  Layer.provide(sqliteConfigurationLayer),
  Layer.provide(LoopControl.layer),
);
const transactionalStore = Layer.effect(
  ConfigurationStore,
  Effect.gen(function* () {
    const store = yield* ConfigurationStore;
    const sql = yield* SqlClient.SqlClient;
    return ConfigurationStore.of({
      ...store,
      commit: Effect.fn("Server.commitConfigurationTransaction")((request) =>
        store.commit(request).pipe(
          sql.withTransaction,
          Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
          Effect.catchTag("SqlError", (cause) =>
            Effect.fail(
              ConfigurationStoreError.make({
                operation: "commit configuration and loop controls",
                cause,
              }),
            ),
          ),
          Effect.tap((revision) =>
            Effect.logInfo("Configuration revision and loop controls committed", {
              revision: revision.number,
            }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning("Configuration transaction rolled back", {
              errorTag: error._tag,
              expectedRevision: request.expected,
            }),
          ),
        ),
      ),
    });
  }),
).pipe(Layer.provide(controlledStore));

// A commit runs the loaded plugins' settings checks on the candidate before the transaction.
const checkedStore = pluginCheckedStore.pipe(
  Layer.provide(transactionalStore),
  Layer.provide(PluginSettingsChecks.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  Layer.provide(configurationPluginRegistry),
);

/**
 * Returns {@link configurationLayer}, whose parser also checks the entries of `candidates`, which
 * are plugins that the server didn't load. A commit doesn't run their settings checks.
 */
export const configurationLayerWith = (candidates: ReadonlyArray<KnownPlugin>) =>
  Layer.mergeAll(checkedStore, ConfigurationFolder.layer).pipe(
    Layer.provideMerge(
      ConfigParser.layer.pipe(
        Layer.provide(MarcbachmannCelLayer),
        Layer.provide(catalogWith(candidates)),
        Layer.provide(configurationPluginRegistry),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

/**
 * Provides the configuration store, whose commits run the loaded plugins' settings checks, and
 * the parser, which checks the plugins' entries against their manifests. Requires the instance's
 * database, the loaded plugins (`LoadedPlugins`), and `SourceFailures`, where a check without a
 * result shows.
 */
export const configurationLayer = configurationLayerWith([]);

/** The message of the revision that first stores the files of the instance folder. */
export const FOLDER_IMPORTED = "Imported from the instance folder" as const;
const EMPTY_INITIALIZED = "Initialized empty configuration" as const;

/** The configuration of an instance, which its store doesn't have before the first import. */
interface InstanceConfiguration {
  readonly instance: LoadedInstance;
  /** The number of the stored revision, or zero before the first import. */
  readonly number: ConfigurationRevisionNumber;
  /** The message of the revision that first stores `instance`, or `None` once it's stored. */
  readonly initial: Option.Option<typeof FOLDER_IMPORTED | typeof EMPTY_INITIALIZED>;
}

/**
 * Returns the commit, by the local admin, that gives the configuration `current` the entities
 * `after`. Before the first import it stores all of them in that one revision, so a change that is
 * refused leaves the files of the instance folder to import.
 */
export const commitOf = (
  { instance, number, initial }: InstanceConfiguration,
  after: ReadonlyArray<ConfigurationEntity>,
  message: Option.Option<string>,
): ConfigurationCommit => ({
  expected: number,
  changes: configurationDiff(Option.isSome(initial) ? [] : configurationEntities(instance), after),
  message: Option.some([...Option.toArray(initial), ...Option.toArray(message)].join(". ")),
  actor: Option.some(localActor),
});

/**
 * Returns the stored configuration, or, before the first import, the one of the files in the
 * instance folder, which it parses and doesn't store. Each `read`, `parse`, and `store` step logs
 * `Configuration step finished` with its duration and outcome.
 */
export const readConfiguration = Effect.fn("Server.readConfiguration")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ directory });
  const store = yield* ConfigurationStore;
  const read = timedStep("read", store.read);
  const current = yield* read;
  if (Option.isSome(current.instance) && current.instance.value.config.version === 1) {
    const migrated = yield* Effect.fromResult(migrateProjects(current.instance.value)).pipe(
      Effect.tapError(({ problems }) =>
        Effect.forEach(
          problems,
          (problem) =>
            Effect.logError("Project migration would drop an authored loop", {
              revision: current.number,
              file: problem.file,
              message: problem.message,
            }),
          { discard: true },
        ),
      ),
    );
    const currentEntities = configurationEntities(current.instance.value);
    const migratedEntities = configurationEntities(migrated);
    yield* timedStep(
      "store",
      store.commit({
        expected: current.number,
        actor: Option.some(localActor),
        message: Option.some("Migrated repositories and loops to projects"),
        changes: configurationDiff(currentEntities, migratedEntities),
      }),
    ).pipe(
      Effect.catchTag("StaleRevision", () =>
        Effect.logInfo("Another process migrated projects first"),
      ),
    );
    const saved = yield* read;
    if (Option.isSome(saved.instance))
      return { instance: saved.instance.value, number: saved.number, initial: Option.none() };
  }
  if (Option.isSome(current.instance)) {
    yield* Effect.logInfo("Loaded stored configuration", { revision: current.number });
    return { instance: current.instance.value, number: current.number, initial: Option.none() };
  }
  const folder = yield* ConfigurationFolder;
  const hasFiles = yield* Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.exists(`${directory}/usine.yaml`),
  ).pipe(
    Effect.mapError((cause) =>
      ConfigurationStoreError.make({ operation: "inspect initial configuration", cause }),
    ),
  );
  const imported = yield* timedStep(
    "parse",
    Effect.gen(function* () {
      if (hasFiles) return yield* folder.load(directory);
      return LoadedInstance.make({
        config: yield* (yield* ConfigParser)
          .parseUsineYaml(InstancePath.make("usine.yaml"), "version: 2\nrepos: []\n")
          .pipe(
            Effect.mapError((cause) =>
              ConfigurationStoreError.make({ operation: "initialize empty configuration", cause }),
            ),
          ),
        agents: [],
        loops: [],
        warnings: [],
        invalidAgents: [],
        quarantinedLoops: [],
      });
    }),
  );
  yield* Effect.logInfo("Read the configuration before its first import", { hasFiles });
  return {
    instance: imported,
    number: current.number,
    initial: Option.some(hasFiles ? FOLDER_IMPORTED : EMPTY_INITIALIZED),
  };
});

/**
 * Returns the stored configuration when another command imported the same one as `current` since
 * it was read, and `current` otherwise, whose commit then fails.
 */
export const afterSameImport = Effect.fn("Server.afterSameImport")(function* (
  current: InstanceConfiguration,
) {
  if (Option.isNone(current.initial)) return current;
  const store = yield* ConfigurationStore;
  const { instance, number } = yield* store.read;
  if (Option.isNone(instance)) return current;
  const changes = configurationDiff(
    configurationEntities(current.instance),
    storedEntities(instance.value),
  );
  yield* Effect.logInfo("Another command stored the initial configuration first", {
    revision: number,
    changes: changes.length,
  });
  return changes.length === 0
    ? { instance: instance.value, number, initial: Option.none() }
    : current;
});

/** {@link readConfiguration}, and stores the configuration before the first import. */
export const initializeConfiguration = Effect.fn("Server.initializeConfiguration")(function* (
  directory: InstanceDirectory,
) {
  yield* Effect.annotateCurrentSpan({ directory });
  const current = yield* readConfiguration(directory);
  if (Option.isNone(current.initial)) return current;
  yield* timedStep(
    "store",
    commitEntries(
      directory,
      new Map(),
      commitOf(current, configurationEntities(current.instance), Option.none()),
    ),
  ).pipe(
    Effect.catchTag("StaleRevision", () =>
      Effect.logInfo("Another process imported the configuration first"),
    ),
  );
  const store = yield* ConfigurationStore;
  const initialized = yield* timedStep("read", store.read);
  if (Option.isNone(initialized.instance))
    return yield* ConfigurationStoreError.make({
      operation: "initialize configuration",
      cause: "Configuration is empty after import",
    });
  yield* Effect.logInfo("Stored the initial configuration", {
    revision: initialized.number,
    message: current.initial.value,
  });
  return { instance: initialized.instance.value, number: initialized.number };
});
