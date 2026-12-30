import { ChangeBus } from "@usine/core/changes";
import type { Agent } from "@usine/core/agent";
import { Attempt, AttemptId } from "@usine/core/attempt";
import { InfraFailure, isCutBeforeAgentStarted } from "@usine/core/attempt/failure";
import { BaseMergeRefund } from "@usine/core/cycle-budget";
import { StartedAfterRestart } from "@usine/core/attempt/start";
import { Run, RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import { type WorkerKind, WorkerName } from "@usine/core/worker";
import { StepResult } from "@usine/core/step/result";
import { type Brand, DateTime, Effect, Equal, Match, Option, Result, Schema } from "effect";
import { RunDatabase } from "../database/database.ts";
import {
  beginAttempt as decideBeginAttempt,
  finishAttempt as decideFinishAttempt,
  interruptAttempt as decideInterruptAttempt,
  openAttempt,
  startEffectsOwner,
  operatorStop,
  type OperatorStop,
  type StopSuppression,
  type FinishDecision,
  type AttemptResult,
  type AttemptEffects,
} from "../engine/lifecycle.ts";
import { RunSnapshot } from "../run-reader/model.ts";
import { StepExecution } from "../step-executor.ts";
import { persistence } from "./codec.ts";
import { type RunQueries, runTransaction } from "./queries/queries.ts";
import { TranscriptCodec } from "./transcript/codec.ts";

export class AttemptStarted extends Schema.TaggedClass<
  AttemptStarted,
  Brand.Brand<"@usine/engine/store/store/AttemptStarted">
>("@usine/engine/internal/AttemptStarted")("AttemptStarted", {
  execution: StepExecution,
  /** The Attempt whose start effects this one uses; see `startEffectsOwner` of the lifecycle. */
  startEffectsOwner: AttemptId,
}) {}

/** A Run that failed because failing the interrupted Attempt used its last automatic retry. */
export class AttemptRecoveryFailed extends Schema.TaggedClass<
  AttemptRecoveryFailed,
  Brand.Brand<"@usine/engine/store/store/AttemptRecoveryFailed">
>("@usine/engine/internal/AttemptRecoveryFailed")("AttemptRecoveryFailed", {}) {}

/** A Run that closed (canceled, superseded, or revoked) while waiting for a Worker slot; not an error. */
export class RunClosed extends Schema.TaggedClass<
  RunClosed,
  Brand.Brand<"@usine/engine/store/store/RunClosed">
>("@usine/engine/internal/RunClosed")("RunClosed", {}) {}

/** An operator retry changed the Run's agent after the Run reserved its Worker slot; no Attempt started. */
export class AgentAmended extends Schema.TaggedClass<
  AgentAmended,
  Brand.Brand<"@usine/engine/store/store/AgentAmended">
>("@usine/engine/internal/AgentAmended")("AgentAmended", {}) {}

/**
 * Returns the failure of the Run's open Attempt if a restart interrupted it. An Attempt whose agent
 * hadn't started doesn't count toward the retry cap.
 */
const restartInterruption = Effect.fn("RunStore.restartInterruption")(function* (
  tx: RunQueries,
  current: RunSnapshot,
) {
  yield* Effect.annotateCurrentSpan({ runId: current.run.id });
  const open = openAttempt(current);
  if (Option.isSome(open)) yield* Effect.annotateCurrentSpan({ attemptId: open.value.id });
  const cut = Option.isSome(open) && !(yield* tx.agentStarted(open.value.id));
  return InfraFailure.make({
    message: "The orchestrator stopped during the attempt",
    cause: new Error("attempt interrupted by orchestrator restart"),
    ...(cut && { cutBeforeAgentStarted: true }),
  });
});

/** Returns the `RunStore` operations that start and finish Attempts and park Runs for approval. */
export const attemptOperations = Effect.gen(function* () {
  const database = yield* RunDatabase;
  const bus = yield* ChangeBus;
  const codec = yield* TranscriptCodec;
  const inTransaction = runTransaction(database, bus, codec);

  const parkForApproval = Effect.fn("RunStore.parkForApproval")(function* (runId: RunId) {
    yield* Effect.annotateCurrentSpan({ runId });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.snapshot(runId);
        if (current.run.state._tag !== "Pending") return current.run.state;
        const waiting = RunState.awaitApproval(current.run.state);
        yield* tx.updateState(runId, waiting);
        return waiting;
      }),
    );
  }, persistence("park run for approval"));

  // Runs in the caller's transaction, so Attempt, Run, Step, and outbox writes commit or roll
  // back together.
  const applyFinish = Effect.fn("RunStore.applyFinish")(function* (
    tx: RunQueries,
    runId: RunId,
    decision: FinishDecision,
  ) {
    yield* Effect.annotateCurrentSpan({ runId });
    if (decision._tag === "Unchanged") {
      yield* Effect.logInfo("Attempt completion ignored", { runId, reason: decision.reason });
      return;
    }
    const { attempt, outcome } = decision;
    yield* Effect.annotateCurrentSpan({ attemptId: attempt.id });
    const fields = {
      runId,
      attemptId: attempt.id,
      number: attempt.number,
      decision: decision._tag,
    };
    yield* Effect.logInfo(
      "Attempt completion decided",
      Match.valueTags(outcome, {
        Failed: ({ failure }) => ({
          ...fields,
          failure: failure._tag,
          cutBeforeAgentStarted: isCutBeforeAgentStarted(failure),
        }),
        Succeeded: () => fields,
        AwaitingCi: () => fields,
      }),
    );
    const endedAt = yield* DateTime.now;
    yield* tx.closeAttempt(attempt.id, outcome, endedAt);
    if (decision._tag === "RunSucceeded" || decision._tag === "RunAwaitingCi") {
      const result = StepResult.make({ ...decision.result, attemptId: Option.some(attempt.id) });
      yield* tx.recordAttemptResult(attempt.id, result);
      yield* tx.updateStepResult(runId, attempt.stepName, result);
    } else if (Option.isSome(decision.harvested)) {
      yield* tx.recordAttemptResult(
        attempt.id,
        StepResult.make({ ...decision.harvested.value, attemptId: Option.some(attempt.id) }),
      );
    }
    if (decision._tag === "RetryAttempt") {
      yield* tx.activity.appendForRun(runId, {
        event: {
          type: "attempt.failed",
          details: { number: attempt.number, failure: decision.outcome.failure._tag },
        },
        at: endedAt,
        actor: Option.some({ kind: "agent", name: attempt.agent }),
      });
      return;
    }
    yield* tx.updateState(runId, decision.state, endedAt);
  });

  // The Event queued during the Attempt is usually the Agent's own question or blocker comment,
  // so it becomes the suppressed state.
  const suppressForOperator = Effect.fn("RunStore.suppressForOperator")(function* (
    tx: RunQueries,
    current: RunSnapshot,
    stop: OperatorStop,
    suppression: StopSuppression,
  ) {
    const runId = current.run.id;
    const queuedRun = yield* tx.queuedOn(current.run.loop, current.itemKey);
    const queued = Option.map(queuedRun, ({ submission }) => submission.event.id);
    const fields = { runId, loop: current.run.loop, itemKey: current.itemKey, stop, suppression };
    if (
      yield* tx.loopItems.startSuppression(
        current.run.loop,
        current.itemKey,
        runId,
        current.event.id,
        queued,
        suppression,
      )
    ) {
      yield* Effect.logInfo("Agent stopped for the operator; its Loop suppresses the Item", {
        ...fields,
        suppressedEventId: Option.getOrElse(queued, () => "none yet"),
      });
      return;
    }
    yield* Effect.logInfo(
      "Agent stopped for the operator, but nothing is suppressed; the Loop last saw the Item not matching",
      fields,
    );
  });

  const executionOf = (
    current: RunSnapshot,
    {
      attempt,
      state,
      resume,
      reattach,
    }: Pick<StepExecution, "attempt" | "resume" | "reattach"> & {
      readonly state: RunState.Running;
    },
  ) =>
    StepExecution.make({
      attempt,
      event: current.event,
      run: Run.make({
        id: current.run.id,
        eventId: current.run.eventId,
        loop: current.run.loop,
        state,
        openedAt: current.run.openedAt,
      }),
      itemKey: current.itemKey,
      step: current.step,
      repository: current.repository,
      revision: current.revision,
      task: current.task,
      agent: current.agent,
      permissions: current.permissions,
      resume,
      reattach,
      requiresCi: Option.isSome(current.ciPolicy),
    });

  const beginAttempt = Effect.fn("RunStore.beginAttempt")(function* (
    runId: RunId,
    worker: WorkerName,
    kind: WorkerKind,
    live: Option.Option<AttemptId>,
    reservedFor?: Agent,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, worker, workerKind: kind });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.snapshot(runId);
        const requested = yield* tx.nextStart(runId);
        const interruption = yield* restartInterruption(tx, current);
        const decision = decideBeginAttempt(current, interruption, live, requested);
        if (decision._tag === "RunClosed") {
          yield* Effect.logInfo("Attempt start skipped", { runId, state: decision.state._tag });
          return RunClosed.make();
        }
        if (decision._tag === "RunFailed") {
          yield* applyFinish(tx, runId, decision);
          return AttemptRecoveryFailed.make();
        }
        if (decision._tag === "ReattachAttempt") {
          const { attempt } = decision;
          yield* Effect.annotateCurrentSpan({ attemptId: attempt.id });
          if (attempt.worker !== worker) {
            // The Run reserves a slot on the Attempt's own Worker (#177), so a lease on another
            // Worker is a `StepExecutor` defect.
            yield* Effect.logError(
              "Reattached Attempt keeps its own Worker, not the reserved one",
              {
                runId,
                attemptId: attempt.id,
                worker: attempt.worker,
                reservedWorker: worker,
              },
            );
          }
          return AttemptStarted.make({
            execution: executionOf(current, {
              attempt,
              state: decision.state,
              resume: decision.resume,
              reattach: true,
            }),
            startEffectsOwner: startEffectsOwner(current.attempts, attempt.id),
          });
        }
        if (reservedFor !== undefined && !Equal.equals(current.agent, reservedFor)) {
          yield* Effect.logInfo(
            "An operator retry changed the Run's agent after the Run reserved its Worker slot; the Run reserves again",
            { runId, worker, reservedFor: reservedFor.name, agent: current.agent.name },
          );
          return AgentAmended.make();
        }
        if (Option.isSome(decision.interrupted)) {
          yield* applyFinish(tx, runId, decision.interrupted.value);
        }
        if (current.run.state._tag !== decision.state._tag) {
          yield* tx.updateState(runId, decision.state);
        }
        const attemptId = AttemptId.make(`${runId}/${current.step.name}/${decision.number}`);
        const startedAt = yield* DateTime.now;
        const attempt = Attempt.make({
          id: attemptId,
          runId,
          stepName: current.step.name,
          worker,
          workerKind: Option.some(kind),
          number: decision.number,
          brain: current.agent.brain,
          task: current.task,
          agent: current.agent.name,
          operatorIntervened: false,
          parentModel: Option.none(),
          startedAt,
          outcome: Option.none(),
          endedAt: Option.none(),
          salvage: Option.none(),
          start: Option.some(decision.start),
          reattachedAt: Option.none(),
        });
        yield* tx.addAttempt(attempt);
        const { attempts } = yield* tx.snapshot(runId);
        const effectsOwner = startEffectsOwner(attempts, attemptId);
        // The owner of the start effects recorded their moment when it started.
        if (effectsOwner === attemptId) yield* tx.recordMoment(runId, "start");
        if (Option.isSome(requested)) yield* tx.setNextStart(runId, Option.none());
        yield* Effect.logInfo("Attempt started", {
          runId,
          attemptId,
          number: decision.number,
          worker,
          workerKind: kind,
          start: decision.start._tag,
          startEffectsOwner: effectsOwner,
          resumesFrom: Option.map(decision.resume, ({ ref }) => ref),
        });
        return AttemptStarted.make({
          execution: executionOf(current, {
            attempt,
            state: decision.state,
            resume: decision.resume,
            reattach: false,
          }),
          startEffectsOwner: effectsOwner,
        });
      }),
    );
  }, persistence("begin attempt"));

  const interruptAttempt = Effect.fn("RunStore.interruptAttempt")(function* (
    runId: RunId,
    attemptId: AttemptId,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.snapshot(runId);
        const interruption = yield* restartInterruption(tx, current);
        const decision = decideInterruptAttempt(current, attemptId, interruption);
        yield* applyFinish(tx, runId, decision);
        if (decision._tag === "RetryAttempt") {
          // An operator retry can't be pending while the Attempt is open, so nothing is replaced.
          yield* tx.setNextStart(runId, Option.some(StartedAfterRestart.make()));
        }
        return decision._tag;
      }),
    );
  }, persistence("interrupt attempt"));

  const finishAttempt = Effect.fn("RunStore.finishAttempt")(function* (
    attempt: Attempt,
    result: AttemptResult,
    suppression: StopSuppression,
    { greenLabels, picked }: AttemptEffects,
  ) {
    yield* Effect.annotateCurrentSpan({ runId: attempt.runId, attemptId: attempt.id });
    return yield* inTransaction((tx) =>
      Effect.gen(function* () {
        const current = yield* tx.snapshot(attempt.runId);
        const decision = yield* decideFinishAttempt(
          current,
          attempt.id,
          Result.map(result, (report) =>
            StepResult.make({ ...report, outcome: Option.map(picked, ({ name }) => name) }),
          ),
          current.ciPolicy,
          greenLabels,
        );
        const stop = operatorStop(decision, result);
        if (Option.isSome(stop))
          yield* tx.recordMoment(attempt.runId, stop.value === "question" ? "question" : "blocked");
        if (decision._tag === "RunSucceeded" && Option.isSome(picked)) {
          const { name, declaration } = picked.value;
          yield* tx.recordMoment(attempt.runId, "outcome", Option.some(name));
          if (!declaration.charge) yield* tx.cycles.refundOutcome(attempt.runId, name);
        }
        if (decision._tag === "RunAwaitingCi" && Option.isSome(decision.mergedBase))
          yield* tx.cycles.refund(
            attempt.runId,
            BaseMergeRefund.make({ base: decision.mergedBase.value }),
          );
        yield* applyFinish(tx, attempt.runId, decision);
        if (Option.isSome(stop)) yield* suppressForOperator(tx, current, stop.value, suppression);
        return decision;
      }),
    );
  }, persistence("finish attempt"));

  return { beginAttempt, finishAttempt, interruptAttempt, parkForApproval } as const;
});
