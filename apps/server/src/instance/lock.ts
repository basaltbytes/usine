import { DatabaseSync } from "node:sqlite";
import type { InstanceDirectory } from "@usine/core/instance";
import {
  type Brand,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { holdFileLock, isSqliteBusy } from "../file-lock.ts";
import {
  type InstanceFiles,
  InstanceRecord,
  ProcessId,
  instanceFiles,
  readPid,
  writeRecord,
  writeRecordSync,
} from "./record.ts";

/** Another `usine up` has the instance lock, possibly while still draining its Attempts. */
export class InstanceInUseError extends Schema.TaggedError<
  InstanceInUseError,
  Brand.Brand<"@usine/server/instance/lock/InstanceInUseError">
>("@usine/server/InstanceInUseError")("InstanceInUseError", {
  directory: Schema.String,
  /** The PID of the lock holder, if it could be read. */
  holder: Schema.Option(ProcessId),
}) {}

/** The instance lock could not be created or acquired for a reason other than another holder. */
export class InstanceLockError extends Schema.TaggedError<
  InstanceLockError,
  Brand.Brand<"@usine/server/instance/lock/InstanceLockError">
>("@usine/server/InstanceLockError")("InstanceLockError", {
  directory: Schema.String,
  reason: Schema.String,
}) {}

/** `.usine/instance.json` couldn't be updated after the start. */
export class InstanceRecordWriteError extends Schema.TaggedError<
  InstanceRecordWriteError,
  Brand.Brand<"@usine/server/instance/lock/InstanceRecordWriteError">
>("@usine/server/InstanceRecordWriteError")("InstanceRecordWriteError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/** How long a start waits for the readers of the instance lock, such as `lockHeld`, to finish. */
const LOCK_READER_WAIT = Duration.seconds(1);

/** Spaces the retries of a failed record update. */
const RECORD_RETRY_INTERVAL = "100 millis";
const RECORD_RETRIES = 5;

const reasonOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Returns whether a process holds the instance lock, without creating the lock file. */
export const lockHeld = Effect.fn("Instance.lockHeld")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  const lockError = (cause: unknown) =>
    InstanceLockError.make({ directory: files.folder, reason: reasonOf(cause) });
  if (!(yield* fileSystem.exists(files.lock).pipe(Effect.mapError(lockError)))) return false;
  return yield* Effect.try({
    try: () => {
      // The holder's exclusive transaction blocks readers, so a read fails with SQLITE_BUSY.
      const database = new DatabaseSync(files.lock, { readOnly: true, timeout: 0 });
      try {
        database.prepare("SELECT count(*) FROM sqlite_master").get();
        return false;
      } catch (cause) {
        if (isSqliteBusy(cause)) return true;
        throw cause;
      } finally {
        database.close();
      }
    },
    catch: lockError,
  });
});

/**
 * Removes the PID file, then the record. If the PID file stays, the record stays too, so that a
 * reader never takes the process for a usine version that writes only the PID file.
 */
const removeInstanceFiles = (fileSystem: FileSystem.FileSystem, files: InstanceFiles) =>
  Effect.forEach(
    [files.pid, files.record],
    (path) =>
      fileSystem.remove(path, { force: true }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not remove an instance file on exit", {
            path,
            message: error.message,
          }),
        ),
      ),
    { discard: true },
  ).pipe(Effect.ignore);

/**
 * Returns a function that adds fields to the record that the process wrote. It writes
 * synchronously, so a signal listener can't interleave with another update and lose its field.
 * Throws on failure.
 */
const recordUpdater = (files: InstanceFiles, initial: InstanceRecord) => {
  let current = initial;
  return (fields: Partial<Pick<InstanceRecord, "answering" | "stoppingSince">>) => {
    current = InstanceRecord.make({ ...current, ...fields });
    writeRecordSync(files, current);
  };
};

/**
 * Records the `stoppingSince` of the process on its first `SIGINT` or `SIGTERM`, so that `usine stop`
 * doesn't send a second signal that would skip the handover.
 */
const markStoppingOnSignal = (files: InstanceFiles, update: ReturnType<typeof recordUpdater>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let marked = false;
        const onSignal = () => {
          if (marked) return;
          marked = true;
          try {
            update({ stoppingSince: DateTime.nowUnsafe() });
          } catch (cause) {
            Effect.runForkWith(context)(
              Effect.logWarning("Could not record that the instance is stopping", {
                path: files.record,
                cause,
              }),
            );
          }
        };
        process.prependListener("SIGINT", onSignal);
        process.prependListener("SIGTERM", onSignal);
        return onSignal;
      }),
      (onSignal) =>
        Effect.sync(() => {
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
        }),
    );
  });

/**
 * Acquires the instance lock for the scope, so only one `usine up` opens the stores. The lock is an
 * exclusive SQLite transaction on `.usine/instance.lock`, released by the OS on exit. Another holder
 * is refused after `LOCK_READER_WAIT`. Writes `.usine/instance.pid` and `.usine/instance.json`, and
 * removes both when the scope closes. Returns `markAnswering`, which records that the process
 * answers on its port. It retries a failed write, then fails with `InstanceRecordWriteError`, and
 * does nothing once the record says so.
 */
export const holdInstance = Effect.fn("Server.holdInstance")(function* (
  directory: InstanceDirectory,
  record: InstanceRecord,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const files = instanceFiles(directory);
  const lockError = (cause: unknown) =>
    InstanceLockError.make({ directory, reason: reasonOf(cause) });
  const refuse = Effect.fn("Server.refuseInstance")(function* () {
    const holder = yield* readPid(files);
    yield* Effect.logWarning("Another usine process holds the instance folder", {
      instanceDirectory: directory,
      holder: Option.getOrUndefined(holder),
    });
    return yield* InstanceInUseError.make({ directory, holder });
  });
  yield* fileSystem
    .makeDirectory(files.folder, { recursive: true })
    .pipe(Effect.mapError(lockError));
  yield* holdFileLock(files.lock, LOCK_READER_WAIT).pipe(
    Effect.catchTags({
      FileLockedError: refuse,
      FileLockError: ({ message }) =>
        Effect.fail(InstanceLockError.make({ directory, reason: message })),
    }),
  );
  yield* Effect.acquireRelease(
    // The record comes first, so a reader that finds the PID finds the record too.
    Effect.all([
      writeRecord(files, record),
      fileSystem.writeFileString(files.pid, `${record.pid}\n`),
    ]).pipe(Effect.mapError(lockError)),
    () => removeInstanceFiles(fileSystem, files),
  );
  const update = recordUpdater(files, record);
  yield* markStoppingOnSignal(files, update);
  yield* Effect.logInfo("Holding the instance folder", {
    instanceDirectory: directory,
    pid: record.pid,
    version: record.version,
  });
  const answering = yield* Ref.make(false);
  const markAnswering = Effect.fn("Server.markAnswering")(function* () {
    yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, pid: record.pid });
    if (yield* Ref.get(answering)) return;
    yield* Effect.try({
      try: () => update({ answering: true }),
      catch: (cause) =>
        InstanceRecordWriteError.make({ path: files.record, reason: reasonOf(cause) }),
    }).pipe(
      Effect.retry(($) =>
        $(Schedule.spaced(RECORD_RETRY_INTERVAL)).pipe(
          Schedule.upTo({ times: RECORD_RETRIES }),
          Schedule.tap(({ input, attempt: retry, duration }) =>
            Effect.logInfo("Could not record that the instance answers; trying again", {
              instanceDirectory: directory,
              path: input.path,
              reason: input.reason,
              retry,
              retries: RECORD_RETRIES,
              delayMs: Duration.toMillis(duration),
            }),
          ),
        ),
      ),
      Effect.tapError(({ path, reason }) =>
        Effect.logWarning("Could not record that the instance answers; not trying again", {
          instanceDirectory: directory,
          path,
          reason,
        }),
      ),
    );
    yield* Ref.set(answering, true);
  });
  return { markAnswering };
});
