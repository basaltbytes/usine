import type { InstanceDirectory } from "@usine/core/instance";
import { backup, pendingMigrations } from "@usine/engine/local-sqlite";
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
import { backedUp, storeBackupName } from "../backup.ts";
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

/** The version in a backup's name when the store doesn't say which version wrote it. */
const UNKNOWN_WRITER = "unknown";
const COMPARED_BYTES = 1024 * 1024;

/** A backup that `backupBeforeMigration` wrote. */
const MigrationBackup = Schema.Struct({
  name: Schema.NonEmptyString,
  /** The version that last opened the copied store. */
  writer: Schema.NonEmptyString,
  /** The `fileIdentity` of the backup, which a file that replaces it doesn't have. */
  identity: Schema.NonEmptyString,
});
type MigrationBackup = typeof MigrationBackup.Type;
/** The content of `.usine/migration-backups.json`, oldest backup first. */
const MigrationBackups = MigrationBackup.pipe(Schema.Array, Schema.fromJsonString);

/** Succeeds with `missing` if a file or folder doesn't exist, and logs every other failure. */
const readable =
  <A>(path: string, missing: A) =>
  <R>(effect: Effect.Effect<A, PlatformError.PlatformError | Schema.SchemaError, R>) =>
    effect.pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(missing)),
      Effect.catch((error) =>
        Effect.logWarning("Could not read a file of the earlier backups", {
          path,
          reason: error.message,
        }).pipe(Effect.as(missing)),
      ),
    );

/** Returns whether the regular files `left` and `right` have the same bytes. */
const sameContent = Effect.fn("MigrationBackup.sameContent")(function* (
  left: string,
  right: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const [a, b] = [yield* fileSystem.stat(left), yield* fileSystem.stat(right)];
  // Opening a pipe would wait for its writer.
  if (a.type !== "File" || b.type !== "File" || a.size !== b.size) return false;
  const [first, second] = [yield* fileSystem.open(left), yield* fileSystem.open(right)];
  while (true) {
    const x = yield* first.readAlloc(COMPARED_BYTES);
    const y = yield* second.readAlloc(COMPARED_BYTES);
    if (Option.isNone(x) || Option.isNone(y)) return Option.isNone(x) && Option.isNone(y);
    if (Buffer.compare(x.value, y.value) !== 0) return false;
  }
}, Effect.scoped);

/** Returns the paths where `usine upgrade`, an earlier start, and the upgrade helper write backups. */
const backupPaths = Effect.fn("MigrationBackup.backupPaths")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const namesIn = (folder: string) =>
    fileSystem.readDirectory(folder).pipe(readable<ReadonlyArray<string>>(folder, []));
  const planPath = path.join(files.upgrade, "restore-plan");
  // Names the helper's backup, also when USINE_UPGRADE_BACKUP_DIR puts it in another folder.
  const plan = yield* fileSystem.readFileString(planPath).pipe(
    Effect.map((text) => [text.trim()]),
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

/** Returns another backup with the content of `written`, which is a copy of the current store. */
const identicalBackup = Effect.fn("MigrationBackup.identicalBackup")(function* (
  files: InstanceFiles,
  written: string,
) {
  for (const candidate of yield* backupPaths(files)) {
    if (candidate === written) continue;
    const same = yield* sameContent(written, candidate).pipe(readable(candidate, false));
    if (same) return Option.some(candidate);
  }
  return Option.none<string>();
});

/** Returns a path in `.usine/backups/` that no file has. */
const freePath = Effect.fn("MigrationBackup.freePath")(function* (
  files: InstanceFiles,
  writer: string,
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
  name: string,
  writer: string,
  version: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fileSystem
    .readFileString(files.migrationBackups)
    .pipe(
      Effect.flatMap(Schema.decodeEffect(MigrationBackups)),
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
 * Writes a backup of the runtime store to `.usine/backups/` if `version` is about to migrate it,
 * unless another backup has the same content. Keeps two of the backups that it wrote. Call it with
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
  const store = yield* pendingMigrations(directory, version, storeLedgers);
  if (Option.isNone(store))
    return yield* Effect.logInfo("No backup: the runtime store is new", { directory });
  const { pending } = store.value;
  if (pending.length === 0)
    return yield* Effect.logInfo("No backup: the runtime store has no pending migration", {
      directory,
    });
  const writer = Option.getOrElse(store.value.writer, () => UNKNOWN_WRITER);
  const failed = (destination: string) => (error: { readonly message: string }) =>
    MigrationBackupError.make({ path: destination, reason: error.message });
  yield* fileSystem
    .makeDirectory(files.backups, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(failed(files.backups)));
  const destination = yield* freePath(files, writer).pipe(Effect.mapError(failed(files.backups)));
  yield* Effect.logInfo("Backing up the runtime store before its migration", {
    directory,
    destination,
    migrations: pending,
  });
  yield* backup(directory, destination).pipe(
    Effect.mapError(({ reason }) => MigrationBackupError.make({ path: destination, reason })),
  );
  const existing = yield* identicalBackup(files, destination);
  if (Option.isSome(existing)) {
    yield* Effect.logInfo("No second backup: one has the same content", {
      directory,
      backup: existing.value,
    });
    return yield* fileSystem.remove(destination).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the second backup", {
          path: destination,
          reason: error.message,
        }),
      ),
    );
  }
  yield* Console.log(backedUp(destination));
  yield* keepNewest(files, path.basename(destination), writer, version).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not record the migration backup, so the older ones stay", {
        directory,
        reason: error.message,
      }),
    ),
  );
});
