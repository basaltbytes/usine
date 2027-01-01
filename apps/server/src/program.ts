import type { ConfigCommand } from "./configuration/command.ts";
import type { PluginCommand } from "./plugins/command.ts";
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { InstanceDirectory } from "@usine/core/instance";
import {
  Config,
  ConfigProvider,
  Console,
  Effect,
  identity,
  Match,
  Option,
  References,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { CLI_USAGE, type CliEnvironment, packageVersion, parseCli } from "./cli.ts";
import { failureMessage } from "./failure-message.ts";
import { instanceEnvironment } from "./instance/environment.ts";
import { loggerLayer } from "./logger.ts";

/** The exit status of `usine status` when no `usine up` runs, as for LSB init scripts. */
const NOT_RUNNING_STATUS = 3;

const exitWith = (message: string) =>
  Console.error(message).pipe(
    Effect.andThen(
      Effect.sync(() => {
        process.exitCode = 1;
      }),
    ),
  );

const cliEnvironment: Config.Config<CliEnvironment> = Config.all({
  host: Config.option(Config.String("USINE_HOST")),
  web: Config.option(Config.String("USINE_WEB")),
  uiUrl: Config.option(Config.String("USINE_UI_URL")),
  noWeb: Config.option(Config.String("USINE_NO_WEB")),
  allowInsecureHttp: Config.option(Config.String("USINE_ALLOW_INSECURE_HTTP")),
  port: Config.option(Config.String("USINE_PORT")),
  origin: Config.option(Config.String("USINE_ORIGIN")),
  logLevel: Config.option(Config.String("USINE_LOG_LEVEL")),
  allowVolatileInstance: Config.option(Config.String("USINE_ALLOW_VOLATILE_INSTANCE")),
});

// Untraced: a span around `usine up`, which never returns, would parent every span it exports.
const runCommand = Effect.fnUntraced(function* (directory: InstanceDirectory) {
  // An environment and a parsed .env don't fail to load, so a ConfigError here is a defect.
  const environment = yield* Effect.orDie(cliEnvironment);
  const command = yield* parseCli(process.argv.slice(2), environment);
  const configurationCommand = (config: ConfigCommand) =>
    Effect.flatMap(
      Effect.promise(() => import("./configuration/cli.ts")),
      ({ configCommand }) => configCommand(directory, config),
    );
  // The log lines of the npm install and the trial load would hide the command's own, and the
  // command prints why it fails.
  const pluginCommand = (plugin: PluginCommand) =>
    Effect.flatMap(
      Effect.promise(() => import("./plugins/cli.ts")),
      ({ pluginCommand }) => pluginCommand(directory, plugin),
    ).pipe(
      Effect.provideService(References.LogToStderr, true),
      Option.isSome(environment.logLevel)
        ? identity
        : Effect.provideService(References.MinimumLogLevel, "Error"),
    );
  return yield* Match.valueTags(command, {
    ProviderCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./providers/cli.ts")),
        ({ providerCommand }) => providerCommand(directory, command),
      ),
    CreateIssueCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./create-issue.ts")),
        ({ createIssue }) => createIssue(directory, command),
      ),
    RerunWorkflowCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./rerun-workflow.ts")),
        ({ rerunWorkflow }) => rerunWorkflow(directory, command),
      ),
    McpCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./mcp/cli.ts")),
        ({ mcpCommand }) => mcpCommand(directory, command),
      ).pipe(Effect.provideService(References.LogToStderr, true)),
    ComputerCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./computer/cli.ts")),
        ({ computerCommand }) => Effect.scoped(computerCommand(command)),
      ).pipe(Effect.provideService(References.LogToStderr, true)),
    ComputerCheckCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./computer/cli.ts")),
        ({ computerCheckCommand }) => computerCheckCommand(command),
      ).pipe(Effect.provideService(References.LogToStderr, true)),
    ComputerSignInCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./computer/cli.ts")),
        ({ computerSignInCommand }) => computerSignInCommand(command),
      ),
    SignInCommand: (command) =>
      Effect.flatMap(
        Effect.promise(() => import("./auth/cli.ts")),
        ({ signIn }) => signIn(directory, command),
      ),
    ConfigExportCommand: configurationCommand,
    ConfigImportCommand: configurationCommand,
    ConfigEditCommand: configurationCommand,
    ConfigLogCommand: configurationCommand,
    PluginAddCommand: pluginCommand,
    PluginListCommand: pluginCommand,
    PluginRemoveCommand: pluginCommand,
    HelpCommand: () => Console.log(CLI_USAGE),
    VersionCommand: () => Effect.flatMap(packageVersion(), Console.log),
    ExportRunCommand: ({ runId, output }) =>
      Effect.flatMap(
        Effect.promise(() => import("./export-run.ts")),
        ({ exportRun }) => exportRun(runId, output),
      ),
    BackupCommand: ({ output }) =>
      Effect.flatMap(
        Effect.promise(() => import("./backup.ts")),
        ({ backup }) => backup(directory, output),
      ),
    ReplaceGitHubAppCommand: () =>
      Effect.flatMap(
        Effect.promise(() => import("./replace-github-app.ts")),
        ({ replaceGitHubApp }) => replaceGitHubApp(directory),
      ),
    UpCommand: (command) =>
      command.detach
        ? Effect.flatMap(
            Effect.promise(() => import("./detach.ts")),
            ({ upDetached }) => upDetached(directory, command),
          )
        : Effect.flatMap(
            Effect.promise(() => import("./up.ts")),
            ({ up }) => up(command),
          ),
    StatusCommand: () =>
      Effect.flatMap(
        Effect.promise(() => import("./status.ts")),
        ({ status }) => status(directory),
      ).pipe(
        Effect.flatMap(({ running, lines }) =>
          Effect.forEach(lines, (line) => Console.log(line), { discard: true }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (!running) process.exitCode = NOT_RUNNING_STATUS;
              }),
            ),
          ),
        ),
      ),
    StopCommand: ({ options }) =>
      Effect.flatMap(
        Effect.promise(() => import("./stop.ts")),
        ({ stop }) => stop(directory, options),
      ),
    RestartCommand: ({ options }) =>
      Effect.flatMap(
        Effect.promise(() => import("./restart.ts")),
        ({ restart, fallbackLaunch }) => restart(directory, options, fallbackLaunch(environment)),
      ),
    UpgradeCommand: (upgradeCommand) =>
      Effect.flatMap(
        Effect.promise(() =>
          Promise.all([import("./upgrade/upgrade.ts"), import("./upgrade/plugins.ts")]),
        ),
        ([{ upgrade }, { PluginUpgradeSources }]) =>
          // @effect-diagnostics-next-line strictEffectProvide:off -- The entry point of usine upgrade, which reads plugin compatibility from npm.
          upgrade(directory, upgradeCommand).pipe(Effect.provide(PluginUpgradeSources.layer)),
      ),
  });
});

const main = Effect.gen(function* () {
  const directory = InstanceDirectory.make(process.cwd());
  // The process environment, with its blank variables, which `instanceEnvironment` reads as unset
  // except a blank `USINE_GITHUB_TOKEN`.
  const environment = yield* instanceEnvironment(
    directory,
    ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
  );
  return yield* runCommand(directory).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, environment),
  );
}).pipe(
  Effect.provide([NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer, loggerLayer]),
  // Only typed failures are caught: a defect still crashes with its full cause.
  Effect.catch((failure) => failure.pipe(failureMessage, exitWith)),
);

NodeRuntime.runMain(main);
