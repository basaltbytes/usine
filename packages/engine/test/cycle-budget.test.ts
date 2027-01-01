import { PluginName } from "@usine/core/plugin";
import { jsonKey } from "@usine/core/json-key";
import { sqliteTempDirectory } from "../../../tooling/test/sqlite.mts";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DatabaseSync } from "node:sqlite";
// Synchronous Node path callbacks retain the host platform’s path semantics.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Agent, AgentName, AgentPersona } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { AttemptTask } from "@usine/core/attempt";
import { InfraFailure } from "@usine/core/attempt/failure";
import { CycleBudgetAsk, CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { Event, EventId, DedupKey } from "@usine/core/event";
import { InstanceDirectory } from "@usine/core/instance";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepName } from "@usine/core/step";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { DateTime, Effect, FileSystem, Layer, Option, Result, Schema } from "effect";
import { CycleBudgets } from "../src/cycle-budget/cycle-budget.ts";
import { localSqliteLayer } from "../src/database/local-sqlite.ts";
import { Submission } from "../src/engine/submission.ts";
import { RunStore } from "../src/store/store.ts";
import { undeclaredPools } from "./support.ts";
import { noGreenLabels } from "./store/fixtures.ts";

const agent = Agent.make({
  name: AgentName.make("reviewer"),
  persona: AgentPersona.make("Review the PR."),
  brain: BrainSpec.make({
    harness: Harness.make("codex"),
    model: ModelId.make("test-model"),
    options: { effort: Effort.make("high") },
  }),
});
const worker = WorkerName.make("test-worker");
const success = Result.succeed(StepResult.make({ message: "Round complete", facts: [] }));
const event = (key: string) =>
  Event.make({
    id: EventId.make(key),
    dedupKey: DedupKey.make(key),
    receivedAt: DateTime.makeUnsafe("2026-09-05T00:00:00Z"),
    payload: { key },
  });
const submission = (loop: string, round: number, item = "pr-72") =>
  Submission.make({
    source: Option.some(PluginName.make("github")),
    event: event(`${item}/${loop}/${round}`),
    itemKey: ItemKey.make(item),
    loop: LoopName.make(loop),
    step: StepName.make("run"),
    approval: "none",
    repository: RepositoryName.make("basaltbytes/usine"),
    revision: RepositoryRevision.make(`commit-${round}`),
    task: AttemptTask.make("Work on this Item"),
    agent,
  });
const afterReset = (value: Submission) =>
  Submission.make({
    ...value,
    cycleGeneration: CycleGeneration.make(1),
    event: Event.make({
      ...value.event,
      id: EventId.make(`${value.event.id}/generation-1`),
      dedupKey: DedupKey.make(`${value.event.dedupKey}/generation-1`),
    }),
  });
const idFor = (value: Submission) => RunId.make(value.event.id);
const services = Layer.mergeAll(RunStore.layer, CycleBudgets.layer).pipe(
  Layer.provide(undeclaredPools),
);
const inDatabase = <A, E>(
  directory: InstanceDirectory,
  work: Effect.Effect<A, E, RunStore | CycleBudgets>,
) =>
  work.pipe(
    Effect.provide(services.pipe(Layer.provideMerge(localSqliteLayer(directory)))),
    Effect.scoped,
  );
const withDirectory = <A, E, R>(work: (directory: InstanceDirectory) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const currentDirectory = yield* fs.makeTempDirectoryScoped({
      directory: sqliteTempDirectory(),
      prefix: "usine-cycle-budget-",
    });
    const directory = InstanceDirectory.make(currentDirectory);
    return yield* work(directory);
  }).pipe(Effect.provide([NodeServices.layer, NodeCrypto.layer]));

/** Reads the rows of `usine_cycle_ask_closures`. */
const askClosures = (directory: InstanceDirectory) =>
  Effect.sync(() => {
    const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
    try {
      return database
        .prepare(
          "SELECT ask_id, item_key, reason, ask_json, closed_at FROM usine_cycle_ask_closures",
        )
        .all();
    } finally {
      database.close();
    }
  });

const complete = Effect.fn("test.completeCycleRun")(function* (value: Submission) {
  const store = yield* RunStore;
  const runId = idFor(value);
  const claim = yield* store.recordAndClaim(value, runId);
  assert.strictEqual(claim.result._tag, "Claimed");
  const started = yield* store.beginAttempt(runId, worker, "local", Option.none());
  assert(started._tag === "AttemptStarted");
  yield* store.finishAttempt(started.execution.attempt, success, "UnlessUnmatched", noGreenLabels);
});

describe("Item cycle budgets", () => {
  it.live("selects current-generation queued work even when a newer stale Event exists", () =>
    withDirectory((directory) =>
      inDatabase(
        directory,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const budgets = yield* CycleBudgets;
          for (let round = 1; round <= 3; round += 1) yield* complete(submission("review", round));
          const running = submission("fix", 1);
          yield* store.recordAndClaim(running, idFor(running));
          const started = yield* store.beginAttempt(idFor(running), worker, "local", Option.none());
          assert(started._tag === "AttemptStarted");
          const older = submission("fix", 2);
          const newer = Submission.make({
            ...submission("fix", 3),
            event: Event.make({
              ...event("newer-stale-event"),
              receivedAt: DateTime.makeUnsafe("2026-09-05T01:00:00Z"),
            }),
          });
          yield* store.recordAndClaim(older, idFor(older));
          yield* store.recordAndClaim(newer, idFor(newer));
          const blocked = yield* store.recordAndClaim(
            submission("review", 4),
            RunId.make("blocked"),
          );
          assert(blocked.result._tag === "CycleBlocked");
          yield* budgets.reset(blocked.result.ask.id, event("reset-ordering"));
          const queuedRun = yield* store.queuesAfter(idFor(running));
          assert.deepStrictEqual(queuedRun, []);
          const fresh = afterReset(older);
          yield* store.recordAndClaim(fresh, idFor(fresh));
          yield* store.finishAttempt(
            started.execution.attempt,
            success,
            "UnlessUnmatched",
            noGreenLabels,
          );
          const [eligible] = yield* store.queuesAfter(idFor(running));
          assert(eligible !== undefined);
          assert.strictEqual(eligible.queued.submission.event.id, fresh.event.id);
          const claimedRun = yield* store.claimQueued(
            eligible.queued.submission,
            idFor(eligible.queued.submission),
          );
          assert(Option.isSome(claimedRun));
        }),
      ),
    ),
  );

  it.live(
    "applies the default limit to queued Item Events when upgrading an existing database",
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const legacy = (round: number) =>
            Submission.make({ ...submission("review", round), cycleLimit: Option.none() });
          const third = legacy(3);
          const json1 = jsonKey(["github", "basaltbytes/usine"]);
          const scheduled = Submission.make({
            ...submission("schedule", 1, json1),
            itemMode: Option.none(),
            cycleLimit: Option.none(),
          });
          yield* inDatabase(
            directory,
            Effect.gen(function* () {
              const store = yield* RunStore;
              yield* complete(legacy(1));
              yield* complete(legacy(2));
              yield* store.recordAndClaim(third, idFor(third));
              const started = yield* store.beginAttempt(
                idFor(third),
                worker,
                "local",
                Option.none(),
              );
              assert(started._tag === "AttemptStarted");
              yield* store.recordAndClaim(legacy(4), idFor(legacy(4)));
              yield* store.finishAttempt(
                started.execution.attempt,
                success,
                "UnlessUnmatched",
                noGreenLabels,
              );
              yield* store.recordAndClaim(scheduled, idFor(scheduled));
              const tick = yield* store.beginAttempt(
                idFor(scheduled),
                worker,
                "local",
                Option.none(),
              );
              assert(tick._tag === "AttemptStarted");
              const nextTick = Submission.make({ ...scheduled, event: event("legacy-next-tick") });
              yield* store.recordAndClaim(nextTick, idFor(nextTick));
              yield* store.finishAttempt(
                tick.execution.attempt,
                success,
                "UnlessUnmatched",
                noGreenLabels,
              );
            }),
          );
          // Rebuilds the schema from before cycle budgets around real Run history; the local
          // adapter applies the upgrade on its next startup.
          yield* Effect.sync(() => {
            const database = new DatabaseSync(join(directory, ".usine/runtime.sqlite"));
            try {
              database.exec(`
            PRAGMA foreign_keys = OFF;
            DROP TRIGGER usine_projection_cycle_budgets_insert;
            DROP TRIGGER usine_projection_cycle_budgets_update;
            DROP TRIGGER usine_projection_cycle_budgets_delete;
            DROP TABLE usine_cycle_resets;
            DROP TABLE usine_cycle_reservations;
            DROP TABLE usine_item_cycle_budgets;
            ALTER TABLE usine_trigger_events DROP COLUMN item_mode;
            ALTER TABLE usine_trigger_events DROP COLUMN cycle_limit;
            ALTER TABLE usine_trigger_events DROP COLUMN cycle_generation;
            ALTER TABLE usine_trigger_events DROP COLUMN ci_refund_json;
            DROP TABLE usine_run_issues;
            ALTER TABLE usine_item_projections DROP COLUMN stream;
            ALTER TABLE usine_item_projections DROP COLUMN settled_at;
            ALTER TABLE usine_item_projections RENAME COLUMN ordinal TO item_number;
            DELETE FROM usine_migrations WHERE name = '20261212000343_opaque_items';
            DELETE FROM usine_migrations WHERE name = '20260905150403_item_cycle_budgets';
            DELETE FROM usine_migrations WHERE name = '20261210202151_reset_ci_seen';
            DELETE FROM usine_migrations WHERE name = '20261212205057_cycle_refunds';
            DELETE FROM usine_migrations WHERE name = '20261213111813_item_mode';
          `);
            } finally {
              database.close();
            }
          });
          yield* inDatabase(
            directory,
            Effect.gen(function* () {
              const store = yield* RunStore;
              const [pending] = yield* store.queuesAfter(idFor(third));
              assert(pending !== undefined);
              assert.deepStrictEqual(
                pending.queued.submission.cycleLimit,
                Option.some(CycleLimit.make(3)),
              );
              const claimedRun = yield* store.claimQueued(
                pending.queued.submission,
                idFor(pending.queued.submission),
              );
              assert(Option.isNone(claimedRun));

              const [ask] = yield* (yield* CycleBudgets).asks;
              assert.strictEqual(ask?.completedCycles, 3);
              assert.strictEqual(ask?.counts[0].refunded, 0);
              const [tick] = yield* store.queuesAfter(idFor(scheduled));
              assert(tick !== undefined);
              assert.deepStrictEqual(tick.queued.submission.cycleLimit, Option.none());
              assert.deepStrictEqual(tick.queued.submission.itemMode, Option.none());
              assert.strictEqual(
                tick.queued.submission.itemKey,
                jsonKey(["schedule", "basaltbytes/usine"]),
              );
            }),
          );
        }),
      ),
  );

  it.live("supersedes pre-reset observations and admits only fresh-generation Events", () =>
    withDirectory((directory) =>
      inDatabase(
        directory,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const budgets = yield* CycleBudgets;
          for (let round = 1; round <= 3; round += 1) yield* complete(submission("review", round));
          const sibling = submission("fix", 1);
          yield* store.recordAndClaim(sibling, idFor(sibling));
          const running = yield* store.beginAttempt(idFor(sibling), worker, "local", Option.none());
          assert(running._tag === "AttemptStarted");
          const queued = submission("fix", 2);
          yield* store.recordAndClaim(queued, idFor(queued));
          const next = submission("review", 4);
          const blocked = yield* store.recordAndClaim(next, idFor(next));
          assert(blocked.result._tag === "CycleBlocked");
          yield* budgets.reset(blocked.result.ask.id, event("reset-with-sibling"));
          yield* store.finishAttempt(
            running.execution.attempt,
            success,
            "UnlessUnmatched",
            noGreenLabels,
          );
          const claimedRun = yield* store.claimQueued(queued, idFor(queued));
          assert(Option.isNone(claimedRun));
          // Even after the first polling page commits, an Item on a later page must
          // receive fresh evaluation before its old continuation is eligible.
          const reset = (yield* budgets.pendingResets)[0];
          assert(reset !== undefined);
          yield* budgets.acknowledgeReset(reset);
          const currentClaimedRun = yield* store.claimQueued(queued, idFor(queued));
          assert(Option.isNone(currentClaimedRun));

          assert.strictEqual(
            (yield* store.recordAndClaim(queued, idFor(queued))).result._tag,
            "Ignored",
          );
          const fresh = afterReset(queued);

          assert.strictEqual(
            (yield* store.recordAndClaim(fresh, idFor(fresh))).result._tag,
            "Claimed",
          );
        }),
      ),
    ),
  );

  it.live(
    "persists oscillation limits, blocks sibling Loops, and requires an Ask-bound reset",
    () =>
      withDirectory((directory) =>
        Effect.gen(function* () {
          const ask = yield* inDatabase(
            directory,
            Effect.gen(function* () {
              const store = yield* RunStore;
              const budgets = yield* CycleBudgets;
              for (let round = 1; round <= 3; round += 1) {
                yield* complete(submission("review", round));
                yield* complete(submission("fix", round));
              }
              const next = submission("review", 4);
              const blocked = yield* store.recordAndClaim(next, idFor(next));
              assert(blocked.result._tag === "CycleBlocked");
              assert.strictEqual(blocked.result.ask.completedCycles, 3);
              assert.deepStrictEqual(
                blocked.result.ask.counts.map(({ admitted, completed }) => [admitted, completed]),
                [
                  [3, 3],
                  [3, 3],
                ],
              );

              assert.strictEqual(
                (yield* Effect.flip(store.snapshot(idFor(next))))._tag,
                "RunNotFoundError",
              );
              const currentAsks = yield* budgets.asks;
              assert.deepStrictEqual(currentAsks, [blocked.result.ask]);
              return blocked.result.ask;
            }),
          );
          yield* inDatabase(
            directory,
            Effect.gen(function* () {
              const store = yield* RunStore;
              const budgets = yield* CycleBudgets;
              const currentAsks = yield* budgets.asks;
              assert.deepStrictEqual(currentAsks, [ask]);
              for (const value of [
                submission("review", 4),
                submission("review", 5),
                submission("finisher", 1),
              ]) {
                const blocked = yield* store.recordAndClaim(value, idFor(value));
                assert(blocked.result._tag === "CycleBlocked");
                assert.strictEqual(blocked.result.ask.id, ask.id);
              }
              const updated = (yield* budgets.asks)[0];
              assert(updated !== undefined);
              assert.strictEqual(updated.loop, ask.loop);
              assert.strictEqual(updated.blockedLoop, "finisher");
              yield* store.revoke(LoopName.make("fix"), ItemKey.make("pr-72"));
              const nextAsks = yield* budgets.asks;
              assert.deepStrictEqual(nextAsks, [updated]);
              yield* complete(submission("review", 1, "another-pr"));
              yield* budgets.reset(ask.id, event("operator-reset-1"));
              const updatedAsks = yield* budgets.asks;
              assert.deepStrictEqual(updatedAsks, []);
            }),
          );
          yield* inDatabase(
            directory,
            Effect.gen(function* () {
              const store = yield* RunStore;
              const budgets = yield* CycleBudgets;

              assert.strictEqual((yield* budgets.pendingResets).length, 1);
              yield* budgets.reset(ask.id, event("operator-reset-1"));
              for (let round = 5; round <= 7; round += 1)
                yield* complete(afterReset(submission("review", round)));
              const next = afterReset(submission("review", 8));
              const blocked = yield* store.recordAndClaim(next, idFor(next));
              assert(blocked.result._tag === "CycleBlocked");
              const newerAsk = blocked.result.ask;
              yield* budgets.reset(ask.id, event("operator-reset-1"));
              const currentAsks = yield* budgets.asks;
              assert.deepStrictEqual(currentAsks, [newerAsk]);
              const decodedValue6 = yield* Effect.flip(
                budgets.reset(ask.id, event("different-answer")),
              );
              assert.strictEqual(decodedValue6._tag, "CycleBudgetResetRejectedError");
            }),
          );
        }),
      ),
  );

  it.live("closes an Ask without a reset, records why, and asks again at the next admission", () =>
    withDirectory((directory) =>
      Effect.gen(function* () {
        const ask = yield* inDatabase(
          directory,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const budgets = yield* CycleBudgets;
            for (let round = 1; round <= 3; round += 1)
              yield* complete(submission("review", round));
            const blocked = yield* store.recordAndClaim(
              submission("review", 4),
              RunId.make("blocked"),
            );
            assert(blocked.result._tag === "CycleBlocked");
            const opened = blocked.result.ask;
            const closed = yield* budgets.close(opened.id, "ItemClosed");
            assert.isTrue(closed);
            const currentAsks = yield* budgets.asks;
            assert.deepStrictEqual(currentAsks, []);
            const currentClosed = yield* budgets.close(opened.id, "ItemClosed");
            assert.isFalse(currentClosed);

            assert.strictEqual(
              (yield* Effect.flip(budgets.reset(opened.id, event("late-reset"))))._tag,
              "CycleBudgetResetRejectedError",
            );
            const currentGeneration = yield* budgets.generation(ItemKey.make("pr-72"));
            assert.strictEqual(currentGeneration, 0);
            const currentPendingResets = yield* budgets.pendingResets;
            assert.deepStrictEqual(currentPendingResets, []);
            return opened;
          }),
        );
        const closures = yield* askClosures(directory);
        assert.strictEqual(closures.length, 1);
        assert.strictEqual(closures[0]?.["ask_id"], ask.id);
        assert.strictEqual(closures[0]?.["item_key"], "pr-72");
        assert.strictEqual(closures[0]?.["reason"], "ItemClosed");
        const decodedValue8 = yield* Schema.encodeEffect(CycleBudgetAsk)(ask);
        const json2 = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          String(closures[0]?.["ask_json"]),
        ).pipe(Effect.orDie);
        assert.deepStrictEqual(json2, decodedValue8);
        yield* inDatabase(
          directory,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const budgets = yield* CycleBudgets;
            const next = submission("review", 5);
            const blocked = yield* store.recordAndClaim(next, idFor(next));
            assert(blocked.result._tag === "CycleBlocked");
            assert.notStrictEqual(blocked.result.ask.id, ask.id);
            assert.strictEqual(blocked.result.ask.completedCycles, 3);
            const currentAsks = yield* budgets.asks;
            assert.deepStrictEqual(currentAsks, [blocked.result.ask]);
          }),
        );
      }),
    ),
  );

  it.live("updates the closure when a reopened Item raises the closed Ask again", () =>
    withDirectory((directory) =>
      Effect.gen(function* () {
        const blockAndClose = Effect.gen(function* () {
          const store = yield* RunStore;
          const budgets = yield* CycleBudgets;
          // An Item reopened with unchanged content yields the same Event, so the same Ask ID.
          const blocked = yield* store.recordAndClaim(
            submission("review", 4),
            RunId.make("blocked"),
          );
          assert(blocked.result._tag === "CycleBlocked");
          const closed = yield* budgets.close(blocked.result.ask.id, "ItemClosed");
          assert.isTrue(closed);
          const currentAsks = yield* budgets.asks;
          assert.deepStrictEqual(currentAsks, []);
          return blocked.result.ask;
        });
        const first = yield* inDatabase(
          directory,
          Effect.gen(function* () {
            for (let round = 1; round <= 3; round += 1)
              yield* complete(submission("review", round));
            return yield* blockAndClose;
          }),
        );
        const [closed] = yield* askClosures(directory);
        const second = yield* inDatabase(directory, blockAndClose);
        assert.strictEqual(second.id, first.id);
        const closures = yield* askClosures(directory);
        assert.strictEqual(closures.length, 1);
        assert.strictEqual(closures[0]?.["ask_id"], first.id);
        assert.strictEqual(closures[0]?.["reason"], "ItemClosed");
        const decodedValue9 = yield* Schema.encodeEffect(CycleBudgetAsk)(second);
        const json3 = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Json))(
          String(closures[0]?.["ask_json"]),
        ).pipe(Effect.orDie);
        assert.deepStrictEqual(json3, decodedValue9);
        assert.isAbove(
          Date.parse(String(closures[0]?.["closed_at"])),
          Date.parse(String(closed?.["closed_at"])),
        );
      }),
    ),
  );

  it.live(
    "does not charge duplicates, superseded unstarted Runs, or infrastructure retries twice",
    () =>
      withDirectory((directory) =>
        inDatabase(
          directory,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const budgets = yield* CycleBudgets;
            const first = submission("review", 1);
            const second = submission("review", 2);
            yield* store.recordAndClaim(first, idFor(first));
            yield* store.recordAndClaim(second, idFor(second));
            yield* store.recordAndClaim(second, idFor(second));
            const started = yield* store.beginAttempt(
              idFor(second),
              worker,
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            yield* store.finishAttempt(
              started.execution.attempt,
              Result.fail(
                InfraFailure.make({ message: "transport failed", cause: new Error("test") }),
              ),
              "UnlessUnmatched",
              noGreenLabels,
            );
            const retried = yield* store.beginAttempt(
              idFor(second),
              worker,
              "local",
              Option.none(),
            );
            assert(retried._tag === "AttemptStarted");
            yield* store.finishAttempt(
              retried.execution.attempt,
              success,
              "UnlessUnmatched",
              noGreenLabels,
            );
            yield* complete(submission("review", 3));
            yield* complete(submission("review", 4));
            const currentAsks = yield* budgets.asks;
            assert.deepStrictEqual(currentAsks, []);
            const next = submission("review", 5);
            const blocked = yield* store.recordAndClaim(next, idFor(next));
            assert(blocked.result._tag === "CycleBlocked");
            assert.strictEqual(blocked.result.ask.counts[0].completed, 3);
          }),
        ),
      ),
  );

  it.live("guards queued continuations and keeps schedule ticks outside the Item budget", () =>
    withDirectory((directory) =>
      inDatabase(
        directory,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const first = Submission.make({
            ...submission("review", 1),
            cycleLimit: Option.some(CycleLimit.make(1)),
          });
          yield* store.recordAndClaim(first, idFor(first));
          const started = yield* store.beginAttempt(idFor(first), worker, "local", Option.none());
          assert(started._tag === "AttemptStarted");
          const next = Submission.make({
            ...submission("review", 2),
            cycleLimit: first.cycleLimit,
          });

          assert.strictEqual(
            (yield* store.recordAndClaim(next, idFor(next))).result._tag,
            "Queued",
          );
          yield* store.finishAttempt(
            started.execution.attempt,
            success,
            "UnlessUnmatched",
            noGreenLabels,
          );
          const claimedRun = yield* store.claimQueued(next, idFor(next));
          assert(Option.isNone(claimedRun));

          assert.strictEqual((yield* (yield* CycleBudgets).asks).length, 1);
          for (let tick = 1; tick <= 5; tick += 1)
            yield* complete(
              Submission.make({
                ...submission("schedule", tick, "repository-schedule"),
                itemMode: Option.none(),
                cycleLimit: Option.none(),
              }),
            );
        }),
      ),
    ),
  );
});
