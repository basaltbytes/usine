import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effort, effortOptions, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { InstanceDirectory } from "@usine/core/instance";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";

import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { Submission } from "../../src/engine/submission.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, withRunStore } from "./support.ts";

describe("run store", () => {
  it.live(
    "fails with a persistence error, not a defect, when the runtime store can't be opened",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: sqliteTempDirectory(),
          prefix: "usine-unopenable-store-",
        });
        // SQLite can't open a directory as a database file.
        yield* fs.makeDirectory(`${directory}/.usine/runtime.sqlite`, { recursive: true });
        const failure = yield* Layer.build(
          localSqliteLayer(InstanceDirectory.make(directory)),
        ).pipe(Effect.scoped, Effect.flip);
        assert.strictEqual(failure._tag, "EnginePersistenceError");
        assert.strictEqual(failure.operation, "open local database");
      }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer])),
  );

  it.live("reads back the effect and outcome instructions that the trigger Event recorded", () =>
    withRunStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const runId = RunId.make("outcome-instructions");
        const outcomeInstructions = "End your final report with one outcome: passed or findings.";
        yield* store.recordAndClaim(
          Submission.make({
            ...lifecycleSubmission,
            effectInstructions: Option.some("\n\nPlugin instructions."),
            outcomeInstructions: Option.some(outcomeInstructions),
            task: AttemptTask.make(
              `Review the change.\n\nPlugin instructions.\n\n${outcomeInstructions}`,
            ),
          }),
          runId,
        );

        const recorded = yield* store.submission(runId);

        assert.deepStrictEqual(
          recorded.effectInstructions,
          Option.some("\n\nPlugin instructions."),
        );
        assert.deepStrictEqual(recorded.outcomeInstructions, Option.some(outcomeInstructions));
      }),
    ),
  );

  it.live("reads back the lane that the trigger Event recorded, and none from an older row", () =>
    withRunStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const sql = yield* SqlClient.SqlClient;
        const runId = RunId.make("event-lane");
        const submitted = Submission.make({ ...lifecycleSubmission, lane: Option.some("Ready") });
        yield* store.recordAndClaim(submitted, runId);

        assert.deepStrictEqual((yield* store.submission(runId)).lane, Option.some("Ready"));
        assert.deepStrictEqual((yield* store.snapshot(runId)).lane, Option.some("Ready"));

        // Versions before lanes were stored left the column null.
        yield* sql`UPDATE usine_trigger_events SET lane = NULL WHERE event_id = ${submitted.event.id}`;

        assert.deepStrictEqual((yield* store.submission(runId)).lane, Option.none());
        assert.deepStrictEqual((yield* store.snapshot(runId)).lane, Option.none());
      }),
    ),
  );

  it.live("reads the parent model of an attempt row that an earlier version stored", () =>
    withRunStore(
      Effect.gen(function* () {
        const store = yield* RunStore;
        const sql = yield* SqlClient.SqlClient;
        const runId = RunId.make("parent-model-row");
        yield* store.recordAndClaim(lifecycleSubmission, runId);
        const started = yield* store.beginAttempt(
          runId,
          WorkerName.make("local"),
          "local",
          Option.none(),
        );
        assert(started._tag === "AttemptStarted");
        const attemptId = started.execution.attempt.id;
        // Versions with a Pi parent wrote its model to the row when the attempt's `Started` arrived.
        yield* sql`UPDATE usine_attempts SET parent_model = 'anthropic/claude-sonnet-4-6' WHERE attempt_id = ${attemptId}`;
        const snapshot = yield* store.snapshot(runId);

        assert.deepStrictEqual(
          snapshot.attempts.map(({ parentModel }) => parentModel),
          [Option.some(ModelId.make("anthropic/claude-sonnet-4-6"))],
        );
      }),
    ),
  );

  // Catches a store that still writes the key of earlier versions, a start that can't read their
  // runs, or one that shows them without effort.
  it.live(
    "writes the options of a brain, and reads the effort that an earlier version stored",
    () =>
      withRunStore(
        Effect.gen(function* () {
          const store = yield* RunStore;
          const sql = yield* SqlClient.SqlClient;
          const runId = RunId.make("effort-rows");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const started = yield* store.beginAttempt(
            runId,
            WorkerName.make("local"),
            "local",
            Option.none(),
          );
          assert(started._tag === "AttemptStarted");
          const before = yield* store.snapshot(runId);
          const written = yield* sql`
          SELECT json_extract(brain_json, '$.options.effort') AS effort FROM usine_attempts
          UNION ALL
          SELECT json_extract(agent_json, '$.brain.options.effort') FROM usine_runs
          UNION ALL
          SELECT json_extract(agent_json, '$.brain.options.effort') FROM usine_trigger_events
        `;
          assert.deepStrictEqual(
            written.map(({ effort }) => effort),
            ["high", "high", "high"],
          );
          const earlier = `{"harness":"claude","model":"claude-sonnet-4-6","effort":"high"}`;
          yield* sql`UPDATE usine_attempts SET brain_json = ${earlier}`;
          yield* sql`UPDATE usine_runs SET agent_json = json_set(agent_json, '$.brain', json(${earlier}))`;
          yield* sql`UPDATE usine_trigger_events SET agent_json = json_set(agent_json, '$.brain', json(${earlier}))`;

          const snapshot = yield* store.snapshot(runId);
          assert.deepStrictEqual(snapshot, before);
          assert.deepStrictEqual(
            snapshot.attempts.map(({ brain }) => brain.options),
            [effortOptions(Effort.make("high"))],
          );
          const submitted = yield* store.submission(runId);
          assert.deepStrictEqual(submitted.agent, lifecycleSubmission.agent);
        }),
      ),
  );
});
