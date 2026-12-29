import { jsonKey } from "@usine/core/json-key";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { BillingPools, type PoolDescriptor } from "@usine/core/agent/pool";
import { InstanceDirectory } from "@usine/core/instance";
import { PullRequestSize } from "@usine/core/pull-request";
import { DateTime, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import { ActivityLog } from "../../src/activity/activity.ts";
import { AttentionAcknowledgements } from "../../src/attention/attention.ts";
import { BoardMoves } from "../../src/board-moves/board-moves.ts";
import { PullRequestMerges } from "../../src/pull-request-merges/pull-request-merges.ts";
import { CursorStore } from "../../src/cursor/cursor.ts";
import { CycleBudgets, PullRequestSizes } from "../../src/cycle-budget/cycle-budget.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { EnginePersistenceError } from "../../src/engine/error.ts";
import {
  ItemProjectionReader,
  ItemProjectionWriter,
} from "../../src/item-projection/item-projection.ts";
import { LoopControl } from "../../src/loop-control/loop-control.ts";
import { EffectApplications } from "../../src/effects/effects.ts";
import { LoopSubscriptions } from "../../src/loop-subscriptions/loop-subscriptions.ts";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "../../src/repository-label-projection/repository-label-projection.ts";
import { RunReader } from "../../src/run-reader/run-reader.ts";
import { RunStore } from "../../src/store/store.ts";
import { SeedLabelChange, WriteFailures, type PersistenceAdapter } from "./adapter.ts";

const persistence = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError((cause) =>
      EnginePersistenceError.make({ operation: "inject test write failure", cause }),
    ),
  );
const seedLabelChange = Layer.effect(
  SeedLabelChange,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return SeedLabelChange.of((change) => {
      const at = DateTime.formatIso(change.at);
      const args = jsonKey({ add: change.added, remove: change.removed });
      const endedAt = change.state === "applying" ? null : at;
      return sql`INSERT INTO usine_effect_applications
      (application_key,run_id,attempt_id,loop_name,repository,effect,origin,target_key,moment,args_json,state,failure,started_at,ended_at)
      VALUES (hex(randomblob(16)), ${change.runId}, ${change.attemptId}, ${change.loop}, ${change.repository},
        'github.labels','driver',${change.itemKey},${change.moment},${args},${change.state},${Option.getOrNull(change.failure)},${at},${endedAt})`.pipe(
        persistence,
        Effect.asVoid,
      );
    });
  }),
);

const failures = Layer.effect(
  WriteFailures,
  Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient;
    return {
      rejectAttemptInsert:
        client`CREATE TRIGGER reject_attempt BEFORE INSERT ON usine_attempts BEGIN SELECT RAISE(ABORT, 'attempt insertion unavailable'); END`.pipe(
          persistence,
          Effect.as(client`DROP TRIGGER reject_attempt`.pipe(persistence, Effect.asVoid)),
        ),
      rejectMomentInsert:
        client`CREATE TRIGGER reject_moment BEFORE INSERT ON usine_effect_moments BEGIN SELECT RAISE(ABORT, 'moment insertion unavailable'); END`.pipe(
          persistence,
          Effect.as(client`DROP TRIGGER reject_moment`.pipe(persistence, Effect.asVoid)),
        ),
      rejectActivityInsert:
        client`CREATE TRIGGER reject_activity BEFORE INSERT ON usine_activity BEGIN SELECT RAISE(ABORT, 'activity insertion unavailable'); END`.pipe(
          persistence,
          Effect.as(client`DROP TRIGGER reject_activity`.pipe(persistence, Effect.asVoid)),
        ),
      rejectRunUpdate:
        client`CREATE TRIGGER reject_closing BEFORE UPDATE ON usine_runs BEGIN SELECT RAISE(ABORT, 'run update unavailable'); END`.pipe(
          persistence,
          Effect.as(client`DROP TRIGGER reject_closing`.pipe(persistence, Effect.asVoid)),
        ),
    };
  }),
);

const decodeSize = Schema.decodeUnknownOption(Schema.Struct({ size: PullRequestSize }));
const sizes = Layer.succeed(PullRequestSizes)({
  read: ({ payload }) => Option.map(decodeSize(payload), ({ size }) => size),
});

export const sqliteAdapter: PersistenceAdapter = {
  name: "sqlite",
  fixture: Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-contract-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
    const openDeclaring = (pools: ReadonlyArray<PoolDescriptor>) =>
      Layer.fresh(
        Layer.mergeAll(
          ActivityLog.layer,
          AttentionAcknowledgements.layer,
          BoardMoves.layer,
          PullRequestMerges.layer,
          CursorStore.layer,
          CycleBudgets.layer,
          ItemProjectionReader.layer,
          ItemProjectionWriter.layer,
          LoopControl.layer,
          EffectApplications.layer,
          LoopSubscriptions.layer,
          RepositoryLabelProjectionReader.layer,
          RepositoryLabelProjectionWriter.layer,
          RunReader.layer,
          RunStore.layer,
          seedLabelChange,
          failures,
        ).pipe(
          Layer.provide([localSqliteLayer(directory), Layer.succeed(BillingPools)(pools), sizes]),
          Layer.provide([NodeServices.layer, NodeCrypto.layer]),
        ),
      );
    return { open: openDeclaring([]), openDeclaring };
  }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    Effect.mapError((cause) =>
      EnginePersistenceError.make({ operation: "prepare persistence contract fixture", cause }),
    ),
  ),
};
