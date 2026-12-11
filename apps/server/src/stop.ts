import { readAdminToken } from "./auth/local.ts";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { type Brand, Config, Console, Duration, Effect, Option, Schema } from "effect";
import type { LifecycleOptions, Port } from "./cli.ts";
import { type InstanceRecord, ProcessId } from "./instance/record.ts";
import { gatewayTokenVariables, hasLiveAttempt, listRuns } from "./instance/operator-api.ts";
import { probeInstance, processAlive, signalProcess } from "./instance/state.ts";
import { configuredLaunchdService, launchdState } from "./instance/launchd.ts";
import {
  ServiceUnit,
  supervisingService,
  stopService,
  serviceStopCommand,
} from "./instance/service.ts";

const EXIT_POLL_INTERVAL = "200 millis";
/** Separates the two signals of `--force`, so that the OS doesn't merge them into one. */
const SECOND_SIGNAL_DELAY = "250 millis";
/** How long `--force` waits for the process to exit after `SIGKILL`. */
const KILL_EXIT_TIMEOUT = Duration.seconds(5);

/** The CLI command that stops the instance. */
export const LifecycleCommandName = Schema.Literals(["stop", "restart", "upgrade"]);
export type LifecycleCommandName = typeof LifecycleCommandName.Type;

/** The instance process didn't exit within the timeout. Its drain continues. */
export class StopTimeoutError extends Schema.TaggedError<
  StopTimeoutError,
  Brand.Brand<"@usine/server/stop/StopTimeoutError">
>("@usine/server/StopTimeoutError")("StopTimeoutError", {
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Schema.Duration,
  /** The Runs whose Attempts were live when the stop started. */
  runs: Schema.Array(RunId),
  /** The service that supervises the instance. */
  unit: Schema.Option(ServiceUnit),
}) {}

/** The instance process still ran `timeout` after `--force` sent it `SIGKILL`. */
export class KillTimeoutError extends Schema.TaggedError<
  KillTimeoutError,
  Brand.Brand<"@usine/server/stop/KillTimeoutError">
>("@usine/server/KillTimeoutError")("KillTimeoutError", {
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Schema.Duration,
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

/** Runs have live Attempts, and the operator didn't pass `--force`. */
export class LiveAttemptsError extends Schema.TaggedError<
  LiveAttemptsError,
  Brand.Brand<"@usine/server/stop/LiveAttemptsError">
>("@usine/server/LiveAttemptsError")("LiveAttemptsError", {
  command: LifecycleCommandName,
  runs: Schema.Array(RunId),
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
 * Returns the Runs with a live Attempt, none if the operator API doesn't answer, or `None` if the
 * instance runs an older release, which doesn't list them.
 */
const liveRuns = (port: Port, directory: InstanceDirectory) =>
  listRuns(port, directory).pipe(
    Effect.map((runs) => Option.some(runs.filter(hasLiveAttempt).map(({ id }) => id))),
    Effect.catchTags({
      OperatorApiError: (error) =>
        Effect.logWarning("Could not list the running runs; the drain still waits for them", {
          url: error.url,
          reason: error.reason,
        }).pipe(Effect.as(Option.some<ReadonlyArray<RunId>>([]))),
      OlderInstanceError: (error) =>
        Effect.logDebug("The instance doesn't list its runs", { url: error.url }).pipe(
          Effect.as(Option.none<ReadonlyArray<RunId>>()),
        ),
    }),
  );

/**
 * Fails with `LiveAttemptsError` if a Run of the instance that listens on `port` has a live
 * Attempt, unless `force` is set.
 */
export const refuseLiveAttempts = Effect.fn("Cli.refuseLiveAttempts")(function* (
  command: LifecycleCommandName,
  port: Port,
  force: boolean,
  directory: InstanceDirectory = InstanceDirectory.make(process.cwd()),
) {
  if (force) return;
  const listed = yield* liveRuns(port, directory);
  if (Option.isNone(listed))
    return yield* olderInstance(
      command,
      port,
      `usine ${command} didn't check for running attempts.`,
    );
  const runs = listed.value;
  if (runs.length === 0) return;
  yield* Effect.logInfo("Refusing to stop the instance while runs have live attempts", {
    command,
    runs,
  });
  return yield* LiveAttemptsError.make({ command, runs });
});

/** Returns `true` once the process has exited, or `false` after `timeout`. */
const waitForExit = (pid: ProcessId, timeout: Duration.Duration) =>
  Effect.gen(function* () {
    while (yield* processAlive(pid)) yield* Effect.sleep(EXIT_POLL_INTERVAL);
  }).pipe(Effect.timeoutOption(timeout), Effect.map(Option.isSome));

/**
 * Sends `SIGKILL` to a process that a forced stop didn't end within `timeout`, and waits for it to
 * exit.
 */
const killProcess = Effect.fn("Cli.killProcess")(function* (
  command: LifecycleCommandName,
  pid: ProcessId,
  timeout: Duration.Duration,
) {
  yield* Effect.annotateCurrentSpan({ command, pid });
  yield* signalProcess(pid, "SIGKILL");
  yield* Console.log(
    `usine (pid ${pid}) did not exit within ${Duration.format(timeout)}. Sent SIGKILL: the next start reattaches the running attempts.`,
  );
  if (yield* waitForExit(pid, KILL_EXIT_TIMEOUT)) return;
  yield* Effect.logWarning("The instance process did not exit after SIGKILL", {
    command,
    pid,
    timeoutSeconds: Duration.toSeconds(KILL_EXIT_TIMEOUT),
  });
  return yield* KillTimeoutError.make({ command, pid, timeout: KILL_EXIT_TIMEOUT });
});

/**
 * Starts the drain of the instance process and waits for the process to exit: through
 * its service manager if `unit` runs it, so that the supervisor doesn't restart it, else with
 * `SIGTERM`. With `force`, sends a second `SIGTERM`, which ends the drain without waiting for
 * running Attempts, and sends `SIGKILL` if the process still runs after the timeout. Doesn't repeat
 * the first signal to a process that records that it is stopping.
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
    force: options.force,
    unit: Option.getOrUndefined(unit),
  });
  if (Option.isNone(record)) yield* readAdminToken(directory);
  const stopping = Option.exists(record, ({ stoppingSince }) => stoppingSince !== undefined);
  const port = Option.map(record, ({ launch }) => launch.port);
  const listed = Option.isSome(port)
    ? yield* liveRuns(port.value, directory)
    : Option.some<ReadonlyArray<RunId>>([]);
  // A forced stop doesn't wait for the running attempts.
  if (Option.isNone(listed) && Option.isSome(port) && !options.force)
    yield* olderInstance(
      command,
      port.value,
      `usine ${command} can't list its running attempts. The drain still waits for them to end.`,
    );
  const runs = Option.getOrElse(listed, (): ReadonlyArray<RunId> => []);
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
  if (options.force) {
    yield* Effect.sleep(SECOND_SIGNAL_DELAY);
    if (yield* processAlive(pid)) {
      yield* signalProcess(pid, "SIGTERM");
      yield* Console.log(
        "Sent a second SIGTERM: usine stops without waiting for running attempts, and the next start reattaches them.",
      );
    }
  } else if (runs.length > 0) {
    yield* Console.log(
      `Waiting for the running attempts of ${runs.length === 1 ? "run" : "runs"} ${runs.join(", ")} to end.`,
    );
  }
  if (!(yield* waitForExit(pid, options.timeout))) {
    yield* Effect.logWarning("The instance process did not exit before the timeout", {
      command,
      pid,
      force: options.force,
      timeoutSeconds: Duration.toSeconds(options.timeout),
    });
    if (!options.force) {
      return yield* StopTimeoutError.make({ command, pid, timeout: options.timeout, runs, unit });
    }
    yield* killProcess(command, pid, options.timeout);
  }
  yield* Effect.logInfo("The instance process exited", { command, pid });
  yield* Console.log("usine stopped.");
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
