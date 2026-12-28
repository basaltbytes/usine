import { DatabaseSync } from "node:sqlite";
import { type Brand, Effect, Schema } from "effect";

/** Another holder, in this process or another one, has the lock. */
class FileLockedError extends Schema.TaggedError<
  FileLockedError,
  Brand.Brand<"@usine/server/file-lock/FileLockedError">
>("@usine/server/FileLockedError")("FileLockedError", { file: Schema.String }) {}

/** The lock could not be created or acquired for a reason other than another holder. */
class FileLockError extends Schema.TaggedError<
  FileLockError,
  Brand.Brand<"@usine/server/file-lock/FileLockError">
>("@usine/server/FileLockError")("FileLockError", {
  file: Schema.String,
  message: Schema.String,
}) {}

/** Whether a node:sqlite error says that another connection has the lock (`SQLITE_BUSY`). */
export const isSqliteBusy = Schema.is(Schema.Struct({ errcode: Schema.Literal(5) }));

const takeLock = (file: string) => {
  const database = new DatabaseSync(file, { timeout: 0 });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (cause) {
    database.close();
    throw cause;
  }
  return database;
};

/**
 * Holds the lock on `file` for the scope, and creates the file if needed. The lock is an exclusive
 * SQLite transaction, which the OS releases when the process ends. Never waits for another holder.
 */
export const holdFileLock = Effect.fn("FileLock.hold")(function* (file: string) {
  yield* Effect.annotateCurrentSpan({ file });
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => takeLock(file),
      catch: (cause) =>
        isSqliteBusy(cause)
          ? FileLockedError.make({ file })
          : FileLockError.make({
              file,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
    }),
    (database) => Effect.sync(() => database.close()),
  );
});
