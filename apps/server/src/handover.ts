import { type InstanceFiles, instanceFiles, type ProcessId } from "./instance/record.ts";
import type { InstanceDirectory } from "@usine/core/instance";
import { HANDOVER_LIMIT, type RunEngine } from "@usine/engine/engine";
import type { SupervisorHandover } from "@usine/orchestrator/conversation";
import { Duration, Effect, FileSystem } from "effect";

/** How long a handover waits for the running supervisor turns and the calls that members allowed. */
const TURN_LIMIT = Duration.minutes(2);

/**
 * How long a handover can take from the stop signal until the runtime closes. The rest of the
 * runtime's shutdown comes on top.
 */
export const SHUTDOWN_LIMIT = Duration.sum(HANDOVER_LIMIT, Duration.seconds(30));

/**
 * Asks the server `pid` to wait for its running attempts at the next stop. The service manager
 * sends the signal, which can't carry the request, so it is a file that names the process.
 */
export const requestWait = Effect.fn("Handover.requestWait")(function* (
  files: InstanceFiles,
  pid: ProcessId,
) {
  yield* Effect.annotateCurrentSpan({ pid, path: files.waitForAttempts });
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.writeFileString(files.waitForAttempts, `${pid}\n`, { mode: 0o600 });
});

/** Withdraws the request of `requestWait`: the server `pid`, if it waits already, hands over at once. */
export const withdrawWait = Effect.fn("Handover.withdrawWait")(function* (
  files: InstanceFiles,
  pid: ProcessId,
) {
  yield* Effect.annotateCurrentSpan({ pid, path: files.waitForAttempts });
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.remove(files.waitForAttempts, { force: true });
});

/** Whether the server `pid` was asked to wait for its running attempts. */
const waitRequested = Effect.fn("Handover.waitRequested")(function* (
  files: InstanceFiles,
  pid: ProcessId,
) {
  yield* Effect.annotateCurrentSpan({ pid, path: files.waitForAttempts });
  const fileSystem = yield* FileSystem.FileSystem;
  if (!(yield* fileSystem.exists(files.waitForAttempts))) return false;
  const named = yield* fileSystem.readFileString(files.waitForAttempts);
  return named.trim() === String(pid);
});

/**
 * How a stopping server ends its work before the runtime closes. It hands over: it starts no attempt
 * and no supervisor turn, and waits for the short phases of its attempts and for its turns. The next
 * start resumes the attempts whose agents still run. After `requestWait`, it first waits until every
 * attempt finishes, for at most `attemptLimit`.
 */
export const instanceHandover = Effect.fn("Handover.instance")(function* (options: {
  readonly directory: InstanceDirectory;
  readonly pid: ProcessId;
  readonly attemptLimit: Effect.Effect<Duration.Duration>;
}) {
  yield* Effect.annotateCurrentSpan({ pid: options.pid, instanceDirectory: options.directory });
  const fileSystem = yield* FileSystem.FileSystem;
  const waits = waitRequested(instanceFiles(options.directory), options.pid).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not read whether to wait for the running attempts; handing over", {
        reason: error.message,
      }).pipe(Effect.as(false)),
    ),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
  );
  const withdrawn = waits.pipe(
    Effect.delay("1 second"),
    Effect.repeat({ while: (waiting) => waiting }),
    Effect.andThen(Effect.logInfo("The stop no longer waits for the running attempts")),
  );
  return {
    /** The longest that the stop waits for the server's work, startup included. */
    deadline: Effect.gen(function* () {
      if (!(yield* waits)) return SHUTDOWN_LIMIT;
      const limit = yield* options.attemptLimit;
      return Duration.sum(limit, SHUTDOWN_LIMIT);
    }),
    work: Effect.fn("Handover.work")(function* (
      engine: Pick<RunEngine["Service"], "drain" | "handover">,
      turns: Pick<SupervisorHandover["Service"], "finish">,
    ) {
      yield* Effect.annotateCurrentSpan({ pid: options.pid });
      if (yield* waits) {
        const limit = yield* options.attemptLimit;
        yield* Effect.logInfo("The stop waits until the running attempts finish", {
          limitMilliseconds: Duration.toMillis(limit),
        });
        yield* Effect.raceFirst(engine.drain, withdrawn).pipe(Effect.timeoutOption(limit));
      }
      yield* Effect.all([engine.handover, turns.finish(TURN_LIMIT)], {
        concurrency: "unbounded",
        discard: true,
      });
    }),
  };
});
