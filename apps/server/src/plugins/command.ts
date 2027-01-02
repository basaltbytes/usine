import { type Brand, Effect, Option, Schema } from "effect";

/** Installs a plugin and declares it. */
export class PluginAddCommand extends Schema.TaggedClass<
  PluginAddCommand,
  Brand.Brand<"@usine/server/plugins/command/PluginAddCommand">
>()("PluginAddCommand", {
  source: Schema.NonEmptyString,
  /** The file with the plugin's entry, or `None` to open the editor. */
  entry: Schema.Option(Schema.NonEmptyString),
}) {}

/** Lists the plugins that ship with the server or are installed. */
class PluginListCommand extends Schema.TaggedClass<
  PluginListCommand,
  Brand.Brand<"@usine/server/plugins/command/PluginListCommand">
>()("PluginListCommand", {}) {}

/** Removes a plugin's entry and its package. */
export class PluginRemoveCommand extends Schema.TaggedClass<
  PluginRemoveCommand,
  Brand.Brand<"@usine/server/plugins/command/PluginRemoveCommand">
>()("PluginRemoveCommand", { name: Schema.NonEmptyString }) {}

export const PluginCommand = Schema.Union([
  PluginAddCommand,
  PluginListCommand,
  PluginRemoveCommand,
]);
export type PluginCommand = typeof PluginCommand.Type;

/** A `usine plugin` command that can't run as it is written. */
export class PluginCommandError extends Schema.TaggedError<
  PluginCommandError,
  Brand.Brand<"@usine/server/plugins/command/PluginCommandError">
>()("PluginCommandError", { message: Schema.String }) {}

const USAGE = `Usage:
  usine plugin add <source> [--entry <file>]
  usine plugin list
  usine plugin remove <name>

<source> is an npm package, such as @usine/plugin-sentry or usine-plugin-echo@1.2.0,
or a GitHub repository, such as github:acme/usine-plugin-foo#v1.0.0.`;

const usage = () => PluginCommandError.make({ message: USAGE });

/** Returns the error for `operands` that a command doesn't take, which names an unknown option. */
const refuse = (operands: ReadonlyArray<string>) => {
  const option = operands.find((arg) => arg.startsWith("-") && !/^--entry(?:=|$)/u.test(arg));
  return option === undefined
    ? usage()
    : PluginCommandError.make({ message: `Unknown option ${option}\n\n${USAGE}` });
};

const isOperand = (value: string | undefined): value is string =>
  value !== undefined && value !== "" && !value.startsWith("-");

export const parsePluginCommand = (
  args: ReadonlyArray<string>,
): Effect.Effect<PluginCommand, PluginCommandError> => {
  const [command, ...rest] = args;
  switch (command) {
    case "add": {
      const flag = rest.findIndex((arg) => arg === "--entry" || arg.startsWith("--entry="));
      const inline = rest[flag]?.startsWith("--entry=") === true;
      const entry = inline ? rest[flag]?.slice("--entry=".length) : rest[flag + 1];
      const end = inline ? flag + 1 : flag + 2;
      const operands = flag < 0 ? rest : [...rest.slice(0, flag), ...rest.slice(end)];
      const [source] = operands;
      if (operands.length !== 1 || !isOperand(source)) return Effect.fail(refuse(operands));
      if (flag < 0) return Effect.succeed(PluginAddCommand.make({ source, entry: Option.none() }));
      return isOperand(entry)
        ? Effect.succeed(PluginAddCommand.make({ source, entry: Option.some(entry) }))
        : Effect.fail(usage());
    }
    case "list":
      return rest.length === 0
        ? Effect.succeed(PluginListCommand.make())
        : Effect.fail(refuse(rest));
    case "remove": {
      const [name] = rest;
      return rest.length === 1 && isOperand(name)
        ? Effect.succeed(PluginRemoveCommand.make({ name }))
        : Effect.fail(refuse(rest));
    }
    default:
      return Effect.fail(refuse(args));
  }
};
