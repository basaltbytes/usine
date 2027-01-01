// @module-tag timing
import { DatabaseSync } from "node:sqlite";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import type { InstanceDirectory } from "@usine/core/instance";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { stepOutputLedger } from "@usine/engine/step-outputs/sqlite";
import { Effect, FileSystem, Layer, Schedule } from "effect";
import { backup } from "../../src/backup.ts";
import { packageVersion } from "../../src/cli.ts";
import { configCommand } from "../../src/configuration/cli.ts";
import { parseConfigCommand } from "../../src/configuration/command.ts";
import { instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { storeLedgers } from "../../src/instance/store-ledgers.ts";
import {
  backupsFolder,
  backupsOf,
  lastStepOutputMigration,
  ledgersIn,
  notesIn,
  storePath,
  storeVersion,
  undoStepOutputMigration,
  writeOldStore,
} from "../support/old-store.ts";
import { freePort } from "../support/port.ts";
import {
  appEnvironment,
  instanceFolder,
  pids,
  registerLifecycleCleanup,
  run,
  runCli,
  SCENARIO_TIMEOUT_MS,
} from "./support.ts";

registerLifecycleCleanup();

const start = Effect.fn("test.start")(function* (directory: InstanceDirectory) {
  const port = yield* freePort;
  yield* runCli(
    directory,
    ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
    appEnvironment(),
  );
  const state = yield* run(probeInstance(directory));
  assert(state._tag === "Running");
  pids.add(state.record.pid);
});

const startAndStop = Effect.fn("test.startAndStop")(function* (directory: InstanceDirectory) {
  yield* start(directory);
  yield* runCli(directory, ["stop"]);
  const version = yield* run(storeVersion(storePath(directory)));
  assert.strictEqual(version, "current");
});

/** Overwrites the last page of the store, which no read of a migration ledger needs. */
const damageStore = Effect.fn("test.damageStore")(function* (directory: InstanceDirectory) {
  const fileSystem = yield* FileSystem.FileSystem;
  const content = yield* fileSystem.readFile(storePath(directory));
  yield* fileSystem.writeFile(storePath(directory), content.fill(0xff, content.length - 4096));
});

describe("usine up on a store of an older version", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  // Catches a backup after the store has the new format, one at every start, and a ledger that a
  // package adds without the check of pending migrations.
  it.live("backs up the store before the first migration, and not at the next start", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      yield* start(directory);

      const backups = yield* run(backupsOf(directory));
      assert.lengthOf(backups, 1);
      assert.match(backups[0] ?? "", /^runtime-\d{8}T\d{6}Z-unknown\.sqlite$/u);
      const path = `${backupsFolder(directory)}/${backups[0] ?? ""}`;
      const copied = yield* run(storeVersion(path));
      assert.strictEqual(copied, "old");
      const fileSystem = yield* FileSystem.FileSystem;
      const log = yield* fileSystem.readFileString(instanceFiles(directory).log);
      const printed = yield* fileSystem.realPath(path);
      assert.include(log, `Backed up the runtime store to ${printed}\n`);

      // The last stores open after the instance answers.
      const known = [stepOutputLedger, ...storeLedgers].map(({ table }) => table).sort();
      const ledgers = yield* Effect.sync(() => ledgersIn(storePath(directory))).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "30 seconds" })),
          until: (tables) => tables.length >= known.length,
        }),
      );
      assert.deepStrictEqual(ledgers, known);

      yield* runCli(directory, ["stop"]);
      yield* startAndStop(directory);
      const later = yield* run(backupsOf(directory));
      assert.deepStrictEqual(later, backups);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a migration outside the Drizzle ledger that runs without a backup, and retries of a
  // failed migration that remove the only backup of the version before.
  it.live("backs up before a migration of another ledger, and keeps the older version's", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      yield* startAndStop(directory);
      const [first] = yield* run(backupsOf(directory));

      for (let retry = 0; retry < 2; retry++) {
        undoStepOutputMigration(directory);
        const database = new DatabaseSync(storePath(directory));
        database.prepare("INSERT INTO test_notes VALUES (?)").run(`retry ${retry}`);
        database.close();
        yield* startAndStop(directory);
      }

      const backups = yield* run(backupsOf(directory));
      assert.lengthOf(backups, 2);
      assert.include(backups, first);
      const last = backups.find((name) => name !== first) ?? "";
      const version = yield* run(packageVersion());
      assert.isTrue(last.endsWith(`Z-${version}.sqlite`), last);
      const path = `${backupsFolder(directory)}/${last}`;
      assert.strictEqual(lastStepOutputMigration(path), 2);
      assert.deepStrictEqual(notesIn(path), ["", "retry 0", "retry 1"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a start that migrates the store although nothing can bring the older version back.
  it.live.each([
    {
      failure: "the folder can't be created",
      // A file in its place also stops a test run as root, which ignores permissions.
      prepare: (directory: InstanceDirectory) =>
        Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
          fileSystem.writeFileString(backupsFolder(directory), ""),
        ),
      reason: /\/\.usine\/backups \(AlreadyExists: [^)]+\)+\. Check/u,
    },
    {
      failure: "the copy fails",
      prepare: damageStore,
      reason: /\/runtime-[^/]+-unknown\.sqlite \(database disk image is malformed\)\. Check/u,
    },
  ])("stops before the migration when $failure", ({ prepare, reason }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      yield* prepare(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      const before = yield* fileSystem.readFile(storePath(directory));
      const port = yield* freePort;

      const failed = yield* runCli(
        directory,
        ["up", "--port", String(port), "--allow-volatile-instance"],
        appEnvironment(),
      ).pipe(Effect.flip);

      const folder = yield* fileSystem.realPath(directory);
      assert.include(
        failed.message,
        `usine up did not start: could not back up the runtime store to ${folder}`,
      );
      assert.match(failed.message, reason);
      const after = yield* fileSystem.readFile(storePath(directory));
      assert.deepStrictEqual(after, before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a start that takes another file for a backup of the last write, which is then lost.
  it.live("backs up the last write beside newer files that don't have it", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory, "first"));
      const folder = backupsFolder(directory);
      const fileSystem = yield* FileSystem.FileSystem;
      const named = (name: string) => `${folder}/runtime-20261231T000000Z-${name}.sqlite`;
      yield* fileSystem.makeDirectory(named("folder"), { recursive: true });
      yield* fileSystem.writeFileString(named("empty"), "");
      const earlier = named("1.0.0");
      yield* run(backup(directory, earlier));
      const others = yield* run(backupsOf(directory));
      // Open during the start, so that the last write is only in the WAL file.
      const database = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(storePath(directory))),
        (open) => Effect.sync(() => open.close()),
      );
      database.prepare("INSERT INTO test_notes VALUES (?)").run("second");
      const later = 4_102_444_800; // The year 2100, in seconds.
      for (const name of others) yield* fileSystem.utimes(`${folder}/${name}`, later, later);

      yield* start(directory);

      const written = (yield* run(backupsOf(directory))).filter((name) => !others.includes(name));
      assert.lengthOf(written, 1);
      assert.deepStrictEqual(notesIn(`${folder}/${written[0] ?? ""}`), ["first", "second"]);
      yield* runCli(directory, ["stop"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a second copy of a large store right after an upgrade wrote one.
  it.live.each([
    { place: "the upgrade helper's folder", folder: ".usine/upgrade/backup.a1B2c3D4" },
    { place: "USINE_UPGRADE_BACKUP_DIR", folder: "archive/backup.a1B2c3D4" },
  ])("writes no second backup beside the one in $place", ({ folder }) =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      const fileSystem = yield* FileSystem.FileSystem;
      const snapshot = `${directory}/${folder}`;
      yield* fileSystem.makeDirectory(snapshot, { recursive: true });
      yield* run(backup(directory, `${snapshot}/runtime.sqlite`));
      if (folder.startsWith("archive")) {
        yield* fileSystem.makeDirectory(`${directory}/.usine/upgrade`);
        const plan = `${directory}/.usine/upgrade/restore-plan`;
        yield* fileSystem.writeFileString(plan, `${snapshot}\n`);
      }
      const before = yield* run(backupsOf(directory));

      yield* startAndStop(directory);

      const after = yield* run(backupsOf(directory));
      assert.deepStrictEqual(after, before);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches backups that pile up, and the removal of a backup that the operator or an upgrade wrote.
  it.live("keeps its two newest backups and every backup of another command", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      const folder = backupsFolder(directory);
      yield* run(writeOldStore(directory, "manual"));
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.makeDirectory(folder);
      const others = ["before-upgrade.sqlite", "runtime-20261231T000000Z-unknown.sqlite"];
      for (const name of others) yield* run(backup(directory, `${folder}/${name}`));

      for (const note of ["1", "2", "3", "4", "5"]) {
        yield* run(writeOldStore(directory, note));
        yield* startAndStop(directory);
        if (note !== "1") continue;
        // The operator puts a backup where the start wrote one.
        const written = (yield* run(backupsOf(directory))).find((name) => !others.includes(name));
        assert(written !== undefined);
        others.push(written);
        yield* fileSystem.remove(`${folder}/${written}`);
        yield* run(writeOldStore(directory, "replaced"));
        yield* run(backup(directory, `${folder}/${written}`));
      }

      const backups = yield* run(backupsOf(directory));
      const notes = backups.flatMap((name) => notesIn(`${folder}/${name}`)).sort();
      assert.deepStrictEqual(notes, ["4", "5", "manual", "manual", "replaced"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("usine config on a store of an older version", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  const exportTo = Effect.fn("test.exportTo")(function* (directory: InstanceDirectory) {
    const command = yield* parseConfigCommand(["export", `${directory}/exported`]);
    yield* run(configCommand(directory, command));
  });
  const refusal =
    "Nothing changed: the runtime store is from an older version. Run usine up first.";

  // Catches a migration without a backup between the install of a release and its first start.
  it.live("stops before a migration of any ledger", () =>
    Effect.gen(function* () {
      const directory = instanceFolder();
      yield* run(writeOldStore(directory));
      const old = yield* exportTo(directory).pipe(Effect.flip);
      assert.strictEqual(old.message, refusal);
      const version = yield* run(storeVersion(storePath(directory)));
      assert.strictEqual(version, "old");

      yield* run(localSqliteLayer(directory).pipe(Layer.build, Effect.scoped));
      undoStepOutputMigration(directory);
      const other = yield* exportTo(directory).pipe(Effect.flip);
      assert.strictEqual(other.message, refusal);
      assert.strictEqual(lastStepOutputMigration(storePath(directory)), 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
