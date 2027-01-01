import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { Context, Effect, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";

import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  localSqliteLayer,
  pendingMigrations,
  recordStoreVersion,
} from "../../src/database/local-sqlite.ts";

const none = { atStart: [], inRuntime: [] };
const ledger = { table: "other_migrations", migrations: ["0001_first", "0002_second"] };

const instanceFolder = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectoryScoped({
    directory: sqliteTempDirectory(),
    prefix: "usine-pending-migrations-",
  });
  return InstanceDirectory.make(folder);
});

/** Opens the store as version 1.0.0 and runs `change` on it. */
const openStore = <E>(
  directory: InstanceDirectory,
  change: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, E>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(localSqliteLayer(directory));
    yield* recordStoreVersion("1.0.0").pipe(Effect.provideContext(context));
    yield* change(Context.get(context, SqlClient.SqlClient));
  }).pipe(Effect.scoped);

describe("pendingMigrations", () => {
  // Catches a store that counts as current although it lacks a migration, in any of its ledgers.
  it.effect("names the missing migrations of every ledger", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* openStore(directory, (sql) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM usine_migrations WHERE name = '20261230035943_trigger_event_loop_workers'`;
          yield* sql`DELETE FROM usine_step_output_migrations WHERE migration_id = 3`;
          yield* sql`CREATE TABLE other_migrations (migration_id INTEGER PRIMARY KEY)`;
          yield* sql`INSERT INTO other_migrations VALUES (1)`;
        }),
      );
      const store = yield* pendingMigrations(directory, "1.0.0", { ...none, atStart: [ledger] });
      assert.deepStrictEqual(
        store,
        Option.some({
          writer: Option.some("1.0.0"),
          pending: ["20261230035943_trigger_event_loop_workers", "0003_item_key", "0002_second"],
          unopened: [],
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a store of an earlier Drizzle, whose ledger has no names, that counts as current.
  it.effect("names every engine migration when the ledger has no names", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      yield* openStore(directory, (sql) => sql`ALTER TABLE usine_migrations DROP COLUMN name`);
      const store = yield* pendingMigrations(directory, "1.0.0", none);
      assert(Option.isSome(store));
      assert.include(store.value.pending, "20261230035943_trigger_event_loop_workers");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a backup at every start of the same version, and a new ledger of a later version that
  // gets none.
  it.effect("counts a ledger that never started only for another version", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      const missing = yield* pendingMigrations(directory, "1.0.0", { ...none, atStart: [ledger] });
      assert.deepStrictEqual(missing, Option.none());
      yield* openStore(directory, () => Effect.void);

      const same = yield* pendingMigrations(directory, "1.0.0", { ...none, atStart: [ledger] });
      const later = yield* pendingMigrations(directory, "2.0.0", { ...none, atStart: [ledger] });

      const writer = Option.some("1.0.0");
      assert.deepStrictEqual(same, Option.some({ writer, pending: [], unopened: [ledger.table] }));
      assert.deepStrictEqual(
        later,
        Option.some({ writer, pending: ledger.migrations, unopened: [] }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a store in setup mode that counts as older data, and a new ledger of the runtime that
  // gets no backup in a store where the runtime ran.
  it.effect("counts the ledgers of the runtime once one of them started", () =>
    Effect.gen(function* () {
      const directory = yield* instanceFolder;
      const ledgers = {
        ...none,
        inRuntime: [ledger, { table: "runtime_migrations", migrations: ["0001_runs"] }],
      };
      yield* openStore(directory, () => Effect.void);
      const setup = yield* pendingMigrations(directory, "2.0.0", ledgers);
      yield* openStore(directory, (sql) =>
        Effect.gen(function* () {
          yield* sql`CREATE TABLE runtime_migrations (migration_id INTEGER PRIMARY KEY)`;
          yield* sql`INSERT INTO runtime_migrations VALUES (1)`;
        }),
      );
      const ran = yield* pendingMigrations(directory, "2.0.0", ledgers);

      const writer = Option.some("1.0.0");
      const unopened = [ledger.table, "runtime_migrations"];
      assert.deepStrictEqual(setup, Option.some({ writer, pending: [], unopened }));
      assert.deepStrictEqual(
        ran,
        Option.some({ writer, pending: ledger.migrations, unopened: [] }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
