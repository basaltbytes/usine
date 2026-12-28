import { DatabaseSync } from "node:sqlite";
import type { InstanceDirectory } from "@usine/core/instance";
import { type Brand, Effect, FileSystem, Option, Schema } from "effect";
import { holdFileLock, isSqliteBusy } from "../file-lock.ts";
import {
  type InstanceFiles,
  type InstanceRecord,
  ProcessId,
  instanceFiles,
  markStoppingSync,
  readPid,
  writeRecord,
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

const removeFile = (fileSystem: FileSystem.FileSystem, path: string) =>
  fileSystem.remove(path, { force: true }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not remove an instance file on exit", {
        path,
        message: error.message,
      }),
    ),
    Effect.ignore,
  );

/**
 * Records the `stoppingSince` of the process on its first `SIGINT` or `SIGTERM`, so that `usine stop`
 * doesn't send a second signal that would skip the handover.
 */
const markStoppingOnSignal = (files: InstanceFiles, record: InstanceRecord) =>
  Effect.gen(function* () {
    const context = yield* Effect.context();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let marked = false;
        const onSignal = () => {
          if (marked) return;
          marked = true;
          try {
            markStoppingSync(files, record);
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
 * exclusive SQLite transaction on `.usine/instance.lock`, released by the OS on exit. Writes
 * `.usine/instance.pid` and `.usine/instance.json`, and removes both when the scope closes.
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
  yield* holdFileLock(files.lock).pipe(
    Effect.catchTags({
      FileLockedError: refuse,
      FileLockError: ({ message }) =>
        Effect.fail(InstanceLockError.make({ directory, reason: message })),
    }),
  );
  yield* Effect.acquireRelease(
    Effect.all([
      fileSystem.writeFileString(files.pid, `${record.pid}\n`),
      writeRecord(files, record),
    ]).pipe(Effect.mapError(lockError)),
    () =>
      Effect.all([removeFile(fileSystem, files.record), removeFile(fileSystem, files.pid)], {
        discard: true,
      }),
  );
  yield* markStoppingOnSignal(files, record);
  yield* Effect.logInfo("Holding the instance folder", {
    instanceDirectory: directory,
    pid: record.pid,
    version: record.version,
  });
});
