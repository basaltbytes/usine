import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { EnginePersistenceError } from "../engine/error.ts";
import { migrationNameColumn } from "./dialect.ts";

/** The ledger of the engine's Drizzle migrations. */
export const migrationsTable = "usine_migrations";
const versionTable = "usine_store_version";

/** A migration ledger that Effect's `Migrator` keeps in the runtime store. */
export interface MigrationLedger {
  readonly table: string;
  /** The keys of the migrations, such as `0001_members`. */
  readonly migrations: ReadonlyArray<string>;
}

/** The state of an existing runtime store, as a version finds it. */
export interface StoreMigrations {
  /** The version that last opened the store, or `None` from a version that didn't record it. */
  readonly writer: Option.Option<string>;
  /** The names of the migrations that the store doesn't have. */
  readonly pending: ReadonlyArray<string>;
}

const NamedRows = Schema.Array(Schema.Struct({ name: Schema.NullOr(Schema.String) }));
const LatestRow = Schema.Tuple([Schema.Struct({ latest: Schema.NullOr(Schema.Int) })]);
const VersionRows = Schema.Array(Schema.Struct({ version: Schema.NonEmptyString }));

const hasTable = Effect.fnUntraced(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  return rows.length > 0;
});

/** Returns the ID of the last migration in `table`, or 0 if it has none. */
const latestMigration = Effect.fnUntraced(function* (table: string) {
  if (!(yield* hasTable(table))) return 0;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT max(migration_id) AS latest FROM ${sql(table)}`;
  const [{ latest }] = yield* Schema.decodeUnknownEffect(LatestRow)(rows);
  return latest ?? 0;
});

/**
 * Returns what `version` would migrate, or `None` if no version has migrated the store yet.
 *
 * @param version - The version that is about to open the store.
 * @param migrations - The names of the engine's Drizzle migrations.
 * @param ledgers - The other ledgers of `version`.
 */
export const storeMigrations = Effect.fn("RunDatabase.storeMigrations")(function* (
  version: string,
  migrations: ReadonlyArray<string>,
  ledgers: ReadonlyArray<MigrationLedger>,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* hasTable(migrationsTable))) return Option.none<StoreMigrations>();
  const named = (yield* migrationNameColumn(sql)).length > 0;
  // A ledger without names is from an earlier Drizzle, which the migrator also upgrades.
  const rows = yield* named
    ? sql`SELECT name FROM ${sql(migrationsTable)}`
    : sql`SELECT NULL AS name FROM ${sql(migrationsTable)}`;
  if (rows.length === 0) return Option.none<StoreMigrations>();
  const applied = new Set(
    (yield* Schema.decodeUnknownEffect(NamedRows)(rows)).map(({ name }) => name),
  );
  const versions = (yield* hasTable(versionTable))
    ? yield* sql`SELECT version FROM ${sql(versionTable)}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(VersionRows)),
      )
    : [];
  const writer = Option.fromUndefinedOr(versions[0]?.version);
  const pending = migrations.filter((name) => !applied.has(name));
  for (const ledger of ledgers) {
    const latest = yield* latestMigration(ledger.table);
    // Some ledgers start only after setup. In a store that this version already opened, such a
    // ledger is new and not from an older version.
    if (latest === 0 && Option.contains(writer, version)) continue;
    pending.push(...ledger.migrations.filter((name) => Number.parseInt(name, 10) > latest));
  }
  return Option.some<StoreMigrations>({ writer, pending });
});

/** Records in the runtime store that `version` opened it. */
export const recordStoreVersion = Effect.fn("RunDatabase.recordStoreVersion")(
  function* (version: string) {
    yield* Effect.annotateCurrentSpan({ version });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE IF NOT EXISTS ${sql(versionTable)} (id INTEGER PRIMARY KEY CHECK (id = 1), version TEXT NOT NULL)`;
    const changed =
      yield* sql`INSERT INTO ${sql(versionTable)} (id, version) VALUES (1, ${version}) ON CONFLICT (id) DO UPDATE SET version = excluded.version WHERE version <> excluded.version RETURNING version`;
    if (changed.length > 0) yield* Effect.logInfo("Runtime store version recorded", { version });
  },
  Effect.mapError((cause) =>
    EnginePersistenceError.make({ operation: "record the store version", cause }),
  ),
);
