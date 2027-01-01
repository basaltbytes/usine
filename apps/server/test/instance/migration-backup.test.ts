import { DatabaseSync } from "node:sqlite";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { backup } from "../../src/backup.ts";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { backupBeforeMigration } from "../../src/instance/migration-backup.ts";
import {
  backupsFolder,
  backupsOf,
  storePath,
  storeVersion,
  writeOldStore,
} from "../support/old-store.ts";

const instanceFolder = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-migration-backup-",
  });
  return InstanceDirectory.make(folder);
});

/** Opens the runtime store the way `usine up` does. */
const startStore = (directory: InstanceDirectory) =>
  backupBeforeMigration(directory, "2.0.0").pipe(
    Effect.andThen(localSqliteLayer(directory).pipe(Layer.build, Effect.scoped)),
  );

describe("backupBeforeMigration", () => {
  // Catches a backup at every start, which fills the disk, and one of an empty new store.
  it.effect("writes no backup for a new instance or without a pending migration", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* startStore(directory);
      const version = yield* storeVersion(storePath(directory));
      assert.strictEqual(version, "current");
      yield* startStore(directory);
      const backups = yield* backupsOf(directory);
      assert.deepStrictEqual(backups, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a store from a version with the earlier migration table, which would get no backup.
  it.effect("backs up a store whose migration table has no names", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* writeOldStore(directory);
      const database = new DatabaseSync(storePath(directory));
      database.exec("ALTER TABLE usine_migrations DROP COLUMN name");
      database.close();
      yield* backupBeforeMigration(directory, "2.0.0");
      const backups = yield* backupsOf(directory);
      assert.lengthOf(backups, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a second copy of a large store right after the upgrade helper wrote one.
  it.effect.each([{ place: "its own folder" }, { place: "USINE_UPGRADE_BACKUP_DIR" }])(
    "uses the backup that the upgrade helper just wrote in $place",
    ({ place }) =>
      Effect.gen(function* () {
        const directory = yield* instanceFolder;
        yield* writeOldStore(directory);
        const fileSystem = yield* FileSystem.FileSystem;
        const helper = `${directory}/.usine/upgrade`;
        const own = place === "its own folder";
        const snapshot = `${own ? helper : `${directory}/archive`}/backup.a1B2c3D4`;
        yield* fileSystem.makeDirectory(helper);
        yield* fileSystem.makeDirectory(snapshot, { recursive: true });
        yield* backup(directory, `${snapshot}/runtime.sqlite`);
        if (!own) yield* fileSystem.writeFileString(`${helper}/restore-plan`, `${snapshot}\n`);

        yield* startStore(directory);

        const version = yield* storeVersion(storePath(directory));
        assert.strictEqual(version, "current");
        const backups = yield* backupsOf(directory);
        assert.deepStrictEqual(backups, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a store that has no backup because an earlier one, of other data, looks newer.
  it.effect("backs up a store that an older file replaced with its old modification time", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* writeOldStore(directory);
      yield* startStore(directory);
      const first = yield* backupsOf(directory);
      assert.lengthOf(first, 1);
      yield* TestClock.adjust("1 hour");

      yield* writeOldStore(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      // Before every backup, as `cp -p` leaves it.
      yield* fileSystem.utimes(storePath(directory), 0, 0);
      yield* startStore(directory);

      const backups = yield* backupsOf(directory);
      assert.lengthOf(backups, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches backups that pile up, and the removal of a backup that the operator or an upgrade wrote.
  it.effect("keeps its two newest backups and every backup of another command", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* writeOldStore(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(backupsFolder(directory));
      const others = ["before-upgrade.sqlite", "runtime-19690101T000000Z-1.0.0.sqlite"];
      for (const name of others) yield* backup(directory, `${backupsFolder(directory)}/${name}`);

      for (let start = 0; start < 5; start++) {
        yield* writeOldStore(directory);
        yield* startStore(directory);
        yield* TestClock.adjust("1 hour");
      }

      const backups = yield* backupsOf(directory);
      assert.deepStrictEqual(
        backups,
        [
          ...others,
          "runtime-19700101T030000Z-before-2.0.0.sqlite",
          "runtime-19700101T040000Z-before-2.0.0.sqlite",
        ].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("usine config", () => {
  // Catches a migration without a backup between the install of a release and its first start.
  it.effect("stops before it migrates a store of an older version", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* writeOldStore(directory);
      const command = yield* parseConfigCommand(["export", `${directory}/exported`]);

      const error = yield* configCommand(directory, command).pipe(Effect.flip);

      assert.strictEqual(
        error.message,
        "Nothing changed: the runtime store is from an older version. Run usine up first.",
      );
      const version = yield* storeVersion(storePath(directory));
      assert.strictEqual(version, "old");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
