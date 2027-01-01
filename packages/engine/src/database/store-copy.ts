import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const Tables = Schema.Array(Schema.Struct({ name: Schema.String, wr: Schema.Int }));
const Columns = Schema.Array(Schema.Struct({ name: Schema.String, pk: Schema.Int }));
const Same = Schema.Tuple([Schema.Struct({ same: Schema.Int })]);
const UserVersion = Schema.Tuple([Schema.Struct({ user_version: Schema.Int })]);
const Integrity = Schema.Array(Schema.Struct({ integrity_check: Schema.String }));

const SCHEMA = "SELECT type, name, tbl_name, sql FROM";
const sameSchema = `SELECT NOT EXISTS (${SCHEMA} main.sqlite_schema EXCEPT ${SCHEMA} copy.sqlite_schema)
  AND NOT EXISTS (${SCHEMA} copy.sqlite_schema EXCEPT ${SCHEMA} main.sqlite_schema) AS same`;

const quoted = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/** Returns a condition that ignores the collation of text, and tells 1 from 1.0. */
const sameValue = (column: string) =>
  `typeof(a.${column}) = typeof(b.${column}) AND iif(typeof(a.${column}) = 'text', CAST(a.${column} AS BLOB) = CAST(b.${column} AS BLOB), a.${column} IS b.${column})`;

/** Returns the query that compares every row of `table`. */
const sameRows = (
  { name, wr }: (typeof Tables.Type)[number],
  columns: typeof Columns.Type,
): string => {
  const table = quoted(name);
  const names = columns.map((column) => quoted(column.name));
  // `VACUUM INTO` keeps the row IDs. A column can have the name of one of the three aliases.
  const rowId = ["rowid", "_rowid_", "oid"].find(
    (alias) => !columns.some((column) => column.name.toLowerCase() === alias),
  );
  const key =
    wr === 1 || rowId === undefined
      ? columns.filter(({ pk }) => pk > 0).map((column) => quoted(column.name))
      : [rowId];
  const match = key.map((column) => `a.${column} = b.${column}`).join(" AND ");
  const same = names.map(sameValue).join(" AND ");
  return `SELECT (SELECT count(*) FROM main.${table}) = (SELECT count(*) FROM copy.${table})
    AND NOT EXISTS (SELECT 1 FROM main.${table} a WHERE NOT EXISTS (SELECT 1 FROM copy.${table} b WHERE ${match} AND ${same})) AS same`;
};

/**
 * Returns whether the database file `copy` has the schema and every row of the client's database,
 * and is undamaged. Ignores a WAL file beside `copy`. Attaches `copy` to the client's connection,
 * so use a client that has no other use.
 */
export const isStoreCopy = Effect.fn("RunDatabase.isStoreCopy")(function* (copy: URL) {
  const sql = yield* SqlClient.SqlClient;
  const location = new URL(copy);
  // Without this, SQLite creates files beside a copy in WAL mode.
  location.searchParams.set("immutable", "1");
  yield* sql`ATTACH ${location.href} AS copy`;
  const isSame = (query: string) =>
    sql.unsafe(query).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Same)),
      Effect.map(([{ same }]) => same === 1),
    );
  const userVersion = (query: string) =>
    sql.unsafe(query).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(UserVersion)),
      Effect.map(([{ user_version }]) => user_version),
    );
  return yield* Effect.gen(function* () {
    const version = yield* userVersion("PRAGMA main.user_version");
    if (version !== (yield* userVersion("PRAGMA copy.user_version"))) return false;
    if (!(yield* isSame(sameSchema))) return false;
    // The rows of a virtual table are in its shadow tables.
    const tables =
      yield* sql`SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name <> 'sqlite_schema'`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Tables)),
      );
    for (const table of tables) {
      const columns =
        yield* sql`SELECT name, pk FROM pragma_table_info(${table.name}) WHERE schema = 'main'`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Columns)),
        );
      if (!(yield* isSame(sameRows(table, columns)))) return false;
    }
    const [check] = yield* sql`PRAGMA copy.integrity_check(1)`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Integrity)),
    );
    return check?.integrity_check === "ok";
  }).pipe(sql.withTransaction);
});
