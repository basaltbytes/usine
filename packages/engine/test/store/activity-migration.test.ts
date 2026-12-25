import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { ActivitySequence } from "@usine/core/activity";
import { BillingPools } from "@usine/core/agent/pool";
import { AgentFailure } from "@usine/core/attempt/failure";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey, PullRequestNumber } from "@usine/core/item";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, FileSystem, Layer, Option, Result, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { sqliteTempDirectory } from "../../../../tooling/test/sqlite.mts";
import {
  type ActivityDraft,
  ActivityLog,
  type ActivityQuery,
  movedOnceKey,
} from "../../src/activity/activity.ts";
import { BoardMoveRecord, BoardMoves } from "../../src/board-moves/board-moves.ts";
import { localSqliteLayer } from "../../src/database/local-sqlite.ts";
import { type AttemptResult, RejectedCompletion } from "../../src/engine/lifecycle.ts";
import { Submission } from "../../src/engine/submission.ts";
import {
  PullRequestMergeRecord,
  PullRequestMerges,
} from "../../src/pull-request-merges/pull-request-merges.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "./fixtures.ts";

const everything: ActivityQuery = {
  cursor: { _tag: "After", sequence: ActivitySequence.make(0) },
  limit: 100,
  scope: { _tag: "Instance" },
  categories: Option.none(),
  project: Option.none(),
  itemKey: Option.none(),
  run: Option.none(),
  failed: Option.none(),
};

it.live("fills the log of an upgraded store with what live writes would have logged", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-activity-upgrade-",
    });
    const directory = InstanceDirectory.make(folder);
    const open = () =>
      Layer.fresh(
        Layer.mergeAll(
          ActivityLog.layer,
          BoardMoves.layer,
          PullRequestMerges.layer,
          RunStore.layer,
        ).pipe(
          Layer.provideMerge(localSqliteLayer(directory)),
          Layer.provide(Layer.succeed(BillingPools)([])),
        ),
      );
    const now = yield* DateTime.now;
    const ago = (hours: number) => DateTime.subtract(now, { hours });
    const member = OperatorLogin.make("octocat");
    const submission = (name: string, openedAt: DateTime.Utc) =>
      Submission.make({
        ...lifecycleSubmission,
        event: Event.make({
          id: EventId.make(name),
          dedupKey: DedupKey.make(name),
          payload: {},
          receivedAt: openedAt,
        }),
        itemKey: ItemKey.make(`item-${name}`),
      });
    const finish = Effect.fn("finish")(function* (runId: RunId, result: AttemptResult) {
      const store = yield* RunStore;
      const started = yield* store.beginAttempt(
        runId,
        WorkerName.make("local"),
        "local",
        Option.none(),
      );
      assert(started._tag === "AttemptStarted");
      const { attempt } = started.execution;
      yield* store.finishAttempt(attempt, result, "UnlessUnmatched", noGreenLabels);
      // Entries are compared in order, and two closings in one millisecond have none.
      yield* Effect.sleep("2 millis");
      return attempt.id;
    });
    const failure = AgentFailure.make({ message: "No outcome" });
    const outcome = OutcomeName.make("done");
    const { repository } = lifecycleSubmission;
    const move = BoardMoveRecord.make({
      repository,
      itemKey: ItemKey.make("moved"),
      at: ago(5),
      fromLane: "Ready",
      toLane: "Doing",
      added: ["doing"],
      removed: [],
    });
    const moved: ActivityDraft = {
      event: { type: "item.moved", details: { fromLane: "Ready", toLane: "Doing" } },
      at: move.at,
      actor: Option.none(),
      repository: Option.some(repository),
      itemKey: Option.some(move.itemKey),
      run: Option.none(),
      loop: Option.none(),
      onceKey: movedOnceKey(move.itemKey, move.at),
    };

    const live = yield* Effect.gen(function* () {
      const store = yield* RunStore;
      const log = yield* ActivityLog;
      const expired = RunId.make("expired");
      yield* store.recordAndClaim(submission("expired", ago(24 * 100)), expired);
      const picked = RunId.make("picked");
      yield* store.recordAndClaim(submission("picked", ago(9)), picked);
      const canceled = RunId.make("canceled");
      const waiting = Submission.make({ ...submission("canceled", ago(8)), approval: "required" });
      yield* store.recordAndClaim(waiting, canceled);
      yield* store.parkForApproval(canceled);
      yield* store.approve(
        canceled,
        Event.make({
          id: EventId.make("approval"),
          dedupKey: DedupKey.make("approval"),
          payload: {},
          receivedAt: ago(7),
        }),
        ApprovalSource.make({ channel: "ui", approver: Option.some(member) }),
      );
      const failed = RunId.make("failed");
      yield* store.recordAndClaim(submission("failed", ago(6)), failed);
      const moves = yield* BoardMoves;
      yield* moves.record(move);
      // Two moves of an item in one millisecond have one key, so the upgrade keeps one of them.
      yield* moves.record(move);
      // The board's service logs a move once GitHub accepted it.
      yield* log.append(moved);
      yield* (yield* PullRequestMerges).record(
        PullRequestMergeRecord.make({
          repository,
          itemKey: ItemKey.make("merged"),
          pullRequest: PullRequestNumber.make(42),
          head: CommitSha.make("a".repeat(40)),
          commit: CommitSha.make("b".repeat(40)),
          method: "squash",
          mergedBy: member,
          mergedAt: ago(4),
        }),
      );
      const result = StepResult.make({ message: "Done", facts: [] });
      const attemptId = yield* finish(
        picked,
        Result.fail(new RejectedCompletion({ failure, result, outcomes: [outcome] })),
      );
      yield* store.pickOutcome(
        picked,
        attemptId,
        outcome,
        Option.some(member),
        LoopOutcome.make({ when: "The work is done", add: [], remove: [] }),
      );
      yield* Effect.sleep("2 millis");
      yield* store.cancel(canceled).pipe(Effect.provideService(ActingMember, Option.some(member)));
      yield* Effect.sleep("2 millis");
      yield* finish(failed, Result.fail(failure));
      const { entries } = yield* log.page(everything);

      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE usine_activity`;
      for (const column of ["moved_by", "writer_json", "answer_json"])
        yield* sql`ALTER TABLE usine_board_moves DROP COLUMN ${sql(column)}`;
      yield* sql`DELETE FROM usine_migrations WHERE name LIKE '%_activity_log'`;
      return entries;
    }).pipe(Effect.provide(open()), Effect.scoped);

    yield* Effect.gen(function* () {
      const log = yield* ActivityLog;
      // The read of the labels can report the move again after the upgrade.
      yield* log.append(moved);
      const { entries } = yield* log.page(everything);
      const facts = (entry: (typeof entries)[number]) => Struct.omit(entry, ["sequence"]);
      // The store keeps only the last closing of a run, and events older than 90 days stay out.
      const expected = live.filter(
        ({ event, run }) =>
          !Option.contains(run, RunId.make("expired")) &&
          !(
            Option.contains(run, RunId.make("picked")) &&
            event.type === "run.closed" &&
            event.details.state === "Failed"
          ),
      );
      assert.strictEqual(expected.length, 11);
      assert.deepStrictEqual(entries.map(facts), expected.map(facts));
    }).pipe(Effect.provide(open()), Effect.scoped);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeCrypto.layer])),
);
