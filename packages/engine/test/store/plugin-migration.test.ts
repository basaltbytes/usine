import { AttemptId } from "@usine/core/attempt";
import { EffectApplications } from "../../src/effects/applications.ts";
import { StreamName, PluginName } from "@usine/core/plugin";
import { jsonKey } from "@usine/core/json-key";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import * as SQLiteDrizzle from "drizzle-orm/effect-sqlite-node";
import { migrate } from "drizzle-orm/effect-sqlite-node/migrator";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";

import { RepositoryName } from "@usine/core/repository";
import { InstanceDirectory } from "@usine/core/instance";

import { ItemKey } from "@usine/core/item";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { RunDatabase } from "../../src/database/database.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { ItemProjectionReader } from "../../src/item-projection/item-projection.ts";
import { CursorKey, CursorStore } from "../../src/cursor/cursor.ts";

describe("Stream name migration", () => {
  it.live("renames the GitHub item sources, and the open-issue check returns the same items", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-stream-names-upgrade-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const historical = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-stream-names-migrations-",
      });
      const source = fileURLToPath(new URL("../../drizzle", import.meta.url));
      for (const name of yield* fs.readDirectory(source)) {
        if (name >= "20261210094057_github_stream_names") continue;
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
      const attemptId = AttemptId.make("legacy-attempt");
      const openBefore = yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [source, number, state, goneAt] of [
            ["issue", 12, "OPEN", null],
            ["issue", 28, "OPEN", null],
            ["issue", 29, "CLOSED", null],
            ["issue", 31, "OPEN", "2026-12-01T00:00:00.000Z"],
            ["pr", 30, "OPEN", null],
          ] as const) {
            const payload = jsonKey({ number, state, updatedAt: "2026-12-01T00:00:00.000Z" });
            yield* sql`INSERT INTO usine_item_projections (item_key, repository, source, item_number, content_hash, payload_json, gone_at)
              VALUES (${`github:${repository}:${number}`}, ${repository}, ${source}, ${number}, ${`content-${number}`}, ${payload}, ${goneAt})`;
          }
          const [oldTable] = yield* sql<{
            readonly name: string;
          }>`SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '%loop_label_changes'`;
          assert(oldTable !== undefined);
          for (const failure of [null, "GitHub refused the change"]) {
            yield* sql`INSERT INTO ${sql(oldTable.name)} (run_id,attempt_id,loop_name,repository,item_key,moment,changed_at,added_json,removed_json,failure)
              VALUES ('run',${attemptId},'implement',${repository},'item','start','2026-12-01T00:00:00.000Z','["started"]','["ready"]',${failure})`;
          }
          // The open-issue check of the earlier version.
          const rows = yield* sql<{ readonly item_number: number }>`SELECT item_number
            FROM usine_item_projections
            WHERE repository = ${repository} AND source = 'issue' AND gone_at IS NULL
              AND json_extract(payload_json, '$.state') = 'OPEN'
            ORDER BY item_number`;
          return rows.map(({ item_number }) => item_number);
        }).pipe(Effect.provide(previousDatabase)),
      );
      assert.deepStrictEqual(openBefore, [12, 28]);
      yield* Effect.gen(function* () {
        const applications = yield* EffectApplications;
        const rows = yield* applications.history([attemptId]);
        assert.deepStrictEqual(
          rows.map(({ state, failure, argsJson, targetKey }) => [
            state,
            failure,
            argsJson,
            targetKey,
          ]),
          [
            ["applied", null, { add: ["started"], remove: ["ready"] }, Option.some("item")],
            [
              "failed",
              "GitHub refused the change",
              { add: ["started"], remove: ["ready"] },
              Option.some("item"),
            ],
          ],
        );
        assert.strictEqual((yield* applications.failed([attemptId])).length, 1);
        const needs = yield* applications.failures;
        assert.deepStrictEqual(needs, []);
        const reader = yield* ItemProjectionReader;
        const openAfter = yield* reader.unsettled(
          PluginName.make("github"),
          StreamName.make("github.issue"),
          Option.some(repository),
        );
        assert.deepStrictEqual(
          openAfter.map(({ itemKey }) => itemKey),
          openBefore.map((number) => `github:${repository}:${number}`),
        );
        const closed = yield* reader.get(ItemKey.make(`github:${repository}:29`));
        assert.deepStrictEqual(
          Option.map(
            Option.flatMap(closed, (item) => item.settledAt),
            DateTime.formatIso,
          ),
          Option.some("2026-12-01T00:00:00.000Z"),
        );
        const sources = (yield* reader.list(repository, { limit: 10 })).map(
          ({ ordinal, stream }) => [ordinal, stream],
        );
        assert.deepStrictEqual(sources, [
          [31, "github.issue"],
          [30, "github.pr"],
          [29, "github.issue"],
          [28, "github.issue"],
          [12, "github.issue"],
        ]);
      }).pipe(
        Effect.provide(
          Layer.merge(ItemProjectionReader.layer, EffectApplications.layer).pipe(
            Layer.provide(localSqliteLayer(directory)),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});

describe("Plugin cursor migration", () => {
  it.live("moves the GitHub poll and delivery cursors under plugin:github:", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const currentDirectory = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-plugin-cursors-upgrade-",
      });
      const directory = InstanceDirectory.make(currentDirectory);
      const historical = yield* fs.makeTempDirectoryScoped({
        directory: sqliteTempDirectory(),
        prefix: "usine-plugin-cursors-migrations-",
      });
      const source = fileURLToPath(new URL("../../drizzle", import.meta.url));
      for (const name of yield* fs.readDirectory(source)) {
        if (name >= "20261210112403_plugin_cursors") continue;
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
      const poll = { cursor: { etag: 'W/"repository"' }, watches: ["plan"] };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [key, value] of [
            ["github-poll:basaltbytes/usine", jsonKey(poll)],
            ["github-deliveries:42", jsonKey("9001")],
            ["github-access", jsonKey({ checkedAt: 1 })],
          ] as const) {
            yield* sql`INSERT INTO usine_cursors (cursor_key, value_json) VALUES (${key}, ${value})`;
          }
        }).pipe(Effect.provide(previousDatabase)),
      );
      yield* Effect.gen(function* () {
        const cursors = yield* CursorStore;
        const Poll = Schema.Struct({
          cursor: Schema.Struct({ etag: Schema.String }),
          watches: Schema.Array(Schema.String),
        });
        // The repository's poll resumes from the cursor it stored before the upgrade.
        const resumed = yield* cursors.read(
          CursorKey.make("plugin:github:poll:basaltbytes/usine"),
          Poll,
        );
        assert.deepStrictEqual(resumed, Option.some(poll));
        const deliveries = yield* cursors.read(
          CursorKey.make("plugin:github:deliveries:42"),
          Schema.String,
        );
        assert.deepStrictEqual(deliveries, Option.some("9001"));
        const earlier = yield* cursors.read(CursorKey.make("github-poll:basaltbytes/usine"), Poll);
        assert.deepStrictEqual(earlier, Option.none());
        const unrelated = yield* cursors.read(
          CursorKey.make("github-access"),
          Schema.Struct({ checkedAt: Schema.Int }),
        );
        assert.deepStrictEqual(unrelated, Option.some({ checkedAt: 1 }));
      }).pipe(Effect.provide(CursorStore.layer.pipe(Layer.provide(localSqliteLayer(directory)))));
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );
});
