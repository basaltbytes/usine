import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Effect, FileSystem } from "effect";
import { DatabaseSync } from "node:sqlite";

import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { backup, isCurrentBackup } from "../../src/database/local-sqlite.ts";

const SCHEMA = `
  CREATE TABLE notes (name TEXT COLLATE NOCASE, size INTEGER, ratio, body BLOB);
  CREATE INDEX notes_name ON notes (name);
  CREATE TABLE keyed (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
  CREATE TABLE plain (rowid TEXT, value);
  INSERT INTO notes VALUES ('b', 9007199254740993, 1.0, x'00ff'), ('deleted', 1, 1, NULL), ('a', 1, NULL, NULL);
  DELETE FROM notes WHERE name = 'deleted';
  INSERT INTO plain VALUES ('same', 1), ('same', 2), ('same', 2);
  INSERT INTO keyed VALUES ('k', 'before' || char(0) || 'after');
`;

const makeStore = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-current-backup-",
  });
  yield* fileSystem.makeDirectory(`${folder}/.usine`);
  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(`${folder}/.usine/runtime.sqlite`)),
    (open) => Effect.sync(() => open.close()),
  );
  database.exec(`PRAGMA journal_mode = WAL; ${SCHEMA}`);
  const directory = InstanceDirectory.make(folder);
  const copy = `${folder}/copy #1?.sqlite`;
  yield* backup(directory, copy);
  return { directory, database, copy };
});

describe("isCurrentBackup", () => {
  // Catches a new backup at each start because no copy ever matches, and files left beside a copy.
  it.effect("accepts a copy in WAL mode, and leaves its folder as it was", () =>
    Effect.gen(function* () {
      const { directory, copy } = yield* makeStore;
      const database = new DatabaseSync(copy);
      database.exec("PRAGMA journal_mode = WAL");
      database.close();
      const fileSystem = yield* FileSystem.FileSystem;
      const current = yield* isCurrentBackup(directory, copy);
      assert.isTrue(current);
      const files = yield* fileSystem.readDirectory(directory);
      assert.sameMembers(files, [".usine", "copy #1?.sqlite"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a write that is lost because a comparison treats two different values as equal.
  it.effect.each([
    { write: "the case of a text", sql: "UPDATE notes SET name = 'A' WHERE name = 'a'" },
    {
      write: "an integer that a number can't represent",
      sql: "UPDATE notes SET size = 9007199254740992 WHERE name = 'b'",
    },
    { write: "the type of a number", sql: "UPDATE notes SET ratio = 1 WHERE name = 'b'" },
    { write: "a byte", sql: "UPDATE notes SET body = x'00fe' WHERE name = 'b'" },
    {
      write: "text after a NUL character",
      sql: "UPDATE keyed SET value = 'before' || char(0) || 'later'",
    },
    { write: "one of several equal rows", sql: "UPDATE plain SET value = 1 WHERE _rowid_ = 2" },
    { write: "a removed row", sql: "DELETE FROM notes WHERE name = 'a'" },
    { write: "a last row", sql: "INSERT INTO notes VALUES ('c', 1, 1, NULL)" },
    { write: "an index", sql: "CREATE INDEX notes_size ON notes (size)" },
    { write: "the user version", sql: "PRAGMA user_version = 2" },
  ])("refuses a copy without the last write of $write", ({ sql }) =>
    Effect.gen(function* () {
      const { directory, database, copy } = yield* makeStore;
      database.exec(sql);
      const current = yield* isCurrentBackup(directory, copy);
      assert.isFalse(current);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches the store itself taken for its backup, which the next migration then changes.
  it.effect.each([
    { link: "a hard link", path: "alias.sqlite" },
    { link: "a symbolic link", path: "symbolic.sqlite" },
    { link: "a path through a linked folder", path: "folder/runtime.sqlite" },
  ])("refuses $link to the store", ({ path }) =>
    Effect.gen(function* () {
      const { directory, database } = yield* makeStore;
      // The comparison ignores the WAL file of a copy, so only a complete main file is equal.
      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const fileSystem = yield* FileSystem.FileSystem;
      const store = `${directory}/.usine/runtime.sqlite`;
      yield* fileSystem.link(store, `${directory}/alias.sqlite`);
      yield* fileSystem.symlink(store, `${directory}/symbolic.sqlite`);
      yield* fileSystem.symlink(`${directory}/.usine`, `${directory}/folder`);
      const current = yield* isCurrentBackup(directory, `${directory}/${path}`);
      assert.isFalse(current);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Catches a backup that can't be restored although its rows are readable.
  it.effect("refuses a copy with a damaged index", () =>
    Effect.gen(function* () {
      const { directory, copy } = yield* makeStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const database = new DatabaseSync(copy, { readOnly: true });
      const page = Number(
        database.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'notes_name'").get()
          ?.rootpage,
      );
      const size = Number(database.prepare("PRAGMA page_size").get()?.page_size);
      database.close();
      const content = yield* fileSystem.readFile(copy);
      // The index entry of the row 'b' gets another name, which no query of the table reads.
      const entry = content.subarray((page - 1) * size, page * size);
      entry[entry.lastIndexOf("b".charCodeAt(0))] = "z".charCodeAt(0);
      yield* fileSystem.writeFile(copy, content);
      const current = yield* isCurrentBackup(directory, copy);
      assert.isFalse(current);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
