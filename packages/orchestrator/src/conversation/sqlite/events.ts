import { jsonKey } from "@usine/core/json-key";
import { EnginePersistenceError } from "@usine/engine/engine";
import { DateTime, Effect, Layer, Schema } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { EventJournal, MatchRecord } from "../events/events.ts";
import { effectMarks, originOf, resolving } from "../events/origin.ts";

const encoded = Schema.fromJsonString(MatchRecord);
const records = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ key: Schema.String, value: encoded, suppressed: Schema.BooleanFromBit }),
  ),
);
const total = Schema.decodeUnknownEffect(Schema.Struct({ total: Schema.Int }));
const failure = (operation: string) => (cause: unknown) =>
  EnginePersistenceError.make({ operation, cause });
const dayOf = (at: DateTime.Utc) => DateTime.formatIso(at).slice(0, 10);

/** The migration ledger of `sqliteEventJournalLayer`. */
export const eventJournalLedger = {
  table: "usine_supervisor_event_migrations",
  migrations: ["0001_matches"],
} as const;

/** Uses the conversation store's connection so that charging a turn and posting it commit together. */
export const sqliteEventJournalLayer = Layer.effect(
  EventJournal,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Migrator.make({})({
      table: eventJournalLedger.table,
      loader: Migrator.fromRecord({
        "0001_matches": Effect.gen(function* () {
          yield* sql`CREATE TABLE usine_supervisor_matches (key TEXT PRIMARY KEY, value TEXT NOT NULL, turn TEXT, day TEXT, discarded INTEGER NOT NULL DEFAULT 0)`;
          yield* sql`CREATE INDEX usine_supervisor_pending ON usine_supervisor_matches (turn, discarded)`;
          yield* sql`CREATE INDEX usine_supervisor_day ON usine_supervisor_matches (day,turn)`;
          yield* sql`CREATE INDEX usine_supervisor_cycles ON usine_supervisor_matches (json_extract(value,'$.rule'),json_extract(value,'$.item'),json_extract(value,'$.generation'))`;
          yield* sql`CREATE TABLE usine_supervisor_effects (request TEXT NOT NULL, origin TEXT NOT NULL, through INTEGER, snapshot_after INTEGER, PRIMARY KEY(request,origin))`;
          yield* sql`CREATE INDEX usine_supervisor_origin ON usine_supervisor_effects (origin, through)`;
          yield* sql`CREATE INDEX usine_supervisor_snapshot ON usine_supervisor_effects (snapshot_after)`;
        }),
      } satisfies Record<
        (typeof eventJournalLedger.migrations)[number],
        Effect.Effect<unknown, unknown, unknown>
      >),
    });
    const countAt = (day: string) =>
      sql`SELECT count(DISTINCT turn) AS total FROM usine_supervisor_matches WHERE day=${day}`.pipe(
        Effect.flatMap(([row]) => total(row)),
        Effect.map(({ total }) => total),
      );
    const pending =
      sql`SELECT 1 FROM usine_supervisor_matches WHERE turn IS NULL AND discarded=0 LIMIT 1`.pipe(
        Effect.mapBoth({
          onSuccess: (rows) => rows.length > 0,
          onFailure: failure("read pending supervisor events"),
        }),
      );
    return EventJournal.of({
      pending,
      count: DateTime.now.pipe(
        Effect.map(dayOf),
        Effect.flatMap(countAt),
        Effect.mapError(failure("count daily supervisor turns")),
      ),
      awaitingSnapshot:
        sql`SELECT 1 FROM usine_supervisor_effects WHERE snapshot_after IS NOT NULL LIMIT 1`.pipe(
          Effect.mapBoth({
            onSuccess: (rows) => rows.length > 0,
            onFailure: failure("check pending supervisor effects"),
          }),
        ),
      observedChecks: Effect.fn("SupervisorEvents.observedChecks")(
        function* (origin, changedAt) {
          yield* Effect.annotateCurrentSpan({ origin });
          const closed =
            yield* sql`UPDATE usine_supervisor_effects SET through=${DateTime.toEpochMillis(changedAt)}
            WHERE origin=${origin} AND through IS NULL RETURNING request`;
          if (closed.length > 0)
            yield* Effect.logInfo("Closed supervisor workflow effects after checks settled", {
              origin,
              changedAt,
              requests: closed.length,
            });
        },
        Effect.mapError(failure("close supervisor workflow effects")),
      ),
      observedNeeds: Effect.fn("SupervisorEvents.observedNeeds")(
        function* (started, openRuns) {
          const open = openRuns.map((id) => originOf({ kind: "run", id }));
          yield* Effect.annotateCurrentSpan({ openRuns: open.length });
          const at = yield* DateTime.now;
          yield* sql`UPDATE usine_supervisor_effects SET through=${DateTime.toEpochMillis(at)}, snapshot_after=NULL
          WHERE snapshot_after<=${DateTime.toEpochMillis(started)}
          AND origin NOT IN (SELECT value FROM json_each(${jsonKey(open)}))`;
        },
        Effect.mapError(failure("close supervisor effects after a needs snapshot")),
      ),
      effect: Effect.fn("SupervisorEvents.effect")(
        function* (request) {
          const { id, call, state } = request;
          if (state._tag === "Denied" || state._tag === "Waiting") return;
          yield* Effect.annotateCurrentSpan({
            operation: call.operation,
            request: id,
            state: state._tag,
          });
          yield* sql`DELETE FROM usine_supervisor_effects WHERE request=${id}`;
          for (const { origin, through, snapshotAfter } of effectMarks(request))
            yield* sql`INSERT INTO usine_supervisor_effects (request,origin,through,snapshot_after)
              VALUES (${id},${origin},${through},${snapshotAfter})`;
        },
        Effect.mapError(failure("record supervisor effect")),
      ),
      record: Effect.fn("SupervisorEvents.record")(
        function* (key, match) {
          yield* Effect.annotateCurrentSpan({ rule: match.rule, item: match.item });
          const value = yield* Schema.encodeEffect(encoded)(match);
          const saved =
            yield* sql`INSERT OR IGNORE INTO usine_supervisor_matches (key,value) VALUES (${key},${value}) RETURNING key`;
          if (saved.length > 0)
            yield* Effect.logInfo("Recorded a supervisor match", {
              rule: match.rule,
              item: match.item,
            });
        },
        Effect.mapError(failure("record supervisor event")),
      ),
      transaction: (work) =>
        work.pipe(
          sql.withTransaction,
          Effect.provideService(SqlClient.BeginTransaction, "BEGIN IMMEDIATE"),
          Effect.mapError((error) =>
            error._tag === "SqlError" ? failure("queue supervisor event turns")(error) : error,
          ),
        ),
      resolving: sql`SELECT 1 FROM usine_supervisor_effects WHERE origin=${resolving} LIMIT 1`.pipe(
        Effect.mapBoth({
          onSuccess: (rows) => rows.length > 0,
          onFailure: failure("check unresolved supervisor calls"),
        }),
      ),
      matches: sql`SELECT key,value, EXISTS (SELECT 1 FROM usine_supervisor_effects
        WHERE origin IN (json_extract(value,'$.origin'),json_extract(value,'$.related')) AND (through IS NULL OR through>=json_extract(value,'$.changedAt'))) AS suppressed
        FROM usine_supervisor_matches WHERE turn IS NULL AND discarded=0 ORDER BY rowid`.pipe(
        Effect.flatMap(records),
        Effect.mapError(failure("select supervisor matches")),
      ),
      cycles: Effect.fn("SupervisorEvents.cycles")(
        function* ({ rule, item, generation }) {
          yield* Effect.annotateCurrentSpan({ rule, item, generation });
          const [row] =
            yield* sql`SELECT count(DISTINCT turn) AS total FROM usine_supervisor_matches
          WHERE json_extract(value,'$.rule')=${rule} AND json_extract(value,'$.item')=${item}
          AND json_extract(value,'$.generation')=${generation}`;
          return (yield* total(row)).total;
        },
        Effect.mapError(failure("count supervisor cycles")),
      ),
      busy: Effect.fn("SupervisorEvents.busy")(
        function* (conversation) {
          yield* Effect.annotateCurrentSpan({ conversation });
          const rows =
            yield* sql`SELECT 1 FROM usine_conversation_turns AS t JOIN usine_supervisor_matches AS m ON m.turn=t.id
          WHERE t.conversation_id=${conversation} AND t.state IN ('Queued','Running') LIMIT 1`;
          return rows.length > 0;
        },
        Effect.mapError(failure("check active supervisor turns")),
      ),
      discard: (key) =>
        sql`UPDATE usine_supervisor_matches SET discarded=1 WHERE key=${key}`.pipe(
          Effect.asVoid,
          Effect.mapError(failure("discard supervisor match")),
        ),
      charge: (key, turn, at) =>
        sql`UPDATE usine_supervisor_matches SET turn=${turn}, day=${dayOf(at)} WHERE key=${key}`.pipe(
          Effect.asVoid,
          Effect.mapError(failure("charge supervisor turn")),
        ),
    });
  }),
);
