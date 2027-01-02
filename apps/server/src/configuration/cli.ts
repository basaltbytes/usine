import { localActor } from "@usine/core/operator";
import {
  StaleRevision,
  ConfigurationStore,
  ConfigurationStoreError,
  configurationDiff,
  configurationEntities,
  quarantinedEntities,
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
import { InstanceDirectory } from "@usine/core/instance";
import { Console, DateTime, Effect, Option, Path } from "effect";
import { ConfigCommand, ConfigCommandError } from "./command.ts";
import { editText } from "./editor.ts";
import { initializeConfiguration } from "./runtime.ts";
import { withStoredConfiguration } from "./stored.ts";
import { declareInEditor } from "../plugins/cli.ts";
import { commitEntries, declaredInstallations, type ReadInstallations } from "../plugins/save.ts";

/**
 * Runs `command` on the configuration store. `installations` has the installs of the declared
 * plugins from before the store loaded their manifests.
 */
export const runConfigCommand = Effect.fn("Cli.config")(
  function* (
    directory: InstanceDirectory,
    command: ConfigCommand,
    installations: ReadInstallations,
  ) {
    const path = yield* Path.Path;
    const store = yield* ConfigurationStore;
    const folder = yield* ConfigurationFolder;
    if (command._tag === "ConfigImportCommand") {
      const current = yield* store.read;
      if (Option.isNone(current.instance)) {
        const imported = yield* folder.load(InstanceDirectory.make(path.resolve(command.folder)));
        const revision = yield* commitEntries(directory, installations, {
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
    // A quarantined stored loop or rule is an entity that an operator reads and replaces.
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
        const revision = yield* commitEntries(directory, installations, {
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
      case "ConfigExportCommand": {
        yield* folder.export(InstanceDirectory.make(path.resolve(command.folder)), instance);
        yield* Console.log(`Exported revision ${number} to ${path.resolve(command.folder)}.`);
        const left = quarantinedEntities(instance).map(
          ({ entity: { key } }) => `${key.kind} ${key.identifier}`,
        );
        if (left.length > 0) yield* Console.log(`Not exported: ${left.join(", ")}.`);
        return;
      }
      case "ConfigImportCommand": {
        const imported = yield* folder.load(InstanceDirectory.make(path.resolve(command.folder)));
        const after = configurationEntities(imported);
        const replaced = new Set(after.map(({ key }) => key.key));
        const before = [...configurationEntities(instance)];
        for (const { entity } of quarantinedEntities(instance)) {
          if (replaced.has(entity.key.key)) {
            before.push(entity);
            continue;
          }
          yield* Effect.logInfo(
            "Kept a quarantined stored entity that the imported folder doesn't contain",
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
        const extension = entity.key.kind === "agent" || entity.key.kind === "loop" ? "md" : "yaml";
        // A quarantined stored entity opens with its stored text.
        const quarantined = quarantinedEntities(instance).some(
          (quarantine) => quarantine.entity.key.key === entity.key.key,
        );
        const formattedEntity = yield* quarantined
          ? formatQuarantinedLoop(entity)
          : formatConfigurationEntity(entity);
        const { text: contents } = yield* editText(formattedEntity, extension);
        const latest = yield* store.read;
        if (latest.number !== number)
          return yield* StaleRevision.make({ expected: number, actual: latest.number });
        const parser = yield* ConfigParser;
        const edited = yield* parseConfigurationEntity(parser, entity.key, contents);
        return yield* save(number, configurationDiff([entity], [edited]), Option.none());
      }
    }
  },
  Effect.catchTag("PlatformError", (cause) =>
    Effect.fail(ConfigurationStoreError.make({ operation: "edit configuration", cause })),
  ),
);

export const configCommand = Effect.fn("Cli.configCommand")(function* (
  directory: InstanceDirectory,
  command: ConfigCommand,
) {
  if (
    command._tag === "ConfigEditCommand" &&
    command.entity.kind === "plugin" &&
    (yield* declareInEditor(directory, command.entity.identifier))
  )
    return;
  const savesEntries =
    command._tag === "ConfigImportCommand" ||
    (command._tag === "ConfigEditCommand" && command.entity.kind === "plugin");
  const installations: ReadInstallations = savesEntries
    ? yield* declaredInstallations(directory)
    : new Map();
  yield* withStoredConfiguration(
    directory,
    Option.none(),
    runConfigCommand(directory, command, installations),
  );
});
