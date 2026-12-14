import { ConfigurationEntityKey } from "@usine/config/configuration";
import { type Brand, Effect, Option, Schema } from "effect";

class ConfigExportCommand extends Schema.TaggedClass<
  ConfigExportCommand,
  Brand.Brand<"@usine/server/configuration/command/ConfigExportCommand">
>()("ConfigExportCommand", {
  folder: Schema.NonEmptyString,
}) {}
class ConfigImportCommand extends Schema.TaggedClass<
  ConfigImportCommand,
  Brand.Brand<"@usine/server/configuration/command/ConfigImportCommand">
>()("ConfigImportCommand", {
  folder: Schema.NonEmptyString,
  message: Schema.Option(Schema.String),
}) {}
class ConfigEditCommand extends Schema.TaggedClass<
  ConfigEditCommand,
  Brand.Brand<"@usine/server/configuration/command/ConfigEditCommand">
>()("ConfigEditCommand", {
  entity: ConfigurationEntityKey,
}) {}
class ConfigLogCommand extends Schema.TaggedClass<
  ConfigLogCommand,
  Brand.Brand<"@usine/server/configuration/command/ConfigLogCommand">
>()("ConfigLogCommand", {
  entity: Schema.Option(ConfigurationEntityKey),
}) {}
export const ConfigCommand = Schema.Union([
  ConfigExportCommand,
  ConfigImportCommand,
  ConfigEditCommand,
  ConfigLogCommand,
]);
export type ConfigCommand = typeof ConfigCommand.Type;

export class ConfigCommandError extends Schema.TaggedError<
  ConfigCommandError,
  Brand.Brand<"@usine/server/configuration/command/ConfigCommandError">
>()("ConfigCommandError", { message: Schema.String }) {}

const usage = () =>
  ConfigCommandError.make({
    message:
      "Use usine config export <folder>, import <folder> [--message <text>], edit <kind> <name>, or log [<kind> <name>]. Kinds: settings, worker, repository, project, label, loop, agent, binding, rule, plugin. Settings use the name instance, and a label uses project/label.",
  });

export const parseConfigCommand = (
  args: ReadonlyArray<string>,
): Effect.Effect<ConfigCommand, ConfigCommandError> =>
  Effect.gen(function* () {
    const [command, first, second, third] = args;
    switch (command) {
      case "export":
        if (args.length !== 2 || first === undefined || first === "" || first.startsWith("-"))
          return yield* usage();
        return ConfigExportCommand.make({ folder: first });
      case "import":
        if (
          first === undefined ||
          first === "" ||
          first.startsWith("-") ||
          !(args.length === 2 || (args.length === 4 && second === "--message"))
        )
          return yield* usage();
        return ConfigImportCommand.make({ folder: first, message: Option.fromUndefinedOr(third) });
      case "log":
      case "edit": {
        if (command === "log" && args.length === 1)
          return ConfigLogCommand.make({ entity: Option.none() });
        if (args.length !== 3) return yield* usage();
        const entity = yield* Schema.decodeUnknownEffect(ConfigurationEntityKey)({
          kind: first,
          identifier: second,
        }).pipe(Effect.mapError(usage));
        return command === "edit"
          ? ConfigEditCommand.make({ entity })
          : ConfigLogCommand.make({ entity: Option.some(entity) });
      }
      default:
        return yield* usage();
    }
  });
