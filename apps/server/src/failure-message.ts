import type { configCommand } from "./configuration/cli.ts";
import { ConfigurationInvalid } from "@usine/config/configuration";
import { exeDevWorkerRefusal } from "@usine/config/factory";
import { apiErrors } from "@usine/api/errors";
import { plainText } from "@usine/core/message";
import { Duration, type Effect, Match, Option, Schema } from "effect";
import type { signIn } from "./auth/cli.ts";
import type { backup } from "./backup.ts";
import type { CliUsageError, CliVersionError } from "./cli.ts";
import type { ApiVersionError } from "./api-package.ts";
import { LaunchdService } from "./instance/launchd.ts";
import { type ServiceUnit, serviceOutput, serviceStartCommand } from "./instance/service.ts";
import type { upDetached } from "./detach.ts";
import type { exportRun } from "./export-run.ts";
import type { rerunWorkflow } from "./rerun-workflow.ts";
import type {
  computerCheckCommand,
  computerCommand,
  computerSignInCommand,
} from "./computer/cli.ts";
import type { mcpCommand } from "./mcp/cli.ts";
import type { pluginCommand } from "./plugins/cli.ts";
import type { providerCommand } from "./providers/cli.ts";
import type { instanceEnvironment } from "./instance/environment.ts";
import type { replaceGitHubApp } from "./replace-github-app.ts";
import type { restart } from "./restart.ts";
import type { status } from "./status.ts";
import type { LifecycleCommandName, stop } from "./stop.ts";
import type { up } from "./up.ts";
import type { UpgradeFailedError, upgrade } from "./upgrade/upgrade.ts";

/** The expected failures of CLI commands. Defects aren't included and still crash. */
export type CliFailure =
  | Effect.Error<ReturnType<typeof configCommand>>
  | Effect.Error<ReturnType<typeof pluginCommand>>
  | CliUsageError
  | CliVersionError
  | ApiVersionError
  | Effect.Error<ReturnType<typeof instanceEnvironment>>
  | Effect.Error<ReturnType<typeof up>>
  | Effect.Error<ReturnType<typeof upDetached>>
  | Effect.Error<ReturnType<typeof status>>
  | Effect.Error<ReturnType<typeof stop>>
  | Effect.Error<ReturnType<typeof restart>>
  | Effect.Error<ReturnType<typeof upgrade>>
  | Effect.Error<ReturnType<typeof backup>>
  | Effect.Error<ReturnType<typeof replaceGitHubApp>>
  | Effect.Error<ReturnType<typeof exportRun>>
  | Effect.Error<ReturnType<typeof mcpCommand>>
  | Effect.Error<ReturnType<typeof computerCommand>>
  | Effect.Error<ReturnType<typeof computerCheckCommand>>
  | Effect.Error<ReturnType<typeof computerSignInCommand>>
  | Effect.Error<ReturnType<typeof rerunWorkflow>>
  | Effect.Error<ReturnType<typeof signIn>>
  | Effect.Error<ReturnType<typeof providerCommand>>;

/** Whether a CLI failure is an API error, such as a refusal of the member store at startup. */
const isApiError = Schema.is(Schema.Union(apiErrors));

const messageOf = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.NonEmptyString }));

/** Trims `text` and removes a final period, so it can end a sentence. */
const clause = (text: string): string => text.trim().replace(/\.$/u, "");

/**
 * Returns the first line of the cause's message in parentheses, or an empty string if `message`
 * already contains it.
 */
const because = (cause: unknown, message = ""): string =>
  Option.match(messageOf(cause), {
    onNone: () => "",
    onSome: ({ message: reason }) => {
      const line = clause(reason.split("\n")[0] ?? "");
      return line === "" || message.includes(line) ? "" : ` (${line})`;
    },
  });

const isConfigurationInvalid = Schema.is(ConfigurationInvalid);

/** Lists the `problems` of a configuration, one per line, each with its entity and its field. */
const problemLines = (problems: ConfigurationInvalid["problems"]): string =>
  problems
    .map(({ file, stage, message, details = [] }) => {
      const [detail, ...others] = details;
      const field =
        others.length === 0 && detail?.message === message && detail.path.length > 0
          ? `${detail.path.join(".")}: `
          : "";
      return `${file} (${stage}): ${field}${message}`;
    })
    .join("\n");

/**
 * Returns the operator message for a failed backup of the runtime store. `openHint` explains how
 * to fix an unreadable source.
 */
const backupFailure = (
  failure: {
    readonly operation: "open" | "stage" | "copy" | "publish";
    readonly source: string;
    readonly destination: string;
    readonly reason: string;
  },
  openHint: string,
) => {
  const { source, destination, reason } = failure;
  return Match.value(failure.operation).pipe(
    Match.when("open", () => `Could not open ${source} (${reason}). ${openHint}`),
    Match.when(
      "copy",
      () =>
        `Could not copy ${source} to ${destination} (${reason}). Check the source database and the output directory's free space and permissions.`,
    ),
    Match.when(
      "stage",
      () =>
        `Could not create a backup at ${destination} (${reason}). Choose an existing writable output directory.`,
    ),
    Match.when("publish", () =>
      reason === "AlreadyExists"
        ? `Could not save the backup to ${destination} (${reason}): the file already exists. Choose a different filename.`
        : `Could not save the backup to ${destination} (${reason}). Check the destination path and permissions. The filesystem must support hard links.`,
    ),
    Match.exhaustive,
  );
};

const holderOf = (holder: Option.Option<number>): string =>
  Option.match(holder, { onNone: () => "", onSome: (pid) => ` (pid ${pid})` });

const runList = (runs: ReadonlyArray<string>): string =>
  `${runs.length === 1 ? "run" : "runs"} ${runs.join(", ")}`;

const waitingFor = (runs: ReadonlyArray<string>): string =>
  runs.length === 0 ? "" : `, waiting for the running attempts of ${runList(runs)}`;

/** Returns the supervised or detached start command. */
const startCommand = (unit: Option.Option<ServiceUnit>): string =>
  Option.match(unit, {
    onNone: () => "usine up --detach",
    onSome: serviceStartCommand,
  });

const stopTimeout = (
  command: LifecycleCommandName,
  pid: number,
  timeout: Duration.Duration,
  runs: ReadonlyArray<string>,
  unit: Option.Option<ServiceUnit>,
): string => {
  const still = `usine (pid ${pid}) is still stopping after ${Duration.format(timeout)}${waitingFor(runs)}. It goes on.`;
  return Match.value(command).pipe(
    Match.when(
      "stop",
      () =>
        `${still} Run usine stop --wait to keep waiting, or usine stop to stop now; the next usine up resumes the running attempts.`,
    ),
    Match.when(
      "restart",
      () =>
        `usine restart started no new process: ${still} Wait for it with usine stop --wait, then run ${startCommand(unit)}, or run usine restart to restart now.`,
    ),
    Match.when(
      "upgrade",
      () =>
        `usine upgrade left the pin unchanged: ${still} Run usine upgrade again after it exits, or run it now without --wait.`,
    ),
    Match.exhaustive,
  );
};

const rollback = (failure: UpgradeFailedError): string =>
  [
    `To roll back to ${failure.previous}:`,
    `1. ${Option.match(failure.commit, {
      onNone: () => `Set @usine/server back to ${failure.previous} in package.json.`,
      onSome: (commit) =>
        `Run git revert --no-edit ${commit}, or set @usine/server back to ${failure.previous} in package.json.`,
    })}`,
    `2. Run ${failure.packageManager} install.`,
    ...Option.toArray(
      Option.map(
        failure.backup,
        (backup) =>
          `3. Move .usine/runtime.sqlite aside with its -wal and -shm files. Copy ${backup} to .usine/runtime.sqlite.`,
      ),
    ),
    `${Option.isSome(failure.backup) ? 4 : 3}. Run ${startCommand(failure.unit)}.`,
  ].join("\n");

const logLines = (tail: string): string =>
  tail === "" ? "The log is empty." : `The last lines of .usine/usine.log:\n${tail}`;

/** Returns where to read the output of a start that failed: the service's journal, or the log. */
const startOutput = (failure: UpgradeFailedError): string =>
  Option.match(failure.unit, {
    onNone: () => logLines(failure.tail),
    onSome: (unit) => `Read its output at ${serviceOutput(unit)}.`,
  });

/** Returns where to check a start that runs but doesn't answer. */
const stillRuns = (failure: UpgradeFailedError): string =>
  Option.match(failure.unit, {
    onNone: () =>
      `It still runs: check .usine/usine.log, or stop it with usine stop. ${logLines(failure.tail)}`,
    onSome: (unit) => `It still runs: check ${serviceOutput(unit)}, or stop it with usine stop.`,
  });

/**
 * Returns the operator message for a failed CLI command, with the file, setting, Worker, or Run at
 * fault and the next step.
 */
export const failureMessage = (failure: CliFailure): string =>
  isApiError(failure) ? plainText(failure.message) : tagged(failure);

const tagged = (failure: Exclude<CliFailure, (typeof apiErrors)[number]["Type"]>): string =>
  Match.valueTags(failure, {
    UpgradeError: ({ message }) => message,
    CliUsageError: ({ message }) => message,
    CliVersionError: ({ cause }) =>
      `Could not read the installed @usine/server version${because(cause)}. Reinstall @usine/server.`,
    ApiVersionError: ({ cause }) =>
      `Could not read the installed @usine/api version or contract${because(cause)}. Reinstall @usine/server.`,
    EnvironmentFileError: ({ path, reason }) =>
      `usine did nothing: could not read ${path} (${clause(reason)}). usine reads it for the variables that the environment doesn't set. Make it readable, or remove it.`,
    ReplaceAppError: ({ message }) => message,
    RunNotFoundError: ({ runId }) => `Run ${runId} was not found.`,
    RunExportError: ({ runId, operation, path, reason }) =>
      `Could not ${operation} the evidence for run ${runId} at ${path} (${reason}). Check the instance database, and choose a new writable output path.`,
    RuntimeStoreBackupError: (error) =>
      backupFailure(
        error,
        "Run usine backup from the instance folder that contains .usine/runtime.sqlite.",
      ),
    MigrationBackupError: ({ path, reason }) =>
      `usine up did not start: could not back up the runtime store to ${path} (${clause(reason)}). Check the folder's free space and permissions, then run usine up again.`,
    VolatileInstanceDirectoryError: ({ directory, root }) =>
      `usine up did not start: ${directory} is inside ${root}, which the OS clears. The runtime store in it is the only copy of every run and transcript. Move the instance folder, or pass --allow-volatile-instance (or set USINE_ALLOW_VOLATILE_INSTANCE=1) to start anyway.`,
    WindowsDriveInstanceError: ({ directory, mountPoint, source }) =>
      `usine up did not start: ${directory} is on the Windows drive ${source}, mounted at ${mountPoint}. usine needs a Linux filesystem for its database and for its credential files, which have mode 0600. Create the instance folder in your Linux home directory, such as ~/usine-instance, and run usine up there.`,
    InstanceInUseError: ({ directory, holder }) =>
      `usine up did not start: another usine process${holderOf(holder)} is running in ${directory}. It might still be finishing its attempts. Wait for it to exit, or stop it, then run usine up again.`,
    InstanceLockError: ({ directory, reason }) =>
      `usine up did not start: could not lock ${directory}/.usine/instance.lock (${reason}). Check that the folder is writable.`,
    InstanceRecordWriteError: ({ path, reason }) =>
      `usine up stopped: could not write ${path} (${clause(reason)}). Check that the folder is writable, then run usine up again.`,
    InstanceIdError: ({ operation, path, reason }) =>
      operation === "create"
        ? `usine up did not start: could not create ${path} (${clause(reason)}). Check that the folder is writable.`
        : `usine up did not start: could not read the instance ID in ${path} (${clause(reason)}). Restore the file, or delete it so that usine up creates a new ID. With a new ID, usine no longer removes the attempt containers that it left on SSH workers before; remove those with docker rm.`,
    PortInUseError: ({ port, holder }) =>
      `usine up stopped: port ${port} is already in use${holderOf(holder)}. Stop that process, or run usine up --port <port> with another port.`,
    HarnessRegistrationError: ({ message }) =>
      `usine up did not start: ${clause(message)}. Check the registered harness descriptors and runtimes.`,
    ServerStartError: ({ host, port, cause }) =>
      `usine up stopped: could not listen on ${host.includes(":") ? `[${host}]` : host}:${port}${because(cause)}. Run usine up --host <address> with an address on this machine, or use --port <port> to change the port.`,
    ResourceAttributesError: ({ variable, message }) =>
      `usine up did not start: ${variable} is invalid: ${clause(message)}. Set it to comma-separated key=value pairs with percent-encoded keys and values, or unset it.`,
    GitHubIdentityError: ({ message }) => `usine up stopped: ${message}`,
    GitHubAppRequiredError: ({ kind }) =>
      `usine up did not start: ${kind} workers need the GitHub App, whose ID labels their machines. Set up the App, or use local workers.`,
    AdminTokenError: ({ message }) => message,
    SignInError: ({ message }) => message,
    ProviderCommandError: ({ message }) => message,
    OperatorCommandError: ({ message }) => plainText(message),
    McpStartError: ({ message }) => message,
    ComputerStartError: ({ message }) => message,
    ComputerLinkEnded: ({ message }) => message,
    ConfigCommandError: ({ message }) => message,
    PluginCommandError: ({ message }) => message,
    PlatformError: ({ message }) => `${clause(message)}.`,
    PluginNotInstalledError: ({ source, reason }) => `${source} wasn't installed: ${reason}`,
    PluginNotDeclaredError: ({ failure, next }) => `${failureMessage(failure)}\n${next}`,
    PluginNotRemovedError: ({ message }) => message,
    PluginsFolderError: ({ operation, path, reason }) =>
      `Could not ${operation} ${path}: ${clause(reason)}.`,
    NpmError: ({ reason }) => `npm failed: ${clause(reason)}.`,
    ConfigurationInvalid: ({ problems }) =>
      `Configuration is invalid; no revision was written.\n${problemLines(problems)}`,
    ConfigurationStoreError: ({ operation, cause }) =>
      isConfigurationInvalid(cause)
        ? `Configuration store error: could not ${operation}.\n${problemLines(cause.problems)}`
        : `Configuration store error: could not ${operation}${because(cause)}.`,
    StaleRevision: ({ expected, actual }) =>
      `Configuration changed from revision ${expected} to ${actual}. No revision was written. Export or edit the current configuration and try again.`,
    UnsupportedWorkerError: ({ worker, kind }) =>
      kind === "exe.dev"
        ? `usine up did not start: ${exeDevWorkerRefusal(worker)} Then run usine up again.`
        : `usine up did not start: worker "${worker}" has kind ${kind}, which differs from the other workers in usine.yaml. usine up runs all workers with one executor. Give every worker under workers the same kind.`,
    WorkerCapabilityError: ({ worker, capability, message, cause }) =>
      `usine up did not start: worker "${worker}" failed its ${capability} check: ${clause(message)}${because(cause, message)}. Fix the worker or its entry under workers in usine.yaml, then run usine up again.`,
    ExecutorOperationError: ({ operation, message, cause }) =>
      `usine up stopped: worker ${operation} failed: ${clause(message)}${because(cause, message)}.`,
    CredentialUnavailableError: ({ repository, message }) =>
      `usine up stopped: no GitHub access to "${repository}": ${clause(message)}. Check that the GitHub App is installed on "${repository}".`,
    AppAuthenticationError: ({ message }) =>
      `usine up stopped: the GitHub App could not authenticate: ${clause(message)}. Check USINE_GITHUB_APP_ID and USINE_GITHUB_PRIVATE_KEY, or .usine/github-app.json.`,
    EnginePersistenceError: ({ operation, cause }) =>
      `usine up stopped: runtime store error: could not ${operation}${because(cause)}. Check .usine/runtime.sqlite and its folder.`,
    HttpDispatcherError: ({ operation, message }) =>
      `usine up did not start: could not ${operation} for the server's HTTP requests (${clause(message)}). Check the httpProxy value in the settings.json of Pi's agent folder (~/.pi/agent, or PI_CODING_AGENT_DIR), and the http_proxy, https_proxy, HTTP_PROXY, and HTTPS_PROXY variables (the lowercase ones take precedence), then run usine up again.`,
    AttemptCancellationError: ({ attemptId, cause }) =>
      `usine up stopped: attempt ${attemptId} could not be canceled${because(cause)}.`,
    RunOperationRejectedError: ({ runId, operation, state }) =>
      `Cannot ${operation} run ${runId} while it is ${state.toLowerCase()}.`,
    RunRetryBlockedError: ({ message }) => message,
    OutcomeLabelsRefusedError: ({ message }) => message,
    RunInterventionRejectedError: ({ message }) => message,
    SignalError: ({ pid, signal, reason }) =>
      `Could not send ${signal} to pid ${pid} (${clause(reason)}). Run the command as the user that started usine.`,
    StopTimeoutError: ({ command, pid, timeout, runs, unit }) =>
      stopTimeout(command, pid, timeout, runs, unit),
    KillTimeoutError: ({ command, pid, timeout }) =>
      `usine (pid ${pid}) still runs ${Duration.format(timeout)} after usine ${command} sent it SIGKILL. Check the process with ps -p ${pid}, then run usine ${command} again.`,
    InstanceNotRunningError: ({ command, directory }) =>
      `usine ${command} did nothing: usine is not running in ${directory}. Start it with usine up --detach.`,
    UnrecordedInstanceError: ({ command, directory, pid }) =>
      Option.match(pid, {
        onNone: () =>
          `usine ${command} did nothing: a process holds ${directory}/.usine/instance.lock, but .usine/instance.pid names no running process. Wait for it to finish starting, then run usine ${command} again.`,
        onSome: (holder) =>
          `usine ${command} did nothing: usine (pid ${holder}) runs in ${directory} without a readable .usine/instance.json, so its port and command line are unknown. It is a usine version that doesn't write one, or it is still starting. Stop it with usine stop, then start it with usine up --detach.`,
      }),
    ListeningPortsError: ({ pid, reason }) =>
      `usine restart left the instance running: usine (pid ${pid}) runs without a readable .usine/instance.json, and the ports it listens on are unknown (${clause(reason)}). usine restart can't check its running attempts or gateway variables without them. Run usine restart as the user that started usine, or stop it with usine stop, then start it with usine up --detach.`,
    MissingEnvironmentError: ({ command, variables }) =>
      `usine ${command} left the instance running: neither this shell nor .env sets ${variables.join(", ")}, which the new usine up reads at startup for its ${variables.length === 1 ? "gateway" : "gateways"}. The new process gets the environment of the shell that runs usine ${command}, and reads .env in the instance folder. Add ${variables.length === 1 ? "it" : "them"} to .env, then run usine ${command} again.`,
    WaitRequestError: ({ command, path, reason }) =>
      `usine ${command} left the instance running: could not change ${path} (${clause(reason)}). Run the command as the user that started usine.`,
    DetachedStartError: ({ outcome, pid, exit, timeout, port, log, tail }) =>
      outcome === "exited"
        ? `usine up exited (${Option.getOrElse(exit, () => "unknown status")}) before it finished starting on port ${port}. ${logLines(tail)}`
        : `usine up${holderOf(pid)} didn't finish starting on port ${port}, and wrote nothing to ${log} for ${Duration.format(timeout)}. It still runs. Check ${log}, or stop it with usine stop.`,
    DetachedSpawnError: ({ command, reason }) =>
      `Could not start ${command} in the background (${clause(reason)}).`,
    LaunchctlError: ({ command, service, reason }) =>
      `${command} failed (${clause(reason)}). Run the command in the login session that owns ${service} and check its plist and log files.`,
    SystemctlError: ({ command, unit, reason }) =>
      `${command} failed (${clause(reason)}). ${unit} runs usine, so usine manages it with systemctl. Run the command as a user that may start and stop ${unit}, such as root, or let this user manage it with the polkit rule in the guide to running the orchestrator on a server.`,
    ServiceStartError: ({ unit, outcome, state, timeout }) =>
      outcome === "failed"
        ? `${Schema.is(LaunchdService)(unit) ? `launchctl kickstart ${unit}` : serviceStartCommand(unit)} ran, but the service was ${state} before usine finished starting, and is now stopped. Read its output at ${serviceOutput(unit)}, then run ${startCommand(Option.some(unit))}.`
        : `${unit} started, but usine didn't finish starting within ${Duration.format(timeout)}, and the service is ${state}. Read ${serviceOutput(unit)} and check it with usine status.`,
    EngineOutsideInstanceError: ({ script, version, packaged }) =>
      packaged
        ? `usine upgrade changed nothing: the running engine, @usine/server ${version}, runs from ${script}, outside this instance's node_modules. To upgrade that install, run usine backup <file>, then npm install --global @usine/server@<version>, then usine restart.`
        : `usine upgrade changed nothing: the running engine, @usine/server ${version}, runs from ${script}, a checkout outside this instance. Pull and build that checkout (git pull, pnpm install --frozen-lockfile, pnpm build), then run usine restart.`,
    EnginePinError: ({ path, missing, linked }) =>
      missing
        ? `usine upgrade changed nothing: ${path} doesn't exist. usine upgrade moves the @usine/server pin of an instance that installs the engine from npm. To upgrade a global install, run npm install --global @usine/server@<version>.`
        : Option.match(linked, {
            onNone: () =>
              `usine upgrade changed nothing: ${path} doesn't pin @usine/server to a registry version. Add it with an exact version, such as "@usine/server": "0.3.0", and install it.`,
            onSome: (spec) =>
              `usine upgrade changed nothing: ${path} points @usine/server at ${spec}. Update that folder, then run usine restart.`,
          }),
    InstanceManifestError: ({ path, reason }) =>
      `Could not read ${path} (${clause(reason)}). Fix the file, then run the command again.`,
    PackageLookupError: ({ packageName, spec, reason }) =>
      `Could not find ${packageName}${spec === "*" ? "" : `@${spec}`} on the npm registry (${clause(reason)}). Check the version, and the registry in .npmrc.`,
    UpgradeFileError: ({ path, reason }) =>
      `usine upgrade stopped: could not access ${path} (${clause(reason)}).`,
    PluginRefusedError: ({ target, contract, plugins }) =>
      `usine upgrade changed nothing: @usine/server ${target} ships @usine/plugin ${contract}, and ${plugins.length === 1 ? "a declared plugin doesn't" : "declared plugins don't"} accept it. ${plugins.map(({ name, package: packageName, reason }) => `${name} (${packageName}): ${clause(reason)}.`).join(" ")} Update ${plugins.length === 1 ? "that plugin" : "those plugins"} to a version that accepts @usine/plugin ${contract}, remove ${plugins.length === 1 ? "it" : "them"} from plugins, or upgrade to a release that ${plugins.length === 1 ? "it accepts" : "they accept"}.`,
    OverridesInstallError: ({ reason, packageManager }) =>
      `usine upgrade could not install after it changed the plugin overrides: ${clause(reason)}. package.json and the lockfile are back as they were. Fix the cause, then run usine upgrade again, or run ${packageManager} install.`,
    UpgradeFailedError: (failure) =>
      Match.value(failure.stage).pipe(
        Match.when(
          "install",
          () =>
            `usine upgrade could not install @usine/server ${failure.target}: ${clause(failure.reason)}. package.json and the lockfile are back at ${failure.previous}, and the instance is stopped. Run ${failure.packageManager} install, then usine up --detach.`,
        ),
        Match.when(
          "start",
          () =>
            `@usine/server ${failure.target} did not start: ${failure.reason}. The instance is stopped. ${startOutput(failure)}\n\n${rollback(failure)}`,
        ),
        Match.when(
          "listen",
          () =>
            `@usine/server ${failure.target} started, but ${failure.reason}. ${stillRuns(failure)}\n\n${rollback(failure)}`,
        ),
        Match.when(
          "version",
          () =>
            `Expected @usine/server ${failure.target}, but ${failure.reason}. Before you roll back, stop the instance with usine stop.\n\n${rollback(failure)}`,
        ),
        Match.exhaustive,
      ),
  });
