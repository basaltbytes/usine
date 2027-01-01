import { Effect, FileSystem, Path } from "effect";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const migrationsFolder = fileURLToPath(
  new URL("../../../../packages/engine/drizzle", import.meta.url),
);

/** The migrations of this version. */
const currentMigrations = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readDirectory(migrationsFolder)).sort();
});
/** The migrations of the version that `writeOldStore` stands in for. */
const oldMigrations = Effect.map(currentMigrations, (names) => names.slice(0, -1));

export const storePath = (directory: string) => `${directory}/.usine/runtime.sqlite`;
export const backupsFolder = (directory: string) => `${directory}/.usine/backups`;

/** Returns the files in `.usine/backups/`, or none without the folder. */
export const backupsOf = Effect.fn("test.backupsOf")(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = backupsFolder(directory);
  return (yield* fileSystem.exists(folder)) ? (yield* fileSystem.readDirectory(folder)).sort() : [];
});

/**
 * Replaces the runtime store with one that the version before the last migration wrote, and that
 * holds `note`.
 */
export const writeOldStore = Effect.fn("test.writeOldStore")(function* (
  directory: string,
  note = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = storePath(directory);
  yield* fileSystem.makeDirectory(path.dirname(store), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"])
    yield* fileSystem.remove(`${store}${suffix}`, { force: true });
  const migrations = yield* oldMigrations;
  const scripts = yield* Effect.forEach(migrations, (name) =>
    fileSystem
      .readFileString(path.join(migrationsFolder, name, "migration.sql"))
      .pipe(Effect.map((sql) => ({ name, sql }))),
  );
  const database = new DatabaseSync(store, { enableForeignKeyConstraints: false });
  try {
    database.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE usine_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)",
    );
    const record = database.prepare("INSERT INTO usine_migrations (hash, name) VALUES ('', ?)");
    for (const { name, sql } of scripts) {
      database.exec(sql);
      record.run(name);
    }
    database.exec("CREATE TABLE test_notes (note TEXT NOT NULL)");
    database.prepare("INSERT INTO test_notes VALUES (?)").run(note);
  } finally {
    database.close();
  }
});

/** Returns whether the database at `path` has the migrations of this version or of the older one. */
export const storeVersion = Effect.fn("test.storeVersion")(function* (path: string) {
  const current = yield* currentMigrations;
  const old = yield* oldMigrations;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const applied = database
      .prepare("SELECT name FROM usine_migrations ORDER BY name")
      .all()
      .map(({ name }) => String(name));
    if (applied.join() === current.join()) return "current";
    return applied.join() === old.join() ? "old" : "other";
  } finally {
    database.close();
  }
});

/** Returns the notes in the database at `path`, in the order of their writes. */
export const notesIn = (path: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare("SELECT note FROM test_notes ORDER BY rowid")
      .all()
      .map(({ note }) => String(note));
  } finally {
    database.close();
  }
};

/** Takes the last step-output migration back, whose ledger isn't the one of Drizzle. */
export const undoStepOutputMigration = (directory: string) => {
  const database = new DatabaseSync(storePath(directory));
  try {
    database.exec(`DELETE FROM usine_step_output_migrations WHERE migration_id = 3;
      DROP TABLE usine_step_outputs;
      CREATE TABLE usine_step_outputs (
        attempt_id TEXT NOT NULL, run_id TEXT NOT NULL, step_name TEXT NOT NULL,
        name TEXT NOT NULL, type TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE,
        item_number INTEGER, "commit" TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
        body BLOB NOT NULL, created_at TEXT NOT NULL, pruned_at TEXT, PRIMARY KEY (attempt_id, name))`);
  } finally {
    database.close();
  }
};

/** Returns the ID of the last step-output migration in the database at `path`. */
export const lastStepOutputMigration = (path: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare("SELECT max(migration_id) AS latest FROM usine_step_output_migrations")
      .get()?.latest;
  } finally {
    database.close();
  }
};

/** Returns the tables in the database at `path` that are ledgers of Effect's `Migrator`. */
export const ledgersIn = (path: string) => {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database
      .prepare(
        "SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'migration_id' ORDER BY m.name",
      )
      .all()
      .map(({ name }) => String(name));
  } finally {
    database.close();
  }
};
