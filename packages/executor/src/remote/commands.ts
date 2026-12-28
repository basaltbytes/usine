import {
  ExecShell,
  type HostInvocation,
  remoteCommandLine,
  HostUnreachable,
  type RemoteHost,
  remoteInput,
  RemoteShell,
  type SshCommand,
  sshArguments,
  SSH_FAILURE,
} from "@usine/agents/child-host";
import type { SshDestination } from "@usine/core/worker";
import { Effect, Record, Redacted, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import {
  allowlistedEnvironment,
  collectCommand,
  collectOutput,
  type CommandResult,
  type CommandTimeLimit,
  requireSuccess,
} from "../child-command.ts";
import { type ExecutorOperation, ExecutorOperationError } from "../executor.ts";

/**
 * The working directory and extra environment for a remote command. `scrub` is applied to the
 * output first, so a credential printed by git or gh isn't kept in any error, log, or parsed
 * result.
 */
export interface RemoteContext extends Pick<HostInvocation, "cwd" | "environment"> {
  readonly maxOutputBytes?: number | undefined;
  readonly scrub?: (text: string) => string;
}

export interface RemoteCommands {
  /** Returns the shell for one machine, used by the Attempt's children and the commands below. */
  readonly shellFor: (ssh: SshCommand, destination: SshDestination) => RemoteShell;
  /** Runs a local command, such as the exe.dev lobby, with only the SSH client's environment. */
  readonly local: (
    operation: ExecutorOperation,
    host: string,
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, ExecutorOperationError>;
  /**
   * Runs a remote command and returns its exit code and output without checking the exit code.
   * Fails with an `ExecutorOperationError` whose cause is `HostUnreachable` if the host can't run
   * the command or loses it: an exec transport failure, or an SSH client that exits with
   * `SSH_FAILURE`. Ends the command after 10 minutes unless `timeLimit` is `none`.
   */
  readonly inspect: (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    timeLimit?: CommandTimeLimit,
  ) => Effect.Effect<CommandResult, ExecutorOperationError>;
  /** Runs a remote command and returns its stdout. Fails if it exits non-zero. */
  readonly run: (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    context?: RemoteContext,
  ) => Effect.Effect<string, ExecutorOperationError>;
  /** Runs a remote command with `input` on stdin, so a secret isn't in the command line or logs. */
  readonly runWithInput: (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    input: Redacted.Redacted<string>,
  ) => Effect.Effect<string, ExecutorOperationError>;
}

/**
 * The variables the local SSH client inherits. GitHub and factory credentials in the
 * orchestrator environment aren't passed to the client or the machine.
 */
export const SSH_ENVIRONMENT_ALLOWLIST = [
  "HOME",
  "LANG",
  "LC_ALL",
  "PATH",
  "SHELL",
  "SSH_AGENT_PID",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "USER",
] as const;

/**
 * The default SSH client for remote Workers. Its keepalive options make a dead TCP connection
 * exit non-zero instead of hanging.
 */
export const DEFAULT_SSH: SshCommand = {
  command: "ssh",
  args: ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4"],
};

const encoder = new TextEncoder();

/** How `execute` runs a remote command. */
interface ExecuteOptions {
  /** The command's stdin; defaults to none. */
  readonly input?: Stream.Stream<Uint8Array>;
  /** The output limit of `collectOutput`. */
  readonly maxOutputBytes?: number | undefined;
  /** The time limit of `collectOutput`. */
  readonly timeLimit?: CommandTimeLimit | undefined;
  /** Applied to the SSH client's message before it goes into an error or a log. */
  readonly scrub?: (text: string) => string;
}

/** Returns `environment` as the values that `sendingShell` sends. */
export const redactedValues = (
  environment: Readonly<Record<string, string>>,
): Readonly<Record<string, Redacted.Redacted<string>>> =>
  Record.map(environment, (value) => Redacted.make(value));

/**
 * Returns `shell` with `variables` added to the environment block that each command reads from
 * stdin before it starts, so the values stay out of command arguments and the SSH client's
 * environment.
 */
export const sendingShell = (
  shell: RemoteHost,
  variables: Readonly<Record<string, Redacted.Redacted<string>>>,
): RemoteHost =>
  Object.keys(variables).length === 0
    ? shell
    : shell._tag === "RemoteShell"
      ? RemoteShell.make({
          ...shell,
          stdinEnvironment: { ...shell.stdinEnvironment, ...variables },
        })
      : ExecShell.make({ ...shell, stdinEnvironment: { ...shell.stdinEnvironment, ...variables } });

/**
 * Returns the shell of `shell`'s machine outside any container and without a stdin environment.
 * Its SSH client gives up connecting after `connectTimeoutSeconds`; an exec transport detects a
 * dead connection with its own keepalive.
 */
export const machineShellOf = (shell: RemoteHost, connectTimeoutSeconds: number): RemoteHost =>
  shell._tag === "RemoteShell"
    ? RemoteShell.make({
        ssh: {
          command: shell.ssh.command,
          args: [...shell.ssh.args, "-o", `ConnectTimeout=${connectTimeoutSeconds}`],
        },
        sshEnvironment: shell.sshEnvironment,
        destination: shell.destination,
      })
    : ExecShell.make({ transport: shell.transport, destination: shell.destination });

/** The `RemoteCommands` that use this process's spawner and the allowlisted SSH environment. */
export const remoteCommandsFor = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* allowlistedEnvironment(SSH_ENVIRONMENT_ALLOWLIST);

  const shellFor = (ssh: SshCommand, destination: SshDestination) =>
    RemoteShell.make({ ssh, sshEnvironment: environment, destination });

  const local = Effect.fn("RemoteExecutor.local")(function* (
    operation: ExecutorOperation,
    host: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    yield* Effect.annotateCurrentSpan({ host, operation });
    const result = yield* collectCommand(spawner, operation, command, args, {
      env: { ...environment },
      extendEnv: false,
      stdin: Stream.empty,
    });
    return yield* requireSuccess(operation, host, command, args, result);
  });

  /**
   * Runs `invocation` on `shell` and collects its output. An SSH client's `SSH_FAILURE` exit fails
   * like an exec transport failure, with an `ExecutorOperationError` whose cause is
   * `HostUnreachable`. Logs that failure at debug, so the caller chooses the level.
   */
  const execute = Effect.fn("RemoteExecutor.execute")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    invocation: HostInvocation & { readonly command: string },
    options: ExecuteOptions,
  ) {
    yield* Effect.annotateCurrentSpan({ host: shell.destination, operation });
    const {
      input = Stream.empty,
      maxOutputBytes,
      timeLimit,
      scrub = (text: string) => text,
    } = options;
    if (shell._tag === "ExecShell")
      return yield* collectOutput(
        operation,
        invocation.command,
        shell.transport.run(remoteCommandLine(shell, invocation), remoteInput(shell, input)),
        maxOutputBytes,
        timeLimit,
      );
    const result = yield* collectCommand(
      spawner,
      operation,
      shell.ssh.command,
      sshArguments(shell, invocation),
      { env: { ...shell.sshEnvironment }, extendEnv: false, stdin: remoteInput(shell, input) },
      maxOutputBytes,
      timeLimit,
    );
    if (result.exitCode !== SSH_FAILURE) return result;
    const cause = HostUnreachable.make({
      destination: shell.destination,
      message:
        scrub(result.stderr).trim() || `${shell.ssh.command} exited with code ${SSH_FAILURE}`,
    });
    yield* Effect.logDebug("The SSH client couldn't reach the host or lost the command", {
      operation,
      host: shell.destination,
      command: invocation.command,
      message: cause.message,
    });
    return yield* ExecutorOperationError.make({
      operation,
      message: `Can't reach ${cause.destination} to run ${invocation.command}: ${cause.message}`,
      cause,
    });
  });

  /** Returns the program and arguments to name in an error about `invocation` on `shell`. */
  const described = (shell: RemoteHost, invocation: HostInvocation) =>
    shell._tag === "RemoteShell"
      ? { command: shell.ssh.command, args: sshArguments(shell, invocation) }
      : { command: invocation.command, args: [...invocation.args] };

  const inspect = (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    timeLimit?: CommandTimeLimit,
  ): Effect.Effect<CommandResult, ExecutorOperationError> =>
    execute(operation, shell, { command, args }, { timeLimit });

  const run = Effect.fn("RemoteExecutor.run")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    context: RemoteContext = {},
  ) {
    const invocation = { cwd: context.cwd, environment: context.environment, command, args };
    const scrub = context.scrub ?? ((text: string) => text);
    const result = yield* execute(operation, shell, invocation, {
      maxOutputBytes: context.maxOutputBytes,
      scrub,
    });
    const failed = described(shell, invocation);
    return yield* requireSuccess(operation, shell.destination, failed.command, failed.args, {
      ...result,
      stdout: scrub(result.stdout),
      stderr: scrub(result.stderr),
    });
  });

  const runWithInput = Effect.fn("RemoteExecutor.runWithInput")(function* (
    operation: ExecutorOperation,
    shell: RemoteHost,
    command: string,
    args: ReadonlyArray<string>,
    input: Redacted.Redacted<string>,
  ) {
    const invocation = { command, args };
    const secret = Redacted.value(input);
    const scrub = (text: string) => (secret === "" ? text : text.replaceAll(secret, "[REDACTED]"));
    const result = yield* execute(operation, shell, invocation, {
      input: Stream.make(encoder.encode(secret)),
      scrub,
    });
    const failed = described(shell, invocation);
    return yield* requireSuccess(operation, shell.destination, failed.command, failed.args, {
      ...result,
      stdout: scrub(result.stdout),
      stderr: scrub(result.stderr),
    });
  });

  return {
    shellFor,
    local,
    inspect,
    run,
    runWithInput,
  } satisfies RemoteCommands;
});
