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

/** The ledgers of a version, by the moment when it opens their stores. */
export interface StoreLedgers {
  /** Opened at every start. */
  readonly atStart: ReadonlyArray<MigrationLedger>;
  /** Opened only when the runtime starts, which is after setup in a new instance. */
  readonly inRuntime: ReadonlyArray<MigrationLedger>;
}

/** The state of an existing runtime store, as a version finds it. */
export interface StoreMigrations {
  /** The version that last migrated the store, or `None` from a version that didn't record it. */
  readonly writer: Option.Option<string>;
  /** The names of the migrations that the store doesn't have. */
  readonly pending: ReadonlyArray<string>;
  /**
   * The tables of the ledgers that never started and that `pending` leaves out: each one if the
   * same version wrote the store, and those of the runtime if it never ran on the store.
   */
  readonly unopened: ReadonlyArray<string>;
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
  ledgers: StoreLedgers,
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
  const withLatest = Effect.forEach((ledger: MigrationLedger) =>
    Effect.map(latestMigration(ledger.table), (latest) => ({ ...ledger, latest })),
  );
  const atStart = yield* withLatest(ledgers.atStart);
  const inRuntime = yield* withLatest(ledgers.inRuntime);
  const sameVersion = Option.contains(writer, version);
  // Without any ledger of the runtime, the store never left setup, so the runtime has no data.
  const runtimeRan = inRuntime.some(({ latest }) => latest > 0);
  const unopened = [
    ...(sameVersion ? atStart : []),
    ...(sameVersion || !runtimeRan ? inRuntime : []),
  ].filter(({ latest }) => latest === 0);
  for (const ledger of [...atStart, ...inRuntime]) {
    if (unopened.includes(ledger)) continue;
    pending.push(...ledger.migrations.filter((name) => Number.parseInt(name, 10) > ledger.latest));
  }
  return Option.some<StoreMigrations>({
    writer,
    pending,
    unopened: unopened.map(({ table }) => table),
  });
});

/** Records in the runtime store that `version` migrated it. */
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
