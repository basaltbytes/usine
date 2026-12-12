import { PluginName, StreamName } from "@usine/core/plugin";
import { assert, describe, it } from "@effect/vitest";
import { CycleBudgetAskId, CycleGeneration, CycleLimit } from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { LoopOutcome, OutcomeName } from "@usine/core/loop";
import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Result } from "effect";

import { CycleBudgets } from "../../src/cycle-budget/cycle-budget.ts";
import { CycleBudgetReset } from "../../src/cycle-budget/model.ts";
import { Submission } from "../../src/engine/submission.ts";
import { ItemProjectionWriter } from "../../src/item-projection/item-projection.ts";
import { ItemContentHash, ItemProjection } from "../../src/item-projection/model.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

export const cycleBudgetContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} CycleBudgets contract`, () => {
    for (const charge of [false, true]) {
      it.effect(
        `${charge ? "blocks" : "admits"} the fourth run when head-moved has charge ${charge}`,
        () =>
          withPersistence(
            adapter,
            Effect.gen(function* () {
              const store = yield* RunStore;
              const claim = (index: number) => {
                const id = `cycle-${index}`;
                const submission = Submission.make({
                  ...lifecycleSubmission,
                  cycleLimit: Option.some(CycleLimit.make(3)),
                  event: Event.make({
                    ...lifecycleSubmission.event,
                    id: EventId.make(id),
                    dedupKey: DedupKey.make(id),
                  }),
                });
                return store.recordAndClaim(submission, RunId.make(id));
              };
              const moved = LoopOutcome.make({ when: "The head moved.", charge });
              const passed = LoopOutcome.make({ when: "The review passed." });
              const allowed = charge ? 3 : 4;
              for (let index = 1; index <= allowed; index++) {
                const { result } = yield* claim(index);
                assert(result._tag === "Claimed");
                const started = yield* store.beginAttempt(
                  result.runId,
                  WorkerName.make("local"),
                  "local",
                  Option.none(),
                );
                assert(started._tag === "AttemptStarted");
                yield* store.finishAttempt(
                  started.execution.attempt,
                  Result.succeed(
                    StepResult.make({
                      message: "Done",
                      facts: [],
                      outcome: Option.some(OutcomeName.make(index === 2 ? "head-moved" : "passed")),
                    }),
                  ),
                  "UnlessUnmatched",
                  noGreenLabels,
                  index === 2 ? moved : passed,
                );
              }
              const { result } = yield* claim(allowed + 1);
              assert(result._tag === "CycleBlocked");
              const [counts] = result.ask.counts;
              assert.strictEqual(counts.admitted, 3);
              assert.strictEqual(counts.completed, 3);
              assert.strictEqual(counts.refunded, charge ? 0 : 1);
            }),
          ),
      );
    }

    it.effect("rejects a replay with neither a budget owner nor an item projection", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const replay = Submission.make({ ...lifecycleSubmission, source: Option.none() });
          const error = yield* store
            .recordAndClaim(replay, RunId.make("unowned"))
            .pipe(Effect.flip);
          assert(error._tag === "EnginePersistenceError");
          assert.strictEqual(error.operation, "resolve cycle budget source");
        }),
      ),
    );

    it.effect("routes a replay's reset by projection and acknowledges only its generation", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const budgets = yield* CycleBudgets;
          const first = Submission.make({
            ...lifecycleSubmission,
            source: Option.some(PluginName.make("test")),
            itemKey: ItemKey.make("test:42"),
            cycleLimit: Option.some(CycleLimit.make(1)),
          });
          const other = Submission.make({
            ...first,
            cycleLimit: Option.some(CycleLimit.make(5)),
            itemKey: ItemKey.make("other-item"),
            repository: RepositoryName.make("acme/hidden"),
            event: Event.make({
              ...first.event,
              id: EventId.make("other-event"),
              dedupKey: DedupKey.make("other-event"),
            }),
          });
          yield* store.recordAndClaim(other, RunId.make("other-run"));
          const runId = RunId.make("budget-first");
          const items = yield* ItemProjectionWriter;
          yield* items.upsert(
            ItemProjection.make({
              itemKey: first.itemKey,
              repository: Option.none(),
              source: PluginName.make("test"),
              stream: StreamName.make("test.alert"),
              ordinal: 42,
              contentHash: ItemContentHash.make("alert-42"),
              payload: { title: "Disk full" },
            }),
          );
          yield* store.recordAndClaim(Submission.make({ ...first, source: Option.none() }), runId);
          const started = yield* store.beginAttempt(
            runId,
            WorkerName.make("local"),
            "local",
            Option.none(),
          );
          assert(started._tag === "AttemptStarted");
          yield* store.finishAttempt(
            started.execution.attempt,
            Result.succeed(StepResult.make({ message: "Done", facts: [] })),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const event = Event.make({
            ...first.event,
            id: EventId.make("budget-next"),
            dedupKey: DedupKey.make("budget-next"),
          });
          const blocked = yield* store.recordAndClaim(
            Submission.make({ ...first, event }),
            RunId.make("budget-blocked"),
          );
          assert(blocked.result._tag === "CycleBlocked");
          const ask = blocked.result.ask;
          const currentAsks = yield* budgets.asks;
          assert.deepStrictEqual(currentAsks, [ask]);
          const unansweredRepository = yield* budgets.resetRepository(ask.id);
          assert.deepStrictEqual(unansweredRepository, Option.none());
          const currentGeneration = yield* budgets.generation(first.itemKey);
          assert.strictEqual(currentGeneration, 0);
          const answer = Event.make({
            ...event,
            id: EventId.make("budget-answer"),
            dedupKey: DedupKey.make("budget-answer"),
          });
          yield* Effect.all([budgets.reset(ask.id, answer), budgets.reset(ask.id, answer)], {
            concurrency: "unbounded",
          });
          const nextGeneration = yield* budgets.generation(first.itemKey);
          assert.strictEqual(nextGeneration, 1);
          const nextAsks = yield* budgets.asks;
          assert.deepStrictEqual(nextAsks, []);
          const answeredRepository = yield* budgets.resetRepository(ask.id);
          assert.deepStrictEqual(answeredRepository, Option.some(first.repository));
          const unknownRepository = yield* budgets.resetRepository(
            CycleBudgetAskId.make(EventId.make("budget-unknown")),
          );
          assert.deepStrictEqual(unknownRepository, Option.none());
          const [unseen] = yield* budgets.pendingResets;
          assert(unseen !== undefined);
          assert.strictEqual(unseen.ciSeen, false);
          assert.strictEqual(unseen.source, "test");
          // Marking another generation of the item leaves the reset unseen.
          yield* budgets.markResetsSeen([
            CycleBudgetReset.make({ ...unseen, generation: CycleGeneration.make(0) }),
          ]);
          const stillUnseen = yield* budgets.pendingResets;
          assert.deepStrictEqual(stillUnseen, [unseen]);
          // A reset that no CI reconcile has seen stays pending when it is acknowledged.
          yield* budgets.acknowledgeReset(CycleBudgetReset.make({ ...unseen, ciSeen: true }));
          const unacknowledged = yield* budgets.pendingResets;
          assert.deepStrictEqual(unacknowledged, [unseen]);
          yield* budgets.markResetsSeen([unseen]);
          const [reset] = yield* budgets.pendingResets;
          assert(reset !== undefined);
          assert.strictEqual(reset.ciSeen, true);
          yield* budgets.acknowledgeReset(
            CycleBudgetReset.make({ ...reset, generation: CycleGeneration.make(0) }),
          );
          const currentPendingResets = yield* budgets.pendingResets;
          assert.deepStrictEqual(currentPendingResets, [reset]);
          yield* budgets.acknowledgeReset(reset);
          yield* budgets.acknowledgeReset(reset);
          const nextPendingResets = yield* budgets.pendingResets;
          assert.deepStrictEqual(nextPendingResets, []);
          assert.strictEqual(
            (yield* budgets.reset(ask.id, event).pipe(Effect.flip))._tag,
            "CycleBudgetResetRejectedError",
          );
          const closed = yield* budgets.close(ask.id, "ItemClosed");
          assert.strictEqual(closed, false);

          // The item's next reset is unseen again, though the CI reconcile saw the first one.
          const nextRunId = RunId.make("budget-second-cycle");
          const nextEvent = (id: string) =>
            Event.make({ ...first.event, id: EventId.make(id), dedupKey: DedupKey.make(id) });
          const claimed = yield* store.recordAndClaim(
            Submission.make({
              ...first,
              event: nextEvent("budget-second"),
              cycleGeneration: nextGeneration,
            }),
            nextRunId,
          );
          assert.strictEqual(claimed.result._tag, "Claimed");
          const restarted = yield* store.beginAttempt(
            nextRunId,
            WorkerName.make("local"),
            "local",
            Option.none(),
          );
          assert(restarted._tag === "AttemptStarted");
          yield* store.finishAttempt(
            restarted.execution.attempt,
            Result.succeed(StepResult.make({ message: "Done", facts: [] })),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const reblocked = yield* store.recordAndClaim(
            Submission.make({
              ...first,
              event: nextEvent("budget-third"),
              cycleGeneration: nextGeneration,
            }),
            RunId.make("budget-reblocked"),
          );
          assert(reblocked.result._tag === "CycleBlocked");
          yield* budgets.reset(reblocked.result.ask.id, nextEvent("budget-second-answer"));
          const [second] = yield* budgets.pendingResets;
          assert(second !== undefined);
          assert.strictEqual(second.generation, 2);
          assert.strictEqual(second.ciSeen, false);
        }),
      ),
    );
  });
};
