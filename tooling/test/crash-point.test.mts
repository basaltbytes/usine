import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Cause, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { crashPoint } from "./crash-point.mts";
import { sqliteTempDirectory } from "./sqlite.mts";

test("the second write crashes SQLite until a fresh client reads the first write", async (t) => {
  const directory = await mkdtemp(join(sqliteTempDirectory(), "crash-point-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const point = crashPoint(join(directory, "test.sqlite"));
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE items (id INTEGER)`;
      yield* point.failAfterWrites(2);
      yield* sql`INSERT INTO items VALUES (1)`;
      assert.equal((yield* sql`SELECT id FROM items`)[0]?.id, 1);
      const second = yield* Effect.exit(sql`UPDATE items SET id = 2`.raw);
      assert(Exit.isFailure(second) && Cause.hasDies(second.cause));
      assert(Exit.isFailure(yield* Effect.exit(sql`SELECT id FROM items`)));
      assert(Exit.isFailure(yield* Effect.exit(sql`DELETE FROM items`)));
    }).pipe(Effect.provide(point.layer)),
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(yield* sql`SELECT id FROM items`.values, [[1]]);
      const count = yield* point.countWrites(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`insert into items values (2)`;
            yield* sql`UPDATE items SET id = 3 WHERE id = 2`;
            yield* sql`SELECT * FROM items`;
            yield* sql`DELETE FROM items WHERE id = 1`;
          }),
        ),
      );
      assert.equal(count, 3);
      assert.deepEqual(yield* sql`SELECT id FROM items`.values, [[3]]);
    }).pipe(Effect.provide(point.reopen)),
  );
});
