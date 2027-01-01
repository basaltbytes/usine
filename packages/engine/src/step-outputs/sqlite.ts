import type { AttemptId } from "@usine/core/attempt";
import { StepOutput, type StepOutputName } from "@usine/core/step/output";
import { CommitSha } from "@usine/core/repository";
import { Effect, DateTime, Layer, Option, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { EnginePersistenceError } from "../engine/error.ts";
import { compress, decodeContent, decompress, encodeContent } from "./gzip.ts";
import { StepOutputPrunedError, StepOutputStore, StoredStepOutput } from "./store.ts";

const RefFields = { ...StoredStepOutput.fields, commit: Schema.OptionFromNullOr(CommitSha) };
const fields = `o.attempt_id AS attemptId, o.run_id AS runId, o.step_name AS stepName,
  o.name, o.type, o.repository, o.item_key AS itemKey, o."commit" AS "commit",
  o.size, o.sha256, o.created_at AS createdAt, o.pruned_at AS prunedAt`;
const succeeded = `JOIN usine_attempts a ON a.attempt_id = o.attempt_id
  AND json_extract(a.outcome_json, '$._tag') = 'Succeeded'`;
const failure = (operation: string) => (cause: unknown) =>
  EnginePersistenceError.make({ operation, cause });

/** The migration ledger of `sqliteStepOutputLayer`. */
export const stepOutputLedger = {
  table: "usine_step_output_migrations",
  migrations: ["0001_step_outputs", "0002_pruned_at", "0003_item_key"],
} as const;

/** Provides output persistence on the application's SqlClient, with its own migration ledger. */
export const sqliteStepOutputLayer = Layer.effect(
  StepOutputStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: stepOutputLedger.table,
      loader: Migrator.fromRecord({
        "0001_step_outputs": Effect.gen(function* () {
          yield* sql`CREATE TABLE usine_step_outputs (
          attempt_id TEXT NOT NULL, run_id TEXT NOT NULL, step_name TEXT NOT NULL,
          name TEXT NOT NULL, type TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE,
          item_number INTEGER, "commit" TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
          body BLOB NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (attempt_id, name)
        )`;
          yield* sql`CREATE INDEX usine_step_outputs_item_type ON usine_step_outputs (repository, item_number, type)`;
        }),
        // A pruned row keeps its metadata and an empty body.
        "0002_pruned_at": sql`ALTER TABLE usine_step_outputs ADD COLUMN pruned_at TEXT`,
        "0003_item_key": Effect.gen(function* () {
          yield* sql`ALTER TABLE usine_step_outputs RENAME TO old_step_outputs`;
          yield* sql`CREATE TABLE usine_step_outputs (
            attempt_id TEXT NOT NULL, run_id TEXT NOT NULL, step_name TEXT NOT NULL,
            name TEXT NOT NULL, type TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE,
            item_key TEXT NOT NULL, "commit" TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
            body BLOB NOT NULL, created_at TEXT NOT NULL, pruned_at TEXT, PRIMARY KEY (attempt_id, name)
          )`;
          yield* sql`INSERT INTO usine_step_outputs
            SELECT attempt_id, run_id, step_name, name, type, repository,
              CASE WHEN item_number IS NULL THEN json_array('schedule', lower(repository))
              ELSE json_array('github', lower(repository), item_number) END,
              "commit", size, sha256, body, created_at, pruned_at FROM old_step_outputs`;
          yield* sql`DROP TABLE old_step_outputs`;
          yield* sql`CREATE INDEX usine_step_outputs_item ON usine_step_outputs (item_key, type)`;
        }),
      } satisfies Record<
        (typeof stepOutputLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    }).pipe(Effect.mapError(failure("migrate step outputs")));

    const readStored = Effect.fn("StepOutputStore.readStored")(function* (
      attemptId: AttemptId,
      name: StepOutputName,
    ) {
      const rows = yield* sql`SELECT ${sql.literal(fields)}, o.body
        FROM usine_step_outputs o ${sql.literal(succeeded)}
        WHERE o.attempt_id = ${attemptId} AND o.name = ${name}`;
      const row = rows[0];
      if (row === undefined) return Option.none();
      const { body, ...ref } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ ...RefFields, body: Schema.Uint8Array }),
      )(row);
      if (Option.isSome(ref.prunedAt))
        return yield* StepOutputPrunedError.make({
          attemptId,
          output: name,
          prunedAt: ref.prunedAt.value,
        });
      return Option.some({ output: StoredStepOutput.make(ref), gzip: body });
    });

    return StepOutputStore.of({
      write: Effect.fn("StepOutputStore.write")(
        function* (context, outputs) {
          yield* Effect.annotateCurrentSpan({ attemptId: context.attemptId, runId: context.runId });
          const now = yield* DateTime.now;
          const createdAt = DateTime.formatIso(now);
          for (const output of outputs) {
            const body = yield* encodeContent(output.content).pipe(Effect.flatMap(compress));
            yield* sql`INSERT INTO usine_step_outputs ${sql.insert({
              attempt_id: context.attemptId,
              run_id: context.runId,
              step_name: context.stepName,
              name: output.name,
              type: output.type,
              repository: context.repository,
              item_key: context.itemKey,
              commit: Option.getOrNull(output.commit),
              size: output.size,
              sha256: output.sha256,
              body,
              created_at: createdAt,
            })} ON CONFLICT(attempt_id, name) DO UPDATE SET
          run_id = excluded.run_id, step_name = excluded.step_name, type = excluded.type,
          repository = excluded.repository, item_key = excluded.item_key,
          "commit" = excluded."commit", size = excluded.size, sha256 = excluded.sha256, body = excluded.body,
          pruned_at = NULL`;
          }
          yield* Effect.logInfo("Stored step outputs", {
            attemptId: context.attemptId,
            outputs: outputs.length,
          });
        },
        Effect.mapError(failure("write step outputs")),
      ),
      list: Effect.fn("StepOutputStore.list")(
        function* (itemKey, type) {
          yield* Effect.annotateCurrentSpan({ itemKey });
          const typeFilter = Option.match(type, {
            onNone: () => sql``,
            onSome: (value) => sql`AND o.type = ${value}`,
          });
          const rows = yield* sql`SELECT ${sql.literal(fields)}
            FROM usine_step_outputs o ${sql.literal(succeeded)}
            WHERE o.item_key = ${itemKey} ${typeFilter}
            ORDER BY o.attempt_id, o.name`;
          return (yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct(RefFields)))(
            rows,
          )).map((row) => StoredStepOutput.make(row));
        },
        Effect.mapError(failure("list step outputs")),
      ),
      read: Effect.fn("StepOutputStore.read")(
        function* (attemptId, name) {
          yield* Effect.annotateCurrentSpan({ attemptId, name });
          const stored = yield* readStored(attemptId, name);
          if (Option.isNone(stored)) return Option.none();
          const content = yield* decompress(stored.value.gzip).pipe(Effect.flatMap(decodeContent));
          return Option.some(StepOutput.make({ ...stored.value.output, content }));
        },
        Effect.catchTag("StepOutputPrunedError", Effect.fail, (cause) =>
          cause.pipe(failure("read step output"), Effect.fail),
        ),
      ),
      readCompressed: Effect.fn("StepOutputStore.readCompressed")(
        function* (attemptId, name) {
          yield* Effect.annotateCurrentSpan({ attemptId, name });
          return yield* readStored(attemptId, name);
        },
        Effect.catchTag("StepOutputPrunedError", Effect.fail, (cause) =>
          cause.pipe(failure("read compressed step output"), Effect.fail),
        ),
      ),
      prune: Effect.fn("StepOutputStore.prune")(
        function* (closedBefore) {
          const cutoff = DateTime.formatIso(closedBefore);
          yield* Effect.annotateCurrentSpan({ closedBefore: cutoff });
          const now = yield* DateTime.now;
          const prunedAt = DateTime.formatIso(now);
          const pruned =
            yield* sql`UPDATE usine_step_outputs AS o SET body = X'', pruned_at = ${prunedAt}
            WHERE o.pruned_at IS NULL AND o.item_key IN (
              SELECT p.item_key FROM usine_item_projections p
              WHERE julianday(p.settled_at) < julianday(${cutoff})
            )
            RETURNING attempt_id`;
          yield* (pruned.length > 0 ? Effect.logInfo : Effect.logDebug)(
            "Pruned step output bodies of closed items",
            {
              closedBefore: cutoff,
              pruned: pruned.length,
            },
          );
          return pruned.length;
        },
        Effect.mapError(failure("prune step outputs")),
      ),
    });
  }),
);
