import { fileURLToPath } from "node:url";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import { RunId } from "@usine/core/run";
import { ApprovalDecision, ApprovalLabel } from "@usine/core/run/approval";
import * as SQLiteDrizzle from "drizzle-orm/effect-sqlite-node";
import { migrate } from "drizzle-orm/effect-sqlite-node/migrator";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { RunDatabase } from "../../src/database/database.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { Submission } from "../../src/engine/submission.ts";
import { RunStore } from "../../src/store/store.ts";
import { undeclaredPools } from "../support.ts";
import { lifecycleSubmission, testAgent } from "./support.ts";

const decision = ApprovalDecision.make({
  required: true,
  basis: "condition",
  condition: 'item.labelEvents["ready"].actor.type != "User"',
  error: null,
  askLabel: "ready",
  labels: [ApprovalLabel.make({ label: "ready", actor: "usine-supervisor", actorType: "Bot" })],
});

// Catches an upgrade that fails on a run with the old sentence, or that reads it as a decision.
it.live("opens a run saved with an approval sentence, and saves decisions after the upgrade", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const instancePath = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-approval-decision-upgrade-",
    });
    const directory = InstanceDirectory.make(instancePath);
    const historical = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-approval-decision-migrations-",
    });
    const source = fileURLToPath(new URL("../../drizzle", import.meta.url));
    for (const name of yield* fs.readDirectory(source)) {
      if (name >= "20261227152606_approval_decision") continue;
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
    const oldRun = RunId.make("run-with-sentence");
    const { event, itemKey, loop, repository, revision, step, task } = lifecycleSubmission;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const encodedAgent = yield* Schema.encodeEffect(Agent)(testAgent);
        const agent = jsonKey(encodedAgent);
        yield* sql`INSERT INTO usine_events (event_id, dedup_key, payload_json, received_at)
          VALUES (${event.id}, ${event.dedupKey}, '{}', '2026-12-01T00:00:00.000Z')`;
        yield* sql`INSERT INTO usine_trigger_events (event_id, item_key, loop_name, step_name, approval, approval_reason, repository, revision, task, agent_json)
          VALUES (${event.id}, ${itemKey}, ${loop}, ${step}, 'required', 'Approval required: the loop requires approval', ${repository}, ${revision}, ${task}, ${agent})`;
        yield* sql`INSERT INTO usine_runs (run_id, event_id, loop_name, state_json, opened_at, repository, revision, task, agent_json)
          VALUES (${oldRun}, ${event.id}, ${loop}, '{"_tag":"Waiting"}', '2026-12-01T00:00:00.000Z', ${repository}, ${revision}, ${task}, ${agent})`;
        yield* sql`INSERT INTO usine_steps (run_id, step_name) VALUES (${oldRun}, ${step})`;
      }).pipe(Effect.provide(previousDatabase)),
    );
    yield* Effect.gen(function* () {
      const store = yield* RunStore;
      const upgraded = yield* store.snapshot(oldRun);
      assert.strictEqual(upgraded.run.state._tag, "Waiting");
      assert.deepStrictEqual(upgraded.approvalDecision, Option.none());

      const newRun = RunId.make("run-with-decision");
      yield* store.recordAndClaim(
        Submission.make({
          ...lifecycleSubmission,
          event: Event.make({
            ...event,
            id: EventId.make("event-with-decision"),
            dedupKey: DedupKey.make("event-with-decision"),
          }),
          itemKey: ItemKey.make("github:basaltbytes/usine:9999"),
          approval: "required",
          approvalDecision: Option.some(decision),
        }),
        newRun,
      );
      const saved = yield* store.snapshot(newRun);
      assert.deepStrictEqual(saved.approvalDecision, Option.some(decision));
    }).pipe(
      Effect.provide(
        RunStore.layer.pipe(
          Layer.provideMerge(localSqliteLayer(directory)),
          Layer.provide(undeclaredPools),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
