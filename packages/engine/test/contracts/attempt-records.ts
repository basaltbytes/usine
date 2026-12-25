import { assert, describe, it } from "@effect/vitest";
import {
  ContainerOutOfMemoryKills,
  MemoryKilledProcess,
  OutOfMemoryKills,
} from "@usine/core/attempt";
import { AgentFailure, failureAfterIssues, InfraFailure } from "@usine/core/attempt/failure";
import {
  type AttemptSalvage,
  SalvagePartlyPushed,
  SalvagePushed,
  SalvageRef,
  SalvageRejected,
  SalvageRetained,
} from "@usine/core/attempt/salvage";
import { BranchNotAtHead, unpushedBranchFailure } from "@usine/core/ci";
import { DedupKey, Event, EventId } from "@usine/core/event";
import { IssueNumber, ItemKey } from "@usine/core/item";
import { CommitSha } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { StepResult } from "@usine/core/step/result";
import { ContainerId, ContainerMemoryMib, WorkerName } from "@usine/core/worker";
import { Effect, Option, Predicate, Result } from "effect";

import { plainRetry } from "../../src/engine/retry.ts";
import { Submission } from "../../src/engine/submission.ts";
import { RunStore } from "../../src/store/store.ts";
import { lifecycleSubmission, noGreenLabels } from "../store/fixtures.ts";
import { type PersistenceAdapter, withPersistence } from "./adapter.ts";

const chromiumKilled = ContainerOutOfMemoryKills.make({
  container: ContainerId.make("a".repeat(64)),
  kills: 1,
  processes: [MemoryKilledProcess.make({ command: "chromium", pid: 1234 })],
  memoryMib: ContainerMemoryMib.make(6940),
});

/** The failure of a session that ended without pushing its branch `issue-42`. */
const unpushedBranch = unpushedBranchFailure(
  BranchNotAtHead.make({
    branch: "issue-42",
    branchHead: Option.none(),
    head: CommitSha.make("d".repeat(40)),
  }),
  { number: 42 },
);

export const attemptRecordsContract = (adapter: PersistenceAdapter) => {
  describe(`${adapter.name} RunStore attempt records contract`, () => {
    it.live(
      "records an Attempt's salvage after any outcome and resumes the retry from a pushed one",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("salvaged");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            const first = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(first._tag === "AttemptStarted");
            assert(Option.isNone(first.execution.resume));
            // Cancellation closes the Attempt before the executor finishes salvaging.
            yield* store.cancel(runId);
            const pushed = SalvagePushed.make({
              ref: SalvageRef.make("usine/salvage/salvaged/1"),
              commit: CommitSha.make("b".repeat(40)),
            });
            yield* store.recordSalvage(first.execution.attempt.id, pushed);
            const canceled = yield* store.snapshot(runId);
            assert.deepStrictEqual(canceled.attempts[0]?.salvage, Option.some(pushed));
            assert.strictEqual(
              canceled.attempts[0]?.outcome.pipe(
                Option.map((o) => o._tag),
                Option.getOrNull,
              ),
              "Canceled",
            );
            assert.deepStrictEqual(
              (yield* store.salvageCandidates).map(({ attemptId, ref, succeeded }) => ({
                attemptId,
                ref,
                succeeded,
              })),
              [{ attemptId: first.execution.attempt.id, ref: pushed.ref, succeeded: false }],
            );

            // A retry of a failed Run picks up the pushed salvage.
            const retriedRun = RunId.make("salvaged-retry");
            yield* store.recordAndClaim(
              Submission.make({
                ...lifecycleSubmission,
                event: Event.make({
                  ...lifecycleSubmission.event,
                  id: EventId.make("salvaged-retry"),
                  dedupKey: DedupKey.make("salvaged/retry"),
                }),
                itemKey: ItemKey.make("salvaged-item"),
              }),
              retriedRun,
            );
            const started = yield* store.beginAttempt(
              retriedRun,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            yield* store.finishAttempt(
              started.execution.attempt,
              Result.fail(AgentFailure.make({ message: "Guard tripped" })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            yield* store.recordSalvage(started.execution.attempt.id, pushed);
            yield* store.retry(retriedRun, plainRetry, Option.none());
            const resumed = yield* store.beginAttempt(
              retriedRun,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(resumed._tag === "AttemptStarted");
            assert.deepStrictEqual(resumed.execution.resume, Option.some(pushed));
            assert(Option.isNone(resumed.execution.attempt.salvage));

            // A retained worktree cannot be fetched by the next Worker, so the
            // retry resumes from the newest pushed salvage instead.
            yield* store.finishAttempt(
              resumed.execution.attempt,
              Result.fail(AgentFailure.make({ message: "Guard tripped again" })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            yield* store.recordSalvage(
              resumed.execution.attempt.id,
              SalvageRetained.make({
                path: "/workers/local/attempts/salvaged-retry",
                commit: Option.some(CommitSha.make("c".repeat(40))),
                message: "remote rejected",
              }),
            );
            yield* store.retry(retriedRun, plainRetry, Option.none());
            const fresh = yield* store.beginAttempt(
              retriedRun,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(fresh._tag === "AttemptStarted");
            assert.deepStrictEqual(fresh.execution.resume, Option.some(pushed));
            assert.strictEqual(
              (yield* store.snapshot(retriedRun)).attempts[1]?.salvage.pipe(
                Option.map((s) => s._tag),
                Option.getOrNull,
              ),
              "Retained",
            );

            // A salvage that pushed the work without a file larger than GitHub accepts keeps the
            // checkout of that file, and the retry resumes from the pushed part.
            yield* store.finishAttempt(
              fresh.execution.attempt,
              Result.fail(AgentFailure.make({ message: "Guard tripped a third time" })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            const partlyPushed = SalvagePartlyPushed.make({
              ref: SalvageRef.make("usine/salvage/salvaged-retry/3"),
              commit: CommitSha.make("d".repeat(40)),
              path: "/workers/local/attempts/salvaged-retry-3",
              message:
                "The checkout has files larger than GitHub's 100 MiB limit, which the salvage can't push: dataset.csv (100.0 MiB)",
            });
            yield* store.recordSalvage(fresh.execution.attempt.id, partlyPushed);
            yield* store.retry(retriedRun, plainRetry, Option.none());
            const afterPartial = yield* store.beginAttempt(
              retriedRun,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(afterPartial._tag === "AttemptStarted");
            assert.deepStrictEqual(
              afterPartial.execution.resume,
              Option.some(
                SalvagePushed.make({ ref: partlyPushed.ref, commit: partlyPushed.commit }),
              ),
            );
            assert.deepStrictEqual(
              (yield* store.snapshot(retriedRun)).attempts[2]?.salvage,
              Option.some(partlyPushed),
            );

            // A succeeded Attempt stays a candidate: a checkout its Worker could
            // not release at the time is removed at the next reconcile, not salvaged.
            yield* store.finishAttempt(
              afterPartial.execution.attempt,
              Result.succeed(StepResult.make({ message: "delivered", facts: [] })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            // A recovery whose push GitHub refused records the rejection, and the next startup's
            // recovery gets it, so it doesn't push the same commit again.
            const rejected = SalvageRejected.make({
              path: "/workers/local/attempts/salvaged-retry",
              commit: CommitSha.make("c".repeat(40)),
              message: "remote: error: GH001: Large files detected.",
            });
            yield* store.recordSalvage(resumed.execution.attempt.id, rejected);
            const candidates = yield* store.salvageCandidates;
            assert.strictEqual(candidates.length, 5);
            assert.deepStrictEqual(
              Object.fromEntries(
                candidates.map(({ attemptId, succeeded, rejected }) => [
                  attemptId,
                  { succeeded, rejected },
                ]),
              ),
              {
                [first.execution.attempt.id]: { succeeded: false, rejected: Option.none() },
                [started.execution.attempt.id]: { succeeded: false, rejected: Option.none() },
                [resumed.execution.attempt.id]: {
                  succeeded: false,
                  rejected: Option.some(rejected),
                },
                [fresh.execution.attempt.id]: { succeeded: false, rejected: Option.none() },
                [afterPartial.execution.attempt.id]: { succeeded: true, rejected: Option.none() },
              },
            );
          }),
        ),
    );
    // A success at the background wait limit salvages its checkout. If the salvage keeps work
    // only in the checkout, startup recovery salvages it again instead of removing it.
    it.live.each([
      { salvage: "Pushed", succeeded: true },
      { salvage: "Rejected", succeeded: false },
    ] as const)(
      "lists a succeeded Attempt with $salvage salvage as succeeded for recovery: $succeeded",
      ({ salvage, succeeded }) =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("succeeded-at-limit");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            const started = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            const ref = SalvageRef.make("usine/salvage/succeeded-at-limit/1");
            const commit = CommitSha.make("e".repeat(40));
            const path = "/workers/local/attempts/succeeded-at-limit";
            const recorded: AttemptSalvage = {
              Pushed: SalvagePushed.make({ ref, commit }),
              Rejected: SalvageRejected.make({
                path,
                commit,
                message: "GH001: Large files detected.",
              }),
            }[salvage];
            yield* store.recordSalvage(started.execution.attempt.id, recorded);
            yield* store.finishAttempt(
              started.execution.attempt,
              Result.succeed(StepResult.make({ message: "Review posted", facts: [] })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            const candidates = yield* store.salvageCandidates;
            assert.deepStrictEqual(
              candidates.map((candidate) => [candidate.attemptId, candidate.succeeded]),
              [[started.execution.attempt.id, succeeded]],
            );
          }),
        ),
    );
    it.live(
      "retries a session that left its branch unpushed once and names a recorded memory kill",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("unpushed-branch");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            const message = "The agent session ended without pushing its branch.";
            assert(Option.isSome(unpushedBranch));
            const unpushed = unpushedBranch.value;
            const salvage = SalvagePushed.make({
              ref: SalvageRef.make("usine/salvage/unpushed-branch/1"),
              commit: CommitSha.make("d".repeat(40)),
            });
            /**
             * Runs an Attempt that fails with an unpushed branch, after it records `ended`: the
             * kills in its container and its salvage.
             */
            const attempt = Effect.fnUntraced(function* (ended?: {
              readonly kills: ContainerOutOfMemoryKills;
              readonly salvage: SalvagePushed;
            }) {
              const started = yield* store.beginAttempt(
                runId,
                WorkerName.make("local"),
                "local",
                Option.none(),
              );
              assert(started._tag === "AttemptStarted");
              const { attempt, resume } = started.execution;
              if (ended !== undefined) {
                yield* store.recordSalvage(attempt.id, ended.salvage);
                yield* store.recordOutOfMemory(attempt.id, ended.kills);
              }
              const decision = yield* store.finishAttempt(
                attempt,
                Result.fail(unpushed),
                "UnlessUnmatched",
                noGreenLabels,
              );
              const recorded = (yield* store.snapshot(runId)).attempts.at(-1)?.outcome;
              assert(recorded !== undefined && Option.isSome(recorded));
              assert(recorded.value._tag === "Failed");
              assert(recorded.value.failure._tag === "InfraFailure");
              return { decision: decision._tag, message: recorded.value.failure.message, resume };
            });
            const first = yield* attempt({ kills: chromiumKilled, salvage });
            assert.deepStrictEqual(first, {
              decision: "RetryAttempt",
              message: `${message} A process was killed for memory (chromium, limit 6,940 MiB).`,
              resume: Option.none(),
            });
            const second = yield* attempt();
            assert.deepStrictEqual(second, {
              decision: "RunFailed",
              message,
              resume: Option.some(salvage),
            });
          }),
        ),
    );
    it.live("adds a memory kill to an unpushed branch without losing its reported issues", () =>
      Effect.gen(function* () {
        const fixture = yield* adapter.fixture;
        const runId = RunId.make("unpushed-after-issues");
        assert(Option.isSome(unpushedBranch));
        const unpushed = unpushedBranch.value;
        yield* Effect.gen(function* () {
          const store = yield* RunStore;
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const started = yield* store.beginAttempt(
            runId,
            WorkerName.make("local"),
            "local",
            Option.none(),
          );
          assert(started._tag === "AttemptStarted");
          const { attempt } = started.execution;
          yield* store.recordOutOfMemory(attempt.id, chromiumKilled);
          const failure = yield* failureAfterIssues(attempt.id, unpushed, [IssueNumber.make(7)]);
          const decision = yield* store.finishAttempt(
            attempt,
            Result.fail(failure),
            "UnlessUnmatched",
            noGreenLabels,
          );
          assert.strictEqual(decision._tag, "RunFailed", "a retry could open the issue twice");
        }).pipe(Effect.provide(fixture.open));
        const reopened = yield* RunStore.pipe(
          Effect.flatMap((store) => store.snapshot(runId)),
          Effect.provide(fixture.open),
        );
        const recorded = reopened.attempts.at(-1)?.outcome;
        assert(recorded !== undefined && Option.isSome(recorded));
        assert(recorded.value._tag === "Failed");
        assert(recorded.value.failure._tag === "InfraFailure");
        const { message, cause, reportedIssues, branchUnpushed } = recorded.value.failure;
        assert.include(message, "The attempt reported #7.");
        assert.include(message, "A process was killed for memory (chromium, limit 6,940 MiB).");
        assert.deepStrictEqual(
          { reportedIssues, branchUnpushed },
          { reportedIssues: Option.some([IssueNumber.make(7)]), branchUnpushed: true },
        );
        assert(Predicate.hasProperty(cause, "branch"), "the failure keeps its cause");
        assert.strictEqual(cause.branch, "issue-42");
      }).pipe(Effect.scoped),
    );
    it.live.each([
      InfraFailure.make({ message: "The worker is unreachable", cause: "" }),
      InfraFailure.make({ message: "GitHub couldn't be read", cause: "", agentFinished: true }),
      AgentFailure.make({ message: "The tests fail" }),
    ])("keeps the message of another failure after a memory kill: $message", (failure) =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const runId = RunId.make("killed-otherwise");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const started = yield* store.beginAttempt(
            runId,
            WorkerName.make("local"),
            "local",
            Option.none(),
          );
          assert(started._tag === "AttemptStarted");
          const { attempt } = started.execution;
          yield* store.recordOutOfMemory(attempt.id, chromiumKilled);
          yield* store.finishAttempt(
            attempt,
            Result.fail(failure),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const recorded = (yield* store.snapshot(runId)).attempts.at(-1)?.outcome;
          assert(recorded !== undefined && Option.isSome(recorded));
          assert(recorded.value._tag === "Failed");
          assert.strictEqual(recorded.value.failure._tag, failure._tag);
          assert(recorded.value.failure._tag === failure._tag);
          assert.strictEqual(recorded.value.failure.message, failure.message);
        }),
      ),
    );
    it.live(
      "adds up the processes the kernel killed in each of an Attempt's containers, on that Attempt",
      () =>
        withPersistence(
          adapter,
          Effect.gen(function* () {
            const store = yield* RunStore;
            const runId = RunId.make("out-of-memory");
            yield* store.recordAndClaim(lifecycleSubmission, runId);
            const started = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(started._tag === "AttemptStarted");
            const attemptId = started.execution.attempt.id;
            const killed = (container: string, kills: number, memoryMib: number) =>
              store.recordOutOfMemory(
                attemptId,
                ContainerOutOfMemoryKills.make({
                  container: ContainerId.make(container.repeat(64)),
                  kills,
                  processes: [
                    MemoryKilledProcess.make({ command: `worker-${container}`, pid: 1234 }),
                  ],
                  memoryMib: ContainerMemoryMib.make(memoryMib),
                }),
              );
            // A stopping orchestrator records the kills of the container it removes.
            yield* killed("a", 2, 4096);
            const reattached = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.some(attemptId),
            );
            assert(reattached._tag === "AttemptStarted");
            // The reattached Attempt runs in a new container, whose kills are recorded once more.
            yield* killed("b", 1, 7168);
            yield* killed("b", 1, 7168);
            yield* store.finishAttempt(
              reattached.execution.attempt,
              Result.fail(AgentFailure.make({ message: "The test gate was killed" })),
              "UnlessUnmatched",
              noGreenLabels,
            );
            yield* store.retry(runId, plainRetry, Option.none());
            const retried = yield* store.beginAttempt(
              runId,
              WorkerName.make("local"),
              "local",
              Option.none(),
            );
            assert(retried._tag === "AttemptStarted");

            const attempts = (yield* store.snapshot(runId)).attempts;
            assert.deepStrictEqual(
              attempts[0]?.outOfMemory,
              Option.some(
                OutOfMemoryKills.make({
                  kills: 3,
                  memoryMib: ContainerMemoryMib.make(7168),
                  processes: [
                    MemoryKilledProcess.make({ command: "worker-a", pid: 1234 }),
                    MemoryKilledProcess.make({ command: "worker-b", pid: 1234 }),
                  ],
                }),
              ),
            );
            assert.deepStrictEqual(attempts[1]?.outOfMemory, Option.none());
          }),
        ),
    );

    it.live("records the kind of the Worker each Attempt started on", () =>
      withPersistence(
        adapter,
        Effect.gen(function* () {
          const store = yield* RunStore;
          const runId = RunId.make("worker-kinds");
          const worker = WorkerName.make("remote");
          yield* store.recordAndClaim(lifecycleSubmission, runId);
          const first = yield* store.beginAttempt(runId, worker, "exe.dev", Option.none());
          assert(first._tag === "AttemptStarted");
          // A reattach keeps the kind recorded when the Attempt started.
          const reattached = yield* store.beginAttempt(
            runId,
            worker,
            "ssh",
            Option.some(first.execution.attempt.id),
          );
          assert(reattached._tag === "AttemptStarted");
          assert.deepStrictEqual(reattached.execution.attempt.workerKind, Option.some("exe.dev"));
          yield* store.finishAttempt(
            first.execution.attempt,
            Result.fail(InfraFailure.make({ message: "worker lost", cause: "test" })),
            "UnlessUnmatched",
            noGreenLabels,
          );
          const second = yield* store.beginAttempt(runId, worker, "ssh", Option.none());
          assert(second._tag === "AttemptStarted");

          assert.deepStrictEqual(
            (yield* store.snapshot(runId)).attempts.map(({ workerKind }) => workerKind),
            [Option.some("exe.dev"), Option.some("ssh")],
          );
        }),
      ),
    );
  });
};
