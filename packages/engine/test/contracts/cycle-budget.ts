import { AgentFailure } from "@usine/core/attempt/failure";
import { ObservedCheckName } from "@usine/core/check-run";
import { RejectedCompletion } from "../../src/engine/lifecycle.ts";
import { PluginName, StreamName } from "@usine/core/plugin";
import { assert, describe, it } from "@effect/vitest";
import {
  BaseBranchFailsRefund,
  CycleBudgetAskId,
  CycleGeneration,
  CycleLimit,
} from "@usine/core/cycle-budget";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { LoopName, LoopOutcome, OutcomeName } from "@usine/core/loop";
import { ItemKey } from "@usine/core/item";
import { PullRequestSize } from "@usine/core/pull-request";
import { CommitSha, RepositoryName } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Result } from "effect";
import { TestClock } from "effect/testing";

import { CycleBudgets } from "../../src/cycle-budget/cycle-budget.ts";
import { CycleBudgetReset } from "../../src/cycle-budget/model.ts";
import { Submission } from "../../src/engine/submission.ts";
import { ItemProjectionWriter } from "../../src/item-projection/item-projection.ts";
import { ItemContentHash, ItemProjection } from "../../src/item-projection/model.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

const cycle = (id: string, limit: number) =>
  Submission.make({
    ...lifecycleSubmission,
    cycleLimit: Option.some(CycleLimit.make(limit)),
    event: Event.make({
      ...lifecycleSubmission.event,
      id: EventId.make(id),
      dedupKey: DedupKey.make(id),
    }),
  });

const begin = (runId: RunId) =>
  Effect.gen(function* () {
    const started = yield* (yield* RunStore).beginAttempt(
      runId,
      WorkerName.make("local"),
      "local",
      Option.none(),
    );
    assert(started._tag === "AttemptStarted");
    return started.execution.attempt;
  });

const done = StepResult.make({ message: "Done", facts: [] });
const moved = OutcomeName.make("head-moved");
const passed = OutcomeName.make("passed");
const ciRefund = Option.some(
  BaseBranchFailsRefund.make({
    base: CommitSha.make("a".repeat(40)),
    checks: [ObservedCheckName.make("test (web)")],
  }),
);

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
                return store.recordAndClaim(cycle(id, 3), RunId.make(id));
              };
              const outcomes = [moved, passed] as const;
              const headMoved = {
                name: moved,
                declaration: LoopOutcome.make({ when: "The head moved.", charge }),
                outcomes,
              };
              const approved = {
                name: passed,
                declaration: LoopOutcome.make({ when: "The review passed." }),
                outcomes,
              };
              const allowed = charge ? 3 : 4;
              for (let index = 1; index <= allowed; index++) {
                const { result } = yield* claim(index);
                assert(result._tag === "Claimed");
                const picked = index === 2 ? headMoved : approved;
                const attempt = yield* begin(result.runId);
                const decision = yield* store.finishAttempt(
                  attempt,
                  Result.succeed(done),
                  "UnlessUnmatched",
                  { ...noGreenLabels, picked: Option.some(picked) },
                );
                assert(decision._tag === "RunSucceeded");
                assert.deepStrictEqual(decision.result.outcome, Option.some(picked.name));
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

    it.effect("shares three refunds across CI and outcomes, then charges until CycleBlocked", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const picked = Option.some({
            name: moved,
            declaration: LoopOutcome.make({ when: "The head moved.", charge: false }),
            outcomes: [moved, passed] as const,
          });
          const budgets = yield* CycleBudgets;
          for (const generation of [0, 1]) {
            const claim = (index: number, ci: boolean) => {
              const id = RunId.make(`refundable-${generation}-${index}`);
              return store.recordAndClaim(
                Submission.make({
                  ...cycle(id, 1),
                  cycleGeneration: CycleGeneration.make(generation),
                  ciRefund: ci ? ciRefund : Option.none(),
                }),
                id,
              );
            };
            for (let index = 1; index <= 4; index++) {
              const ci = (generation + index) % 2 === 0;
              const { result } = yield* claim(index, ci);
              assert(result._tag === "Claimed");
              const attempt = yield* begin(result.runId);
              yield* store.finishAttempt(
                attempt,
                Result.succeed(done),
                "UnlessUnmatched",
                ci ? noGreenLabels : { ...noGreenLabels, picked },
              );
            }
            const { result } = yield* claim(5, false);
            assert(result._tag === "CycleBlocked");
            const [counts] = result.ask.counts;
            assert.strictEqual(counts.refunded, 3);
            assert.strictEqual(counts.admitted, 1);
            assert.strictEqual(counts.completed, 1);
            if (generation === 0)
              yield* budgets.reset(result.ask.id, cycle("reset-refunds", 1).event);
          }
        }),
      ),
    );

    it.effect("refunds a failed report when the operator picks an uncharged outcome", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const id = RunId.make("unmarked");
          yield* store.recordAndClaim(cycle("unmarked", 1), id);
          const attempt = yield* begin(id);
          const failed = yield* store.finishAttempt(
            attempt,
            Result.fail(
              new RejectedCompletion({
                failure: AgentFailure.make({ message: "Missing outcome marker" }),
                result: done,
                outcomes: [moved, passed],
              }),
            ),
            "UnlessUnmatched",
            noGreenLabels,
          );
          assert(failed._tag === "RunFailed");
          yield* store.pickOutcome(
            id,
            attempt.id,
            moved,
            Option.none(),
            LoopOutcome.make({
              when: "The head moved.",
              charge: false,
            }),
          );

          // Exhaust another loop to read this loop's counts before charging its next run.
          const other = (id: string) =>
            Submission.make({ ...cycle(id, 1), loop: LoopName.make("other") });
          const first = RunId.make("other-first");
          yield* store.recordAndClaim(other(first), first);
          const otherAttempt = yield* begin(first);
          yield* store.finishAttempt(
            otherAttempt,
            Result.succeed(done),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const { result } = yield* store.recordAndClaim(
            other("other-next"),
            RunId.make("other-next"),
          );
          assert(result._tag === "CycleBlocked");
          const counts = result.ask.counts.find(({ loop }) => loop === lifecycleSubmission.loop);
          assert(counts !== undefined);
          assert.strictEqual(counts.admitted, 0);
          assert.strictEqual(counts.completed, 0);
          assert.strictEqual(counts.refunded, 1);
        }),
      ),
    );

    it.effect("reserves a queued CI fix with its stored base failure refund", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const first = RunId.make("first");
          yield* store.recordAndClaim(cycle(first, 2), first);
          const attempt = yield* begin(first);
          const fix = Submission.make({ ...cycle("queued-fix", 2), ciRefund });
          yield* store.recordAndClaim(fix, RunId.make("queued-fix"));
          yield* store.finishAttempt(
            attempt,
            Result.succeed(done),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const [pending] = yield* store.queuesAfter(first);
          assert(pending !== undefined);
          assert.deepStrictEqual(pending.queued.submission.ciRefund, ciRefund);
          const claimed = yield* store.claimQueued(pending.queued.submission, RunId.make("fix"));
          assert(Option.isSome(claimed));
          const fixAttempt = yield* begin(claimed.value);
          yield* store.finishAttempt(
            fixAttempt,
            Result.succeed(done),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const { result } = yield* store.recordAndClaim(cycle("next", 1), RunId.make("next"));
          assert(result._tag === "CycleBlocked");
          const [counts] = result.ask.counts;
          assert.strictEqual(counts.admitted, 1);
          assert.strictEqual(counts.completed, 1);
          assert.strictEqual(counts.refunded, 1);
        }),
      ),
    );

    // Catches a queued run that records the size from before the previous run's push, a run that
    // never started counted as the first, runs in another order than they started, and sizes of
    // an earlier cycle or of another item.
    it.effect("records the pull request's size when each run of the cycle opens", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const budgets = yield* CycleBudgets;
          const items = yield* ItemProjectionWriter;
          const { itemKey } = lifecycleSubmission;
          const size = (additions: number, head: string) =>
            PullRequestSize.make({
              additions,
              deletions: 30,
              changedFiles: 4,
              head: CommitSha.make(head.repeat(40)),
            });
          const observe = (seen: PullRequestSize, observed = itemKey) =>
            items.upsert(
              ItemProjection.make({
                itemKey: observed,
                repository: Option.none(),
                source: PluginName.make("test"),
                stream: StreamName.make("test.pr"),
                ordinal: 1,
                contentHash: ItemContentHash.make(seen.head),
                payload: { size: { ...seen } },
              }),
            );
          // Each run starts a second after the previous one.
          const start = (runId: RunId) =>
            TestClock.adjust("1 second").pipe(Effect.andThen(begin(runId)));
          const finish = (runId: RunId) =>
            Effect.gen(function* () {
              const attempt = yield* start(runId);
              yield* store.finishAttempt(
                attempt,
                Result.succeed(done),
                "UnlessUnmatched",
                noGreenLabels,
              );
            });
          const canceled = RunId.make("canceled");
          const other = RunId.make("other");
          // The IDs sort in the reverse of the order in which the runs start.
          const first = RunId.make("run-3");
          const second = RunId.make("run-2");
          const third = RunId.make("run-1");

          const otherItem = ItemKey.make("other-item");
          yield* observe(size(50, "e"), otherItem);
          yield* store.recordAndClaim(
            Submission.make({ ...cycle(other, 3), itemKey: otherItem }),
            other,
          );
          yield* finish(other);

          yield* observe(size(100, "a"));
          yield* store.recordAndClaim(cycle(canceled, 3), canceled);
          yield* store.cancel(canceled);
          yield* observe(size(412, "b"));
          yield* store.recordAndClaim(cycle(first, 3), first);
          yield* finish(first);
          yield* observe(size(900, "c"));
          yield* store.recordAndClaim(cycle(second, 3), second);
          const attempt = yield* start(second);
          yield* store.recordAndClaim(cycle(third, 3), third);
          yield* store.finishAttempt(
            attempt,
            Result.succeed(done),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const [pending] = yield* store.queuesAfter(second);
          assert(pending !== undefined);
          // The queue's recheck read the pull request after the second run pushed to it.
          const claimed = yield* store.claimQueued(
            pending.queued.submission,
            third,
            Option.some(size(1303, "d")),
          );
          assert(Option.isSome(claimed));
          yield* finish(third);

          const recorded = yield* budgets.runSizes(itemKey);
          assert.deepStrictEqual(recorded, [
            { runId: first, size: Option.some(size(412, "b")) },
            { runId: second, size: Option.some(size(900, "c")) },
            { runId: third, size: Option.some(size(1303, "d")) },
          ]);
          const recordedForOther = yield* budgets.runSizes(otherItem);
          assert.deepStrictEqual(recordedForOther, [
            { runId: other, size: Option.some(size(50, "e")) },
          ]);

          const blocked = yield* store.recordAndClaim(cycle("fourth", 3), RunId.make("fourth"));
          assert(blocked.result._tag === "CycleBlocked");
          yield* budgets.reset(blocked.result.ask.id, cycle("reset", 3).event);
          const afterReset = yield* budgets.runSizes(itemKey);
          assert.deepStrictEqual(afterReset, []);
        }),
      ),
    );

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
