import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, it } from "@effect/vitest";
import { ChildSessionCount } from "@usine/core/agent/session";
import { AttemptId } from "@usine/core/attempt";
import { Effect, Fiber, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { AttemptRuntime, StoredRequest } from "../src/attempt-runtime.ts";
import {
  AttemptJournal,
  ChildProgress,
  Delegate,
  Delegation,
  EncodedDecision,
  EncodedEvent,
  EncodedState,
  JournalRevision,
  Transition,
} from "../src/coordinator/journal.ts";
import { sqliteAttemptJournalLayer } from "../src/coordinator/sqlite/store.ts";
import { layer as durableTestingLayer, StubChildren } from "../src/testing.ts";
import { attemptRequest, recordingSink } from "./support.ts";

const stored = (attemptId: string) => {
  const { spec, worker, cwd } = attemptRequest(attemptId);
  return StoredRequest.make({ spec, worker, cwd });
};

it.live("opens and runs a journaled Attempt whose request has the removed parent keys", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-journal-migration-",
    });
    const database = SqliteClient.layer({ filename: `${directory}/runtime.sqlite` });
    const journal = () =>
      Layer.fresh(sqliteAttemptJournalLayer.pipe(Layer.provide(database), Layer.orDie));
    const statement = (query: string) =>
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(query)).pipe(
        Effect.provide(database),
        Effect.orDie,
      );
    const attemptIds = ["migration/events", "migration/session"];

    yield* Effect.gen(function* () {
      const attempts = yield* AttemptJournal;
      for (const attemptId of attemptIds) yield* attempts.open(stored(attemptId));
    }).pipe(Effect.provide(journal()));
    // The rows as an orchestrator wrote them before `RunSpec.parent` became
    // `RunSpec.coordinator`, with that migration not yet applied.
    yield* statement(
      "UPDATE usine_attempt_coordination SET request = json_set(request, '$.spec.parent', CASE json_extract(request, '$.spec.attemptId') WHEN 'migration/events' THEN 'none' ELSE 'pi' END, '$.spec.parentModel', 'anthropic/claude-sonnet-4-6', '$.spec.parentEffort', 'medium')",
    );
    yield* statement(
      "DELETE FROM usine_attempt_journal_migrations WHERE name LIKE '%coordinator_kind'",
    );

    const reports = yield* Effect.gen(function* () {
      const runtime = yield* AttemptRuntime;
      const children = yield* StubChildren;
      return yield* Effect.forEach(attemptIds, (attemptId) =>
        Effect.gen(function* () {
          const execution = yield* Effect.forkChild(
            runtime.execute(attemptRequest(attemptId), recordingSink().sink),
          );
          // A row that fails to decode fails `execute` before any child starts.
          const child = yield* Effect.raceFirst(
            children.next,
            Fiber.join(execution).pipe(Effect.andThen(Effect.never)),
          );
          yield* child.reply(`Done: ${attemptId}`);
          const report = yield* Fiber.join(execution);
          const request = yield* runtime.request(AttemptId.make(attemptId));
          return { report: report.message, request: Option.isSome(request) };
        }),
      );
    }).pipe(Effect.provide(durableTestingLayer({ journal: journal() })));

    assert.deepStrictEqual(
      reports,
      attemptIds.map((attemptId) => ({ report: `Done: ${attemptId}`, request: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("restores delegation progress written before native receipts were recorded", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-journal-receipts-",
    });
    const database = SqliteClient.layer({ filename: `${directory}/runtime.sqlite` });
    const journal = () =>
      Layer.fresh(sqliteAttemptJournalLayer.pipe(Layer.provide(database), Layer.orDie));
    const request = stored("migration/receipts");
    const attemptId = request.spec.attemptId;
    const number = ChildSessionCount.make(1);
    yield* Effect.gen(function* () {
      const attempts = yield* AttemptJournal;
      yield* attempts.open(request);
      yield* attempts.transition(
        attemptId,
        JournalRevision.make(0),
        Transition.make({
          event: EncodedEvent.make({ _tag: "AttemptStarted" }),
          decision: EncodedDecision.make({ _tag: "Delegate" }),
          state: EncodedState.make({ after: "AttemptStarted" }),
          intents: [
            Delegate.make({ delegation: Delegation.make({ number, assignment: Option.none() }) }),
          ],
          outbound: [],
        }),
      );
      yield* attempts.startDelegation(attemptId, number);
    }).pipe(Effect.provide(journal()));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE usine_attempt_delegations SET progress = json_remove(progress, '$.receipts') WHERE attempt_id = ${attemptId}`;
    }).pipe(Effect.provide(database));

    const restored = yield* Effect.gen(function* () {
      const attempts = yield* AttemptJournal;
      return yield* attempts.startDelegation(attemptId, number);
    }).pipe(Effect.provide(journal()));
    assert.deepStrictEqual(
      restored.progress,
      ChildProgress.make({ ...ChildProgress.empty(), receipts: Option.none() }),
    );
    assert.deepStrictEqual(restored.progress.receipts, Option.none());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reads a delegation's progress stored before launches were recorded as launched", () =>
  Effect.gen(function* () {
    const codec = Schema.toCodecJson(ChildProgress);
    const encoded = yield* Schema.encodeEffect(codec)(ChildProgress.empty()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))),
    );
    assert.property(encoded, "launched");
    const older = Object.fromEntries(Object.entries(encoded).filter(([key]) => key !== "launched"));
    const progress = yield* Schema.decodeEffect(codec)(older);

    assert.isFalse(ChildProgress.empty().launched);
    assert.isTrue(progress.launched);
  }),
);
