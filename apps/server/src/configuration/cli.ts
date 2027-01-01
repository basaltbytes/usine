import { localActor } from "@usine/core/operator";
import {
  StaleRevision,
  ConfigurationStore,
  ConfigurationStoreError,
  configurationDiff,
  configurationEntities,
  quarantinedStoredLoops,
  resolveConfigurationEntityKey,
  storedEntities,
  type ConfigurationChange,
  type ConfigurationEntityKey,
  type ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import {
  ConfigurationFolder,
  formatConfigurationEntity,
  formatQuarantinedLoop,
  parseConfigurationEntity,
} from "@usine/config/folder-codec";
import { ConfigParser } from "@usine/config/parser";
import { configurationLedger, configurationUpgradeLedger } from "@usine/config/sqlite";
import { InstanceDirectory } from "@usine/core/instance";
import {
  localSqliteLayer,
  pendingMigrations,
  recordStoreVersion,
} from "@usine/engine/local-sqlite";
import { Config, Console, DateTime, Effect, FileSystem, Layer, Option, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { packageVersion } from "../cli.ts";
import { ConfigCommand, ConfigCommandError } from "./command.ts";
import { configurationLayer, initializeConfiguration } from "./runtime.ts";
import { changeBusLayer } from "@usine/core/changes";
import { SourceFailures } from "@usine/orchestrator/plugins/source-failures";
import { instancePluginsLayer } from "../plugins/plugins.ts";

/** Runs `command` on the configuration store. */
export const runConfigCommand = Effect.fn("Cli.config")(
  function* (directory: InstanceDirectory, command: ConfigCommand) {
    const path = yield* Path.Path;
    const store = yield* ConfigurationStore;
    const folder = yield* ConfigurationFolder;
    if (command._tag === "ConfigImportCommand") {
      const current = yield* store.read;
      if (Option.isNone(current.instance)) {
        const imported = yield* folder.load(InstanceDirectory.make(path.resolve(command.folder)));
        const revision = yield* store.commit({
          expected: current.number,
          changes: configurationDiff([], configurationEntities(imported)),
          message: command.message,
          actor: Option.some(localActor),
        });
        return yield* Console.log(
          `Revision ${revision.number}: ${revision.changes.length} change(s).`,
        );
      }
    }
    const { instance, number } = yield* initializeConfiguration(directory);
    // A quarantined stored loop is an entity that an operator reads and replaces.
    const entities = storedEntities(instance);
    const resolveKey = (
      key: ConfigurationEntityKey,
    ): Effect.Effect<ConfigurationEntityKey, ConfigCommandError> =>
      Effect.fromOption(resolveConfigurationEntityKey(entities, key), () =>
        ConfigCommandError.make({
          message: `Loop ${key.identifier} is ambiguous. Use project/loop.`,
        }),
      );
    const actor = Option.some(localActor);
    const save = (
      expected: ConfigurationRevisionNumber,
      changes: ReadonlyArray<ConfigurationChange>,
      message: Option.Option<string>,
    ) =>
      Effect.gen(function* () {
        if (changes.length === 0) {
          yield* Console.log("No configuration changes.");
          return;
        }
        const revision = yield* store.commit({
          expected,
          changes,
          message,
          actor,
        });
        yield* Console.log(`Revision ${revision.number}: ${changes.length} change(s).`);
        yield* Effect.forEach(
          changes,
          ({ key, before, after }) =>
            Console.log(
              `${Option.isNone(after) ? "Removed" : Option.isNone(before) ? "Added" : "Changed"} ${key.kind} ${key.identifier}`,
            ),
          { discard: true },
        );
      });
    switch (command._tag) {
      case "ConfigExportCommand":
        yield* folder.export(InstanceDirectory.make(path.resolve(command.folder)), instance);
        return yield* Console.log(
          `Exported revision ${number} to ${path.resolve(command.folder)}.`,
        );
      case "ConfigImportCommand": {
        const imported = yield* folder.load(InstanceDirectory.make(path.resolve(command.folder)));
        const after = configurationEntities(imported);
        const replaced = new Set(after.map(({ key }) => key.key));
        const before = [...configurationEntities(instance)];
        for (const { entity } of quarantinedStoredLoops(instance)) {
          if (replaced.has(entity.key.key)) {
            before.push(entity);
            continue;
          }
          yield* Effect.logInfo(
            "Kept a quarantined stored loop that the imported folder doesn't contain",
            { entity: entity.key.key },
          );
        }
        return yield* save(number, configurationDiff(before, after), command.message);
      }
      case "ConfigLogCommand": {
        const entityFilter = yield* Option.match(command.entity, {
          onNone: () => Effect.succeedNone,
          onSome: (key) => resolveKey(key).pipe(Effect.asSome),
        });
        const revisions = yield* store.list(entityFilter);
        return yield* Effect.forEach(
          revisions,
          (revision) =>
            Console.log(
              [
                revision.number,
                // Only the automatic upgrades at startup record no actor.
                Option.getOrElse(revision.actor, () => "usine"),
                DateTime.formatIso(revision.time),
                Option.getOrElse(revision.message, () => ""),
              ].join("\t"),
            ),
          { discard: true },
        );
      }
      case "ConfigEditCommand": {
        const resolved = yield* resolveKey(command.entity);
        const entity = entities.find(({ key }) => key.key === resolved.key);
        if (entity === undefined)
          return yield* ConfigCommandError.make({
            message: `Unknown ${command.entity.kind} ${command.entity.identifier}.`,
          });
        const editor = yield* Config.option(Config.String("EDITOR")).pipe(Effect.orDie);
        if (Option.isNone(editor) || editor.value.trim() === "")
          return yield* ConfigCommandError.make({
            message: "Set EDITOR to the editor command to use.",
          });
        const fs = yield* FileSystem.FileSystem;
        const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "usine-config-edit-" });
        const extension = entity.key.kind === "agent" || entity.key.kind === "loop" ? "md" : "yaml";
        const file = `${temporary}/entity.${extension}`;
        // A quarantined stored loop opens with its stored text.
        const quarantined = quarantinedStoredLoops(instance).some(
          (loop) => loop.entity.key.key === entity.key.key,
        );
        const formattedEntity = yield* quarantined
          ? formatQuarantinedLoop(entity)
          : formatConfigurationEntity(entity);
        yield* fs.writeFileString(file, formattedEntity);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exit = yield* spawner.exitCode(
          ChildProcess.make("sh", ["-c", `${editor.value} "$1"`, "usine-config-edit", file], {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          }),
        );
        if (Number(exit) !== 0)
          return yield* ConfigCommandError.make({
            message: `Editor exited with status ${exit}; no revision was written.`,
          });
        const latest = yield* store.read;
        if (latest.number !== number)
          return yield* StaleRevision.make({ expected: number, actual: latest.number });
        const parser = yield* ConfigParser;
        const contents = yield* fs.readFileString(file);
        const edited = yield* parseConfigurationEntity(parser, entity.key, contents);
        return yield* save(number, configurationDiff([entity], [edited]), Option.none());
      }
    }
  },
  Effect.catchTag("PlatformError", (cause) =>
    Effect.fail(ConfigurationStoreError.make({ operation: "edit configuration", cause })),
  ),
);

export const configCommand = (directory: InstanceDirectory, command: ConfigCommand) =>
  Effect.scoped(
    Effect.gen(function* () {
      const version = yield* packageVersion();
      const existing = yield* pendingMigrations(directory, version, {
        atStart: [configurationLedger, configurationUpgradeLedger],
        inRuntime: [],
      });
      const pending = Option.match(existing, {
        onNone: () => [],
        onSome: (store) => store.pending,
      });
      if (pending.length > 0) {
        yield* Effect.logInfo("Configuration command stopped before a migration without a backup", {
          instanceDirectory: directory,
          migrations: pending,
        });
        return yield* ConfigCommandError.make({
          message:
            "Nothing changed: the runtime store is from an older version. Run usine up first.",
        });
      }
      const databaseContext = yield* Layer.build(localSqliteLayer(directory));
      if (Option.isNone(existing))
        yield* recordStoreVersion(version).pipe(Effect.provideContext(databaseContext));
      const database = Layer.succeedContext(databaseContext);
      const context = yield* Layer.build(
        configurationLayer.pipe(
          Layer.provide(
            Layer.merge(instancePluginsLayer(directory), SourceFailures.layer).pipe(
              Layer.provide(database),
              Layer.provide(changeBusLayer),
            ),
          ),
          Layer.provide(database),
        ),
      );
      return yield* runConfigCommand(directory, command).pipe(Effect.provideContext(context));
    }),
  );
