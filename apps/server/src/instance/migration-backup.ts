import type { InstanceDirectory } from "@usine/core/instance";
import type { EnginePersistenceError } from "@usine/engine/engine";
import {
  backup,
  isCurrentBackup,
  pendingMigrations,
  recordStoreVersion,
  type StoreMigrations,
} from "@usine/engine/local-sqlite";
import {
  type Brand,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Option,
  Path,
  type PlatformError,
  Schema,
} from "effect";
import { alreadyBackedUp, backedUp, storeBackupName } from "../backup.ts";
import { type InstanceFiles, instanceFiles } from "./record.ts";
import { storeLedgers } from "./store-ledgers.ts";

/** The runtime store couldn't be backed up before its migration, which didn't run. */
export class MigrationBackupError extends Schema.TaggedError<
  MigrationBackupError,
  Brand.Brand<"@usine/server/instance/migration-backup/MigrationBackupError">
>("@usine/server/MigrationBackupError")("MigrationBackupError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/** The recorded writer of a backup when the store doesn't say which version wrote it. */
const UNKNOWN_WRITER = "unknown";

/** The name of a file directly in `.usine/backups/`. */
const BackupFileName = Schema.NonEmptyString.pipe(
  Schema.check(
    Schema.makeFilter((name) => !/[/\\]/u.test(name) && name !== "." && name !== "..", {
      expected: "a file name without a folder",
    }),
  ),
  Schema.brand("BackupFileName"),
);
type BackupFileName = typeof BackupFileName.Type;

/** A backup that a start wrote. */
const MigrationBackup = Schema.Struct({
  name: BackupFileName,
  /** The version that last migrated the copied store. */
  writer: Schema.NonEmptyString,
  /** The `fileIdentity` of the backup, which a file that replaces it doesn't have. */
  identity: Schema.NonEmptyString,
});
type MigrationBackup = typeof MigrationBackup.Type;
/** The content of `.usine/migration-backups.json`, oldest backup first. */
const MigrationBackups = MigrationBackup.pipe(Schema.Array, Schema.fromJsonString);

/**
 * The content of `.usine/upgrade/restore-plan`: the absolute path of a `backup.*` folder and a line
 * break, as the upgrade helper writes it.
 */
const RestorePlan = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((text) => /^\/(?:.*\/)?backup\.[^/\n]+\n$/u.test(text), {
      expected: "the absolute path of a backup folder on one line",
    }),
  ),
);

/** Succeeds with `missing` if a file or folder doesn't exist, and logs every other failure. */
const readable =
  <A>(path: string, missing: A) =>
  <R>(
    effect: Effect.Effect<
      A,
      PlatformError.PlatformError | Schema.SchemaError | EnginePersistenceError,
      R
    >,
  ) =>
    effect.pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(missing)),
      Effect.catch((error) =>
        Effect.logWarning("Could not read a file of the earlier backups", {
          path,
          reason:
            error._tag === "EnginePersistenceError"
              ? `${error.operation}: ${String(error.cause)}`
              : error.message,
        }).pipe(Effect.as(missing)),
      ),
    );

/** Returns the paths where `usine upgrade`, an earlier start, and the upgrade helper write backups. */
const backupPaths = Effect.fn("MigrationBackup.backupPaths")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(readable<ReadonlyArray<string>>(folder, []));
  const planPath = path.join(files.upgrade, "restore-plan");
  // Names the helper's backup, also when USINE_UPGRADE_BACKUP_DIR puts it in another folder.
  const plan = yield* fileSystem.readFileString(planPath).pipe(
    Effect.flatMap(Schema.decodeEffect(RestorePlan)),
    Effect.map((text) => [text.slice(0, -1)]),
    readable<ReadonlyArray<string>>(planPath, []),
  );
  const helper = (yield* namesIn(files.upgrade)).filter((name) => name.startsWith("backup."));
  return [
    ...(yield* namesIn(files.backups)).map((name) => path.join(files.backups, name)),
    ...[...helper.map((name) => path.join(files.upgrade, name)), ...plan].map((folder) =>
      path.join(folder, "runtime.sqlite"),
    ),
  ];
});

/** Returns a backup that is a copy of the store as it is now. */
const currentBackup = Effect.fn("MigrationBackup.currentBackup")(function* (
  directory: InstanceDirectory,
  files: InstanceFiles,
) {
  for (const candidate of yield* backupPaths(files))
    if (yield* isCurrentBackup(directory, candidate).pipe(readable(candidate, false)))
      return Option.some(candidate);
  return Option.none<string>();
});

/** Returns a path in `.usine/backups/` that no file has. */
const freePath = Effect.fn("MigrationBackup.freePath")(function* (
  files: InstanceFiles,
  writer: Option.Option<string>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pathAt = (time: DateTime.Utc) => path.join(files.backups, storeBackupName(time, writer));
  let time = yield* DateTime.now;
  // `usine upgrade` or an earlier start can have written a backup in the same second.
  while (yield* fileSystem.exists(pathAt(time))) time = DateTime.add(time, { seconds: 1 });
  return pathAt(time);
});

/** Returns what distinguishes the file at `path` from one that replaces it, or `None` without one. */
const fileIdentity = Effect.fn("MigrationBackup.fileIdentity")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(path).pipe(
    Effect.map(({ ino, mtime, size }) =>
      Option.all([ino, mtime]).pipe(
        Option.map(([inode, modified]) => `${inode}-${size}-${modified.getTime()}`),
      ),
    ),
    readable(path, Option.none<string>()),
  );
});

/**
 * Records the backup `name` and removes the older recorded ones but one. Never removes a file that
 * isn't recorded or that replaced a recorded one. A failure leaves the older backups.
 */
const keepNewest = Effect.fn("MigrationBackup.keepNewest")(function* (
  files: InstanceFiles,
  name: BackupFileName,
  writer: string,
  version: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fileSystem
    .readFileString(files.migrationBackups)
    .pipe(
      Effect.flatMap(Schema.decodeEffect(MigrationBackups, { onExcessProperty: "error" })),
      readable<ReadonlyArray<MigrationBackup>>(files.migrationBackups, []),
    );
  const present: Array<MigrationBackup> = [];
  for (const entry of recorded) {
    const current = yield* fileIdentity(path.join(files.backups, entry.name));
    if (Option.contains(current, entry.identity)) present.push(entry);
    else
      yield* Effect.logInfo("A migration backup was removed or replaced", { backup: entry.name });
  }
  const identity = yield* fileIdentity(path.join(files.backups, name));
  if (Option.isNone(identity))
    return yield* Effect.logWarning("Could not identify the new migration backup", { name });

  const entries = [...present, { name, writer, identity: identity.value }];
  const staging = `${files.migrationBackups}.tmp`;
  const encoded = yield* Schema.encodeEffect(MigrationBackups)(entries);
  yield* fileSystem.writeFileString(staging, encoded, { mode: 0o600 });
  yield* fileSystem.rename(staging, files.migrationBackups);

  const older = present.reverse();
  // This version already opened the store, so an earlier migration of it failed. Each retry can
  // write a backup, and those must not replace the one of the version before.
  const previous = writer === version ? older.find((entry) => entry.writer !== version) : undefined;
  const kept = previous ?? older[0];
  if (kept !== undefined)
    yield* Effect.logInfo("Kept an older migration backup", {
      path: path.join(files.backups, kept.name),
      writer: kept.writer,
      version,
      reason:
        previous === undefined
          ? "it is the newest one"
          : "a version before this one wrote the store in it",
    });
  for (const entry of older) {
    if (entry === kept) continue;
    const backup = path.join(files.backups, entry.name);
    yield* fileSystem.remove(backup, { force: true }).pipe(
      Effect.andThen(Effect.logInfo("Removed an older migration backup", { path: backup })),
      Effect.catch((error) =>
        Effect.logWarning("Could not remove an older migration backup", {
          path: backup,
          reason: error.message,
        }),
      ),
    );
  }
});

/**
 * Writes a backup of the runtime store to `.usine/backups/`, unless another one is a copy of the
 * store as it is now. Keeps two of the backups that it wrote.
 */
const backUp = Effect.fn("MigrationBackup.backUp")(function* (
  directory: InstanceDirectory,
  version: string,
  store: StoreMigrations,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = instanceFiles(directory);
  const existing = yield* currentBackup(directory, files);
  if (Option.isSome(existing)) {
    yield* Effect.logInfo("No second backup: one is a copy of the current runtime store", {
      directory,
      backup: existing.value,
    });
    return yield* Console.log(alreadyBackedUp(existing.value));
  }
  const writer = Option.getOrElse(store.writer, () => UNKNOWN_WRITER);
  const failed = (destination: string) => (error: { readonly message: string }) =>
    MigrationBackupError.make({ path: destination, reason: error.message });
  yield* fileSystem
    .makeDirectory(files.backups, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(failed(files.backups)));
  const destination = yield* freePath(files, store.writer).pipe(
    Effect.mapError(failed(files.backups)),
  );
  yield* Effect.logInfo("Backing up the runtime store before its migration", {
    directory,
    destination,
    migrations: store.pending,
    unopened: store.unopened,
  });
  yield* backup(directory, destination).pipe(
    Effect.mapError(({ reason }) => MigrationBackupError.make({ path: destination, reason })),
  );
  yield* Console.log(backedUp(destination));
  yield* keepNewest(files, BackupFileName.make(path.basename(destination)), writer, version).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not record the migration backup, so the older ones stay", {
        directory,
        reason: error.message,
      }),
    ),
  );
});

/**
 * Backs up the runtime store if `version` is about to migrate it. Call it with the instance lock,
 * before the store opens. Fails before the migration if it can't write the backup.
 *
 * Returns whether `version` can be recorded in the store. It can't while the store is the one of
 * another version in setup mode: `backupBeforeRuntime` then needs the record of that version.
 */
export const backupBeforeMigration = Effect.fn("Server.backupBeforeMigration")(function* (
  directory: InstanceDirectory,
  version: string,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, version });
  const found = yield* pendingMigrations(directory, version, storeLedgers);
  if (Option.isNone(found)) {
    yield* Effect.logInfo("No backup: the runtime store is new", { directory });
    return true;
  }
  const store = found.value;
  if (store.unopened.length > 0)
    yield* Effect.logInfo("Some stores never opened, so their migrations need no backup yet", {
      directory,
      ledgers: store.unopened,
      writer: Option.getOrElse(store.writer, () => UNKNOWN_WRITER),
      version,
    });
  if (store.pending.length > 0) {
    yield* backUp(directory, version, store);
    return true;
  }
  yield* Effect.logInfo("No backup: the runtime store has no pending migration", { directory });
  return store.unopened.length === 0 || Option.contains(store.writer, version);
});

/**
 * Backs up a runtime store that another version left in setup mode, and records `version` in it.
 * Call it before the runtime opens its stores for the first time, which migrates them. Fails
 * before that if it can't write the backup.
 */
export const backupBeforeRuntime = Effect.fn("Server.backupBeforeRuntime")(function* (
  directory: InstanceDirectory,
  version: string,
) {
  yield* Effect.annotateCurrentSpan({ instanceDirectory: directory, version });
  const store = yield* pendingMigrations(directory, version, storeLedgers);
  if (Option.isNone(store) || Option.contains(store.value.writer, version))
    return yield* Effect.logDebug("No backup: this version already recorded the runtime store", {
      directory,
      version,
    });
  yield* backUp(directory, version, store.value);
  yield* recordStoreVersion(version);
});
