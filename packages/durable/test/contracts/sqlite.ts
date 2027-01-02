import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, FileSystem, Layer } from "effect";
import { SqlClient } from "effect/sql";

import { crashPoint } from "../../../../tooling/test/crash-point.mts";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { sqliteAttemptJournalLayer } from "../../src/coordinator/sqlite/store.ts";
import type { FailingJournalFixture, JournalAdapter } from "./adapter.ts";

export interface SqliteFixture extends FailingJournalFixture {
  readonly point: ReturnType<typeof crashPoint>;
}

export const sqliteAdapter: JournalAdapter<SqliteFixture> = {
  name: "sqlite",
  fixture: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-journal-contract-",
    });
    const filename = `${directory}/runtime.sqlite`;
    const database = () => SqliteClient.layer({ filename });
    const statement = (query: string) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query)).pipe(
        Effect.provide(database()),
        Effect.orDie,
      );
    return {
      point: crashPoint(filename),
      open: Layer.fresh(sqliteAttemptJournalLayer.pipe(Layer.provide(database()), Layer.orDie)),
      rejectOutboxInsert: statement(
        "CREATE TRIGGER reject_outbox BEFORE INSERT ON usine_attempt_outbox BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END",
      ).pipe(Effect.as(statement("DROP TRIGGER reject_outbox").pipe(Effect.asVoid))),
      rejectInputInsert: statement(
        "CREATE TRIGGER reject_inputs BEFORE INSERT ON usine_attempt_inputs BEGIN SELECT RAISE(ABORT, 'inputs unavailable'); END",
      ).pipe(Effect.asVoid),
    };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
};
