import type { GitHubUserId } from "@usine/core/access";
import type { ComputerId } from "@usine/core/computer";
import { Effect, Layer, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { byName, Computer, ComputerStore, ComputerStoreError, seen } from "./store.ts";

const ComputerJson = Computer.pipe(Schema.toCodecJson, Schema.fromJsonString);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ value: ComputerJson })));
// Every computer written was validated at construction, so an encoding failure is a defect.
const encodeComputer = (computer: Computer) =>
  Schema.encodeEffect(ComputerJson)(computer).pipe(Effect.orDie);

/** The migration ledger of `sqliteComputerStoreLayer`. */
export const computerLedger = {
  table: "usine_computer_migrations",
  migrations: ["0001_computers", "0002_removed_computers"],
} as const;

/**
 * Provides the computer store on the application's `SqlClient`. Applies its migrations with their
 * own `usine_computer_migrations` ledger. Each row holds one computer as JSON.
 */
export const sqliteComputerStoreLayer = Layer.effect(
  ComputerStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: computerLedger.table,
      loader: Migrator.fromRecord({
        "0001_computers": sql`CREATE TABLE usine_computers (member_id INTEGER NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (member_id, id))`,
        "0002_removed_computers": sql`CREATE TABLE usine_removed_computers (member_id INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (member_id, id))`,
      } satisfies Record<
        (typeof computerLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.orDie);

    const failing =
      (operation: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.mapError((cause) => ComputerStoreError.make({ operation, cause })));
    const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        sql.withTransaction,
        Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
      );
    const load = (member: GitHubUserId, id: ComputerId) =>
      sql`SELECT value FROM usine_computers WHERE member_id = ${member} AND id = ${id}`.pipe(
        Effect.flatMap(decodeRows),
        Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.value)),
      );
    const save = (computer: Computer) =>
      Effect.gen(function* () {
        const value = yield* encodeComputer(computer);
        yield* sql`INSERT INTO usine_computers ${sql.insert({ member_id: computer.member, id: computer.id, value })} ON CONFLICT (member_id, id) DO UPDATE SET value = excluded.value`;
        return computer;
      });

    return ComputerStore.of({
      list: Effect.fn("ComputerStore.list")(function* (member) {
        yield* Effect.annotateCurrentSpan({ member });
        const rows = yield* sql`SELECT value FROM usine_computers WHERE member_id = ${member}`.pipe(
          Effect.flatMap(decodeRows),
          failing("list computers"),
        );
        return rows.map(({ value }) => value).sort(byName);
      }),
      get: Effect.fn("ComputerStore.get")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        return yield* load(member, id).pipe(failing("read a computer"));
      }),
      see: Effect.fn("ComputerStore.see")(function* (sighting) {
        yield* Effect.annotateCurrentSpan({ member: sighting.member, computer: sighting.id });
        return yield* load(sighting.member, sighting.id).pipe(
          Effect.flatMap((stored) => save(seen(sighting, stored))),
          transaction,
          failing("store a computer"),
        );
      }),
      rename: Effect.fn("ComputerStore.rename")(function* (member, id, name) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        return yield* load(member, id).pipe(
          Effect.flatMap((stored) =>
            Effect.transposeOption(
              Option.map(stored, (computer) => save(Computer.make({ ...computer, name }))),
            ),
          ),
          transaction,
          failing("rename a computer"),
        );
      }),
      remove: Effect.fn("ComputerStore.remove")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        return yield* Effect.gen(function* () {
          const removed =
            yield* sql`DELETE FROM usine_computers WHERE member_id = ${member} AND id = ${id} RETURNING id`;
          if (removed.length === 0) return false;
          yield* sql`INSERT INTO usine_removed_computers ${sql.insert({ member_id: member, id })} ON CONFLICT DO NOTHING`;
          return true;
        }).pipe(transaction, failing("remove a computer"));
      }),
      isRemoved: Effect.fn("ComputerStore.isRemoved")(function* (member, id) {
        yield* Effect.annotateCurrentSpan({ member, computer: id });
        const rows =
          yield* sql`SELECT id FROM usine_removed_computers WHERE member_id = ${member} AND id = ${id}`.pipe(
            failing("read a removed computer"),
          );
        return rows.length > 0;
      }),
    });
  }),
);
