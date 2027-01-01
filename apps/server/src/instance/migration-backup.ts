import type { InstanceDirectory } from "@usine/core/instance";
import { pendingMigrations } from "@usine/engine/local-sqlite";
import {
  type Brand,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  PlatformError,
  Schema,
} from "effect";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's FileSystem has no change time.
import { stat } from "node:fs/promises";
import { backup, backupStamp } from "../backup.ts";
import { type InstanceFiles, instanceFiles } from "./record.ts";

/** The runtime store couldn't be backed up before its migration, which didn't run. */
export class MigrationBackupError extends Schema.TaggedError<
  MigrationBackupError,
  Brand.Brand<"@usine/server/instance/migration-backup/MigrationBackupError">
>("@usine/server/MigrationBackupError")("MigrationBackupError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/** How many backups of `backupBeforeMigration` stay. */
const KEPT_BACKUPS = 2;

/** The backups in `.usine/backups/` of `usine upgrade` and of `backupBeforeMigration`. */
const BACKUP = /^runtime-\d{8}T\d{6}Z-.+\.sqlite$/u;
/**
 * The backups of `backupBeforeMigration` alone. `usine upgrade` has the version that wrote the store
 * in this place. A start doesn't know that version, so the name has the one that migrates.
 */
const MIGRATION_BACKUP = /^runtime-\d{8}T\d{6}Z-before-.+\.sqlite$/u;

/** Returns the size and times of `path`, or `None` if it can't be read. */
const fileTimes = (path: string) =>
  Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) =>
      PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "stat",
        pathOrDescriptor: path,
        cause,
      }),
  }).pipe(
    Effect.tapError(({ message }) =>
      Effect.logDebug("Could not read the times of a file", { path, reason: message }),
    ),
    Effect.option,
  );

/**
 * Returns when the store last changed, in milliseconds since the epoch. The change time also covers
 * a store that was put back with its old modification time. SQLite creates an empty `-wal` file when
 * it only reads, so that one doesn't count.
 */
const lastWrite = Effect.fn("MigrationBackup.lastWrite")(function* (store: string) {
  const database = yield* fileTimes(store);
  const wal = (yield* fileTimes(`${store}-wal`)).pipe(Option.filter(({ size }) => size > 0));
  // Without the times of the store, no backup counts as newer.
  if (Option.isNone(database)) return Number.POSITIVE_INFINITY;
  const files = [database.value, ...Option.toArray(wal)];
  return Math.max(...files.flatMap(({ mtimeMs, ctimeMs }) => [mtimeMs, ctimeMs]));
});

/** Returns the names in `folder`, or none if it can't be read. */
const namesIn = Effect.fn("MigrationBackup.namesIn")(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem
    .readDirectory(folder)
    .pipe(
      Effect.catch((error) =>
        Effect.logDebug("Could not list a backup folder", { folder, reason: error.message }).pipe(
          Effect.as<ReadonlyArray<string>>([]),
        ),
      ),
    );
});

/** Returns the paths where `usine upgrade`, an earlier start, and the upgrade helper write backups. */
const backupPaths = Effect.fn("MigrationBackup.backupPaths")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backups = (yield* namesIn(files.backups)).filter((name) => BACKUP.test(name));
  const helper = (yield* namesIn(files.upgrade)).filter((name) => name.startsWith("backup."));
  // The helper's backup, also when USINE_UPGRADE_BACKUP_DIR puts it in another folder.
  const plan = yield* fileSystem.readFileString(path.join(files.upgrade, "restore-plan")).pipe(
    Effect.map((text) => text.trim()),
    Effect.option,
    Effect.map(Option.filter((folder) => path.isAbsolute(folder))),
  );
  return [
    ...backups.map((name) => path.join(files.backups, name)),
    ...[...helper.map((name) => path.join(files.upgrade, name)), ...Option.toArray(plan)].map(
      (folder) => path.join(folder, "runtime.sqlite"),
    ),
  ];
});

/** Returns a backup that was finished after the last write to `store`. */
const currentBackup = Effect.fn("MigrationBackup.currentBackup")(function* (
  files: InstanceFiles,
  store: string,
) {
  const written = yield* lastWrite(store);
  for (const candidate of yield* backupPaths(files)) {
    const times = yield* fileTimes(candidate);
    if (Option.exists(times, ({ mtimeMs }) => mtimeMs > written)) return Option.some(candidate);
  }
  return Option.none<string>();
});

/** Removes the older backups of `backupBeforeMigration`. A failure leaves them for the next one. */
const removeOlderBackups = Effect.fn("MigrationBackup.removeOlder")(function* (
  files: InstanceFiles,
  written: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The one just written stays, also after the clock went back.
  const others = (yield* namesIn(files.backups))
    .filter((name) => MIGRATION_BACKUP.test(name) && name !== written)
    .sort()
    .reverse();
  for (const name of others.slice(KEPT_BACKUPS - 1)) {
    const older = path.join(files.backups, name);
    yield* fileSystem.remove(older, { force: true }).pipe(
      Effect.andThen(Effect.logInfo("Removed an older migration backup", { path: older })),
      Effect.catch((error) =>
        Effect.logWarning("Could not remove an older migration backup", {
          path: older,
          reason: error.message,
        }),
      ),
    );
  }
});

/**
 * Writes a backup of the runtime store to `.usine/backups/` if `version` is about to migrate it and
 * no backup is newer than its last write. Keeps the two newest backups that it wrote. Call it with
 * the instance lock, before the store opens. Fails before the migration if it can't write the
 * backup.
 */
export const backupBeforeMigration = Effect.fn("Server.backupBeforeMigration")(function* (
  directory: InstanceDirectory,
  version: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = instanceFiles(directory);
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, version });
  const pending = yield* pendingMigrations(directory);
  if (pending.length === 0) {
    yield* Effect.logDebug("No backup: the runtime store has no pending migration", { directory });
    return;
  }
  const current = yield* currentBackup(files, path.join(files.folder, "runtime.sqlite"));
  if (Option.isSome(current)) {
    yield* Effect.logInfo("No backup: one is newer than the runtime store", {
      directory,
      backup: current.value,
      migrations: pending.length,
    });
    return;
  }
  const now = yield* DateTime.now;
  const name = `runtime-${backupStamp(now)}-before-${version}.sqlite`;
  const destination = path.join(files.backups, name);
  const failed = (reason: string) => MigrationBackupError.make({ path: destination, reason });
  yield* Effect.logInfo("Backing up the runtime store before its migration", {
    directory,
    destination,
    migrations: pending.length,
  });
  yield* fileSystem
    .makeDirectory(files.backups, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(({ message }) => failed(message)));
  yield* backup(directory, destination).pipe(Effect.mapError(({ reason }) => failed(reason)));
  yield* removeOlderBackups(files, name);
});
