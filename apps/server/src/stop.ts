import { readAdminToken } from "./auth/local.ts";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { type Brand, Config, Console, Duration, Effect, Option, Schema } from "effect";
import { DEFAULT_START_TIMEOUT_SECONDS, type LifecycleOptions, type Port } from "./cli.ts";
import { requestWait, SHUTDOWN_LIMIT, withdrawWait } from "./handover.ts";
import { instanceFiles, type InstanceRecord, ProcessId } from "./instance/record.ts";
import { gatewayTokenVariables, hasLiveAttempt, listRuns } from "./instance/operator-api.ts";
import { readUnfinished } from "./instance/unfinished.ts";
import { probeInstance, processAlive, signalProcess } from "./instance/state.ts";
import { configuredLaunchdService, launchdState } from "./instance/launchd.ts";
import {
  ServiceUnit,
  supervisingService,
  stopService,
  serviceStopCommand,
} from "./instance/service.ts";

const EXIT_POLL_INTERVAL = "200 millis";
/** How long a stop waits by default: the server's handover, and the shutdown after it. */
const STOP_TIMEOUT = Duration.sum(SHUTDOWN_LIMIT, Duration.seconds(30));
/** The longest that the process can take to exit after the second signal. */
const SECOND_SIGNAL_TIMEOUT = Duration.seconds(60);
/** How long the process can take to exit after `SIGKILL`. */
const KILL_EXIT_TIMEOUT = Duration.seconds(5);

/** The CLI command that stops the instance. */
export const LifecycleCommandName = Schema.Literals(["stop", "restart", "upgrade"]);
export type LifecycleCommandName = typeof LifecycleCommandName.Type;

/** The instance process still waited for running Attempts after the timeout. It goes on. */
export class StopTimeoutError extends Schema.TaggedError<
  StopTimeoutError,
  Brand.Brand<"@usine/server/stop/StopTimeoutError">
>("@usine/server/StopTimeoutError")("StopTimeoutError", {
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Schema.Duration,
  /** The Runs whose Attempts are still live, or none if the instance didn't list them. */
  runs: Schema.Array(RunId),
  /** The service that supervises the instance. */
  unit: Schema.Option(ServiceUnit),
}) {}

/** The instance process still ran `timeout` after it got `SIGKILL`. */
export class KillTimeoutError extends Schema.TaggedError<
  KillTimeoutError,
  Brand.Brand<"@usine/server/stop/KillTimeoutError">
>("@usine/server/KillTimeoutError")("KillTimeoutError", {
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Schema.Duration,
}) {}

/** The file that tells the server whether to wait for its running Attempts can't be changed. */
export class WaitRequestError extends Schema.TaggedError<
  WaitRequestError,
  Brand.Brand<"@usine/server/stop/WaitRequestError">
>("@usine/server/WaitRequestError")("WaitRequestError", {
  command: LifecycleCommandName,
  path: Schema.String,
  reason: Schema.String,
}) {}

/** No `usine up` runs in the instance folder. */
export class InstanceNotRunningError extends Schema.TaggedError<
  InstanceNotRunningError,
  Brand.Brand<"@usine/server/stop/InstanceNotRunningError">
>("@usine/server/InstanceNotRunningError")("InstanceNotRunningError", {
  command: LifecycleCommandName,
  directory: Schema.String,
}) {}

/** A process holds the instance lock without an instance record, so its launch is unknown. */
export class UnrecordedInstanceError extends Schema.TaggedError<
  UnrecordedInstanceError,
  Brand.Brand<"@usine/server/stop/UnrecordedInstanceError">
>("@usine/server/UnrecordedInstanceError")("UnrecordedInstanceError", {
  command: LifecycleCommandName,
  directory: Schema.String,
  pid: Schema.Option(ProcessId),
}) {}

/**
 * Neither the shell that would start the new `usine up` nor `.env` sets variables that its startup
 * needs.
 */
export class MissingEnvironmentError extends Schema.TaggedError<
  MissingEnvironmentError,
  Brand.Brand<"@usine/server/stop/MissingEnvironmentError">
>("@usine/server/MissingEnvironmentError")("MissingEnvironmentError", {
  command: LifecycleCommandName,
  variables: Schema.Array(Schema.NonEmptyString),
}) {}

/**
 * Says that the instance runs a release older than this CLI's, so `command` skipped what
 * `consequence` names.
 */
const olderInstance = (command: LifecycleCommandName, port: Port, consequence: string) =>
  Effect.logInfo("The instance runs an older release without the views; skipping a check", {
    command,
    port,
  }).pipe(
    Effect.andThen(
      Console.log(`The running usine is older than this CLI's release, so ${consequence}`),
    ),
  );

/**
 * Fails with `MissingEnvironmentError` if the current `ConfigProvider` lacks a gateway admin token
 * variable of the instance that listens on `port`. The new `usine up` inherits this process's
 * environment and reads the instance folder's `.env`, and doesn't start without them.
 */
export const refuseMissingEnvironment = Effect.fn("Cli.refuseMissingEnvironment")(function* (
  command: LifecycleCommandName,
  port: Port,
  directory: InstanceDirectory,
) {
  const names = yield* gatewayTokenVariables(port, directory).pipe(
    Effect.catchTags({
      OperatorApiError: (error) =>
        Effect.logWarning("Could not read the gateway token variables of the instance", {
          url: error.url,
          reason: error.reason,
        }).pipe(Effect.as<ReadonlyArray<string>>([])),
      OlderInstanceError: () =>
        olderInstance(
          command,
          port,
          `usine ${command} didn't check that the next start has the gateway variables it needs.`,
        ).pipe(Effect.as<ReadonlyArray<string>>([])),
    }),
  );
  const missing: Array<string> = [];
  for (const name of names) {
    const configuredValue = yield* Config.option(Config.String(name)).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    if (Option.isNone(configuredValue)) missing.push(name);
  }
  if (missing.length === 0) return;
  yield* Effect.logInfo("Refusing to stop the instance: the new process would lack variables", {
    command,
    variables: missing,
  });
  return yield* MissingEnvironmentError.make({ command, variables: missing });
});

/**
 * Returns the Runs with a live Attempt. Returns none and prints why if they are unknown: the
 * operator API doesn't answer, or the instance runs an older release, which doesn't list them.
 */
const liveRuns = (command: LifecycleCommandName, port: Port, directory: InstanceDirectory) =>
  listRuns(port, directory).pipe(
    Effect.map((runs): ReadonlyArray<RunId> => runs.filter(hasLiveAttempt).map(({ id }) => id)),
    Effect.catchTags({
      OperatorApiError: (error) =>
        Effect.logWarning("Could not list the running runs", {
          url: error.url,
          reason: error.reason,
        }).pipe(
          Effect.andThen(
            Console.log(`usine ${command} couldn't list the running attempts: ${error.reason}`),
          ),
          Effect.as<ReadonlyArray<RunId>>([]),
        ),
      OlderInstanceError: () =>
        olderInstance(command, port, `usine ${command} can't list its running attempts.`).pipe(
          Effect.as<ReadonlyArray<RunId>>([]),
        ),
    }),
  );

/** Returns `true` once the process has exited, or `false` after `timeout`. */
const waitForExit = (pid: ProcessId, timeout: Duration.Duration) =>
  Effect.gen(function* () {
    while (yield* processAlive(pid)) yield* Effect.sleep(EXIT_POLL_INTERVAL);
  }).pipe(Effect.timeoutOption(timeout), Effect.map(Option.isSome));

/**
 * Ends the handover of a process that didn't exit within `timeout` with a second `SIGTERM`, then
 * sends `SIGKILL`, and waits for it to exit.
 */
const endProcess = Effect.fn("Cli.endProcess")(function* (
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Duration.Duration,
) {
  yield* Effect.annotateCurrentSpan({ command, pid });
  yield* signalProcess(pid, "SIGTERM");
  yield* Console.log(
    `usine (pid ${pid}) did not exit within ${Duration.format(timeout)}. Sent a second SIGTERM, which skips the rest of the handover.`,
  );
  const grace = Duration.min(timeout, SECOND_SIGNAL_TIMEOUT);
  if (yield* waitForExit(pid, grace)) return;
  yield* signalProcess(pid, "SIGKILL");
  yield* Console.log(
    `usine (pid ${pid}) did not exit within ${Duration.format(grace)}. Sent SIGKILL.`,
  );
  if (yield* waitForExit(pid, KILL_EXIT_TIMEOUT)) return;
  yield* Effect.logWarning("The instance process did not exit after SIGKILL", {
    command,
    pid,
    timeoutSeconds: Duration.toSeconds(KILL_EXIT_TIMEOUT),
  });
  return yield* KillTimeoutError.make({ command, pid, timeout: KILL_EXIT_TIMEOUT });
});

/** How long the commands of `options` wait for a new process that stays silent. */
export const startTimeout = ({ timeout }: LifecycleOptions): Duration.Duration =>
  Option.getOrElse(timeout, () => Duration.seconds(DEFAULT_START_TIMEOUT_SECONDS));

const attemptsOf = (runs: ReadonlyArray<RunId>) =>
  `${runs.length === 1 ? "1 attempt" : `${runs.length} attempts`} (${runs.length === 1 ? "run" : "runs"} ${runs.join(", ")})`;

/**
 * Stops the instance process and waits for it to exit: through its service manager if `unit` runs
 * it, so that the supervisor doesn't restart it, else with `SIGTERM`. The server then hands over,
 * or first waits for its running Attempts with `wait`. Without `wait`, a process that still runs
 * after the timeout gets a second `SIGTERM`, which skips the handover, and then `SIGKILL`. Doesn't
 * repeat the first signal to a process that records that it is stopping. Prints the count of
 * unfinished Attempts that the process left, or that it left none.
 */
export const stopProcess = Effect.fn("Cli.stopProcess")(function* (
  command: LifecycleCommandName,
  pid: ProcessId,
  record: Option.Option<InstanceRecord>,
  unit: Option.Option<ServiceUnit>,
  options: LifecycleOptions,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  yield* Effect.annotateCurrentSpan({
    command,
    pid,
    wait: options.wait,
    unit: Option.getOrUndefined(unit),
  });
  if (Option.isNone(record)) yield* readAdminToken(directory);
  const files = instanceFiles(directory);
  const stopping = Option.exists(record, ({ stoppingSince }) => stoppingSince !== undefined);
  const port = Option.map(record, ({ launch }) => launch.port);
  const none: ReadonlyArray<RunId> = [];
  const live = Option.match(port, {
    onNone: () => Effect.succeed(none),
    onSome: (current) => liveRuns(command, current, directory),
  });
  const running = yield* live;
  const fileFailure = (error: { readonly message: string }) =>
    WaitRequestError.make({ command, path: files.waitForAttempts, reason: error.message });
  if (!options.wait) yield* withdrawWait(files, pid).pipe(Effect.mapError(fileFailure));
  else if (!stopping) yield* requestWait(files, pid).pipe(Effect.mapError(fileFailure));
  if (stopping) {
    yield* Console.log(`usine (pid ${pid}) is already stopping. Waiting for it to exit.`);
  } else if (Option.isSome(unit)) {
    yield* Console.log(`Stopping usine (pid ${pid}) with ${serviceStopCommand(unit.value)}.`);
    yield* stopService(unit.value);
    yield* Effect.logInfo("Asked the service manager to stop the instance's service", {
      command,
      pid,
      unit: unit.value,
    });
  } else {
    yield* Console.log(`Stopping usine (pid ${pid}).`);
    yield* signalProcess(pid, "SIGTERM");
  }
  if (running.length > 0)
    yield* Console.log(
      options.wait
        ? `Waiting for ${attemptsOf(running)} to finish.`
        : `Handing over ${attemptsOf(running)}: usine starts no other attempt, and finishes short phases in at most 5 minutes.`,
    );
  const limit = Option.getOrElse(options.timeout, () =>
    options.wait ? Duration.infinity : STOP_TIMEOUT,
  );
  if (!(yield* waitForExit(pid, limit))) {
    yield* Effect.logWarning("The instance process did not exit before the timeout", {
      command,
      pid,
      wait: options.wait,
      timeoutSeconds: Duration.toSeconds(limit),
    });
    if (options.wait) {
      const runs = yield* live;
      return yield* StopTimeoutError.make({ command, pid, timeout: limit, runs, unit });
    }
    yield* endProcess(command, pid, limit);
  }
  const unfinished = yield* readUnfinished(files, pid);
  yield* Effect.logInfo("The instance process exited", {
    command,
    pid,
    unfinished: Option.getOrUndefined(unfinished),
  });
  yield* Console.log(
    Option.match(unfinished, {
      onNone: () =>
        "usine stopped. It left no count of unfinished attempts; the next start resumes any.",
      onSome: (runs) =>
        runs.length === 0
          ? "usine stopped."
          : `usine stopped. ${attemptsOf(runs)} ${runs.length === 1 ? "stays" : "stay"} unfinished and ${runs.length === 1 ? "resumes" : "resume"} at the next start.`,
    }),
  );
});

/** Stops the `usine up` of the instance folder, and succeeds if none runs. */
export const stop = Effect.fn("Cli.stop")(function* (
  directory: InstanceDirectory,
  options: LifecycleOptions,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory });
  const state = yield* probeInstance(directory);
  if (state._tag === "Stopped") {
    const service = yield* configuredLaunchdService;
    if (Option.isSome(service)) {
      yield* Effect.annotateCurrentSpan({ service: service.value });
      const job = yield* launchdState(service.value);
      if (Option.isSome(job)) {
        yield* Console.log(`Stopping usine with ${serviceStopCommand(service.value)}.`);
        yield* stopService(service.value);
        yield* Effect.logInfo("Unloaded the launchd job while no process held the instance lock", {
          instanceDirectory: directory,
          service: service.value,
        });
        yield* Console.log("usine stopped.");
        return;
      }
    }
    yield* Console.log(`usine is not running in ${directory}.`);
    return;
  }
  if (state._tag === "Running") {
    const { record } = state;
    const unit = yield* supervisingService(record);
    return yield* stopProcess("stop", record.pid, Option.some(record), unit, options, directory);
  }
  if (Option.isNone(state.pid)) {
    return yield* UnrecordedInstanceError.make({ command: "stop", directory, pid: state.pid });
  }
  return yield* stopProcess(
    "stop",
    state.pid.value,
    Option.none(),
    Option.none(),
    options,
    directory,
  );
});
