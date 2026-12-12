import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as SQLiteDrizzle from "drizzle-orm/effect-sqlite-node";
import { migrate } from "drizzle-orm/effect-sqlite-node/migrator";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { CycleGeneration } from "@usine/core/cycle-budget";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { CycleBudgets } from "../../src/cycle-budget/cycle-budget.ts";
import { RunDatabase } from "../../src/database/database.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";

describe("Cycle reset CI migration", () => {
  it.live("keeps a reset pending before the upgrade unseen until a CI reconcile marks it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-reset-ci-seen-upgrade-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const historical = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-reset-ci-seen-migrations-",
      });
      const source = fileURLToPath(new URL("../../drizzle", import.meta.url));
      for (const name of yield* fs.readDirectory(source)) {
        if (name >= "20261210202151_reset_ci_seen") continue;
        yield* fs.copy(`${source}/${name}`, `${historical}/${name}`);
      }
      yield* fs.makeDirectory(`${directory}/.usine`);
      const previousDatabase = Layer.effect(
        RunDatabase,
        Effect.gen(function* () {
          const database = yield* SQLiteDrizzle.makeWithDefaults();
          yield* migrate(database, {
            migrationsFolder: historical,
            migrationsTable: "usine_migrations",
          });
          return database;
        }),
      ).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: `${directory}/.usine/runtime.sqlite` })),
      );
      const repository = RepositoryName.make("basaltbytes/usine");
      const itemKey = ItemKey.make(`github:${repository}:28`);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO usine_item_cycle_budgets (item_key, repository, generation, ask_json, reset_pending)
            VALUES (${itemKey}, ${repository}, 1, NULL, 1)`;
        }).pipe(Effect.provide(previousDatabase)),
      );
      yield* Effect.gen(function* () {
        const budgets = yield* CycleBudgets;
        const [pending] = yield* budgets.pendingResets;
        assert(pending !== undefined);
        assert.deepStrictEqual(
          [pending.itemKey, pending.source, pending.generation, pending.ciSeen],
          [itemKey, "github", CycleGeneration.make(1), false],
        );
        yield* budgets.markResetsSeen([pending]);
        const [seen] = yield* budgets.pendingResets;
        assert.strictEqual(seen?.ciSeen, true);
        yield* budgets.acknowledgeReset(pending);
        const remaining = yield* budgets.pendingResets;
        assert.deepStrictEqual(remaining, []);
      }).pipe(Effect.provide(CycleBudgets.layer.pipe(Layer.provide(localSqliteLayer(directory)))));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});
