import { Effect, Layer, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { WalkthroughReviewStore, WalkthroughReviewStoreError } from "./store.ts";
import { WalkthroughReviewState } from "@usine/api/operator";

const StateJson = WalkthroughReviewState.pipe(Schema.fromJsonString);
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ value: StateJson })));
// Every state written was decoded at the API boundary, so an encoding failure is a defect.
const encodeState = (state: WalkthroughReviewState) =>
  Schema.encodeEffect(StateJson)(state).pipe(Effect.orDie);

/** The migration ledger of `sqliteWalkthroughReviewStoreLayer`. */
export const walkthroughReviewLedger = {
  table: "usine_walkthrough_review_migrations",
  migrations: ["0001_walkthrough_reviews"],
} as const;

/**
 * Provides the walkthrough review store on the application's `SqlClient`. Applies its migrations
 * with their own `usine_walkthrough_review_migrations` ledger. Each row holds one member's state
 * for one step output as JSON.
 */
export const sqliteWalkthroughReviewStoreLayer = Layer.effect(
  WalkthroughReviewStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: walkthroughReviewLedger.table,
      loader: Migrator.fromRecord({
        "0001_walkthrough_reviews": sql`CREATE TABLE usine_walkthrough_reviews (
          member TEXT NOT NULL, run_id TEXT NOT NULL, output TEXT NOT NULL, value TEXT NOT NULL,
          PRIMARY KEY (member, run_id, output)
        )`,
      } satisfies Record<
        (typeof walkthroughReviewLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.orDie);

    const failure = (operation: string) => (cause: unknown) =>
      Effect.fail(WalkthroughReviewStoreError.make({ operation, cause }));

    return WalkthroughReviewStore.of({
      read: Effect.fn("WalkthroughReviewStore.read")(function* (key) {
        yield* Effect.annotateCurrentSpan({ runId: key.runId, output: key.output });
        return yield* sql`SELECT value FROM usine_walkthrough_reviews
          WHERE member = ${key.member} AND run_id = ${key.runId} AND output = ${key.output}`.pipe(
          Effect.flatMap(decodeRows),
          Effect.map((rows) => Option.fromUndefinedOr(rows[0]?.value)),
          Effect.catchTag(["SqlError", "SchemaError"], failure("read walkthrough review marks")),
        );
      }),
      write: Effect.fn("WalkthroughReviewStore.write")(function* (key, state) {
        yield* Effect.annotateCurrentSpan({ runId: key.runId, output: key.output });
        const value = yield* encodeState(state);
        yield* sql`INSERT INTO usine_walkthrough_reviews ${sql.insert({
          member: key.member,
          run_id: key.runId,
          output: key.output,
          value,
        })} ON CONFLICT (member, run_id, output) DO UPDATE SET value = excluded.value`.pipe(
          Effect.catchTag("SqlError", failure("save walkthrough review marks")),
        );
      }),
    });
  }),
);
