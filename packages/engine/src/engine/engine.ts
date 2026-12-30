import type { TranscriptCodec } from "../store/transcript/codec.ts";
import { StepOutputStore } from "../step-outputs/store.ts";
import type { BillingPools } from "@usine/core/agent/pool";
import type { CiObservation, CiRerunWatch } from "./ci.ts";
import type { CiResolution, WorkflowRerun } from "@usine/core/ci";
import type { CommitSha } from "@usine/core/repository";
import type { ReleaseVersion } from "@usine/core/upgrade";
import type { UpgradeDrain } from "./upgrade.ts";
import { AttentionAcknowledgements } from "../attention/attention.ts";
import { Event } from "@usine/core/event";
import { AttemptId } from "@usine/core/attempt";
import { Intervention } from "@usine/core/attempt/channel";
import { ItemKey } from "@usine/core/item";
import { LoopName, type OutcomeName } from "@usine/core/loop";
import type { OperatorActor } from "@usine/core/operator";
import { RunId } from "@usine/core/run";
import { ApprovalSource } from "@usine/core/run/approval";
import type { WorkerName } from "@usine/core/worker";
import {
  Array as EffectArray,
  Cause,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Ref,
  Result,
  Schedule,
} from "effect";
import { Digest } from "effect/crypto";
import type { RunStoreError } from "./error.ts";
import { RunDatabase } from "../database/database.ts";
import {
  AttemptCancellationError,
  type EnginePersistenceError,
  LeftoversDiscardRejectedError,
  OutcomeLabelsRefusedError,
  RunInterventionRejectedError,
  type RunEngineError,
  RunOperationRejectedError,
} from "./error.ts";
import type { RunSnapshot } from "../run-reader/model.ts";
import { runIdFor, type Submission } from "./submission.ts";
import type { RevokeScope, SubmissionResult } from "@usine/core/run/submission";
import type { RunAgainRequest, RunAgainResult } from "./run-again.ts";
import { plainRetry, type RetryRequest } from "./retry.ts";
import type { TranscriptEntry, TranscriptQuery } from "../transcript.ts";
import { RunStore } from "../store/store.ts";
import { RunReader } from "../run-reader/run-reader.ts";
import { ItemProjectionReader, ItemProjectionWriter } from "../item-projection/item-projection.ts";
import {
  RepositoryLabelProjectionReader,
  RepositoryLabelProjectionWriter,
} from "../repository-label-projection/repository-label-projection.ts";
import { StepExecutor } from "../step-executor.ts";
import { TriggerCondition } from "../trigger-condition.ts";
import { CursorStore } from "../cursor/cursor.ts";
import { LoopControl } from "../loop-control/loop-control.ts";
import { LoopSubscriptions } from "../loop-subscriptions/loop-subscriptions.ts";
import { CycleBudgets } from "../cycle-budget/cycle-budget.ts";
import { ActivityLog } from "../activity/activity.ts";
import { BoardMoves } from "../board-moves/board-moves.ts";
import { PullRequestMerges } from "../pull-request-merges/pull-request-merges.ts";
import { EffectApplications, LoopEffects } from "../effects/effects.ts";
import { EffectRunner, templateRun } from "../effects/runner.ts";
import { pickableAttempt } from "./lifecycle.ts";
import { AttemptAdmission } from "./admission.ts";
import { type CapacityWait, ProviderCapacity } from "./capacity/capacity.ts";
import { RunDriver } from "./run-driver.ts";
import { UnconfirmedStop, UnconfirmedStops } from "./unconfirmed-stops.ts";
import type { AttemptPhase } from "./phase.ts";
import { RunEngineHold } from "./shutdown.ts";

/** The interval between periodic reconciles, which restart open Runs whose fiber stopped. */
export const ReconcileInterval = Context.Reference<Duration.Input>(
  "@usine/engine/ReconcileInterval",
  { defaultValue: () => "3 minutes" },
);

/**
 * How long a handover takes at most: the work that the host ends meanwhile, and the short phases of
 * admitted Attempts.
 */
export const HANDOVER_LIMIT = Duration.minutes(5);

// Operations that commit a Run transition also hand it to the Run's fiber, uninterruptibly, so an
// interrupted caller can't leave a committed transition undriven.
const makeRunEngine = Effect.gen(function* () {
  const startedAt = yield* DateTime.now;
  const store = yield* RunStore;
  const driver = yield* RunDriver;
  const admission = yield* AttemptAdmission;
  const capacity = yield* ProviderCapacity;
  const stepExecutor = yield* StepExecutor;
  const digests = yield* Digest.Digest;
  const labelWriter = yield* LoopEffects;
  const runner = yield* EffectRunner;
  const hold = yield* Effect.serviceOption(RunEngineHold);
  const held = yield* Ref.make(Option.isSome(hold));

  const submit = Effect.fn("RunEngine.submit")(function* (submission: Submission) {
    const requestedRunId = yield* runIdFor(submission).pipe(
      Effect.provideService(Digest.Digest, digests),
    );
    const claim = yield* store.recordAndClaim(submission, requestedRunId);
    // Stop the superseded Run's fiber before starting the new one, so the Item never has two
    // fibers reserving Workers.
    if (Option.isSome(claim.supersededRun)) {
      yield* driver.stop(claim.supersededRun.value);
    }
    if (Option.isSome(claim.openedRun)) {
      yield* driver.launch(claim.openedRun.value);
    }
    return claim.result;
  }, Effect.uninterruptible);

  const approve = Effect.fn("RunEngine.approve")(function* (
    runId: RunId,
    approval: Event,
    source: ApprovalSource,
  ) {
    if (yield* store.approve(runId, approval, source)) {
      yield* Effect.logInfo("Run approved", {
        runId,
        eventId: approval.id,
        channel: source.channel,
        approver: Option.getOrElse(source.approver, () => "none"),
      });
      yield* driver.resume(runId);
      return;
    }
    yield* Effect.logDebug("Approval was already recorded; the Run is unchanged", {
      runId,
      eventId: approval.id,
    });
  }, Effect.uninterruptible);

  const retry = Effect.fn("RunEngine.retry")(function* (
    runId: RunId,
    request: RetryRequest = plainRetry,
  ) {
    const waits = yield* capacity.waits;
    const wait = EffectArray.findFirst(waits, ({ runIds }) => runIds.includes(runId));
    const outcome = yield* store.retry(runId, request, wait);
    if (outcome === "Reopened") {
      yield* driver.resume(runId);
      return;
    }
    if (outcome === "Forced") {
      // A fiber that doesn't wait now takes the retry at its next claim; `launch` keeps it.
      yield* capacity.force(runId);
      if (Option.isSome(request.amendment)) yield* driver.amended(runId);
      yield* driver.launch(runId);
      return;
    }
    yield* Effect.logDebug("Retry changed nothing; the Run already waits for its next Attempt", {
      runId,
    });
  }, Effect.uninterruptible);

  const runAgain = Effect.fn("RunEngine.runAgain")(function* (
    runId: RunId,
    request: RunAgainRequest,
  ) {
    const result = yield* store.runAgain(runId, request);
    if (result._tag === "Claimed") yield* driver.launch(result.runId);
    return result;
  }, Effect.uninterruptible);

  const cancel = Effect.fn("RunEngine.cancel")(function* (runId: RunId) {
    yield* Effect.interruptible(driver.recoveredFor(runId));
    // One transaction determines whether the Run was open and which Attempt was running.
    const outcome = yield* store.cancel(runId);
    if (outcome._tag === "AlreadyClosed") {
      yield* Effect.logDebug("Cancel was a no-op; the run was already closed", { runId });
      return;
    }
    yield* Effect.logInfo("Run canceled", {
      runId,
      openAttempt: Option.match(outcome.openAttempt, {
        onNone: () => "none",
        onSome: ({ id }) => id,
      }),
    });
    // The stop can end the Attempt's execution, and its fiber then frees the slot, so the slot
    // moves to the Attempt first.
    if (Option.isSome(outcome.openAttempt))
      yield* driver.holdSlot(
        UnconfirmedStop.make({
          attemptId: outcome.openAttempt.value.id,
          worker: outcome.openAttempt.value.worker,
          runId,
          loop: outcome.loop,
          itemKey: outcome.itemKey,
          reason: "cancel",
        }),
      );
    // Stop the Attempt before interrupting its fiber; otherwise its parent task stays live
    // waiting for a reattach.
    const handshake = Option.isSome(outcome.openAttempt)
      ? yield* stepExecutor.interrupt(outcome.openAttempt.value.id, "cancel").pipe(Effect.result)
      : Result.succeed(undefined);
    yield* driver.stop(runId);
    // The Attempt's slot, and a checkout that startup kept for a reattach, stay kept, and the
    // queued Event's Run starts no Attempt, until the parent task is confirmed stopped.
    if (Option.isSome(outcome.openAttempt))
      yield* driver.releaseKept(
        UnconfirmedStop.make({
          attemptId: outcome.openAttempt.value.id,
          worker: outcome.openAttempt.value.worker,
          runId,
          loop: outcome.loop,
          itemKey: outcome.itemKey,
          reason: "cancel",
        }),
      );
    yield* driver.continueWithNewest(runId);
    if (Option.isSome(outcome.openAttempt) && Result.isFailure(handshake)) {
      return yield* AttemptCancellationError.make({
        attemptId: outcome.openAttempt.value.id,
        cause: handshake.failure,
      });
    }
  }, Effect.uninterruptible);

  const intervene = Effect.fn("RunEngine.intervene")(function* (
    runId: RunId,
    attemptId: AttemptId,
    intervention: Intervention,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId, action: intervention.action._tag });
    const current = yield* store.snapshot(runId);
    const active = current.attempts.at(-1);
    if (
      current.run.state._tag !== "Running" ||
      active?.id !== attemptId ||
      Option.isSome(active.outcome)
    ) {
      yield* Effect.logInfo("Operator input rejected for an inactive Attempt", {
        runId,
        attemptId,
      });
      return yield* RunInterventionRejectedError.make({
        runId,
        attemptId,
        message: "This attempt is no longer running",
      });
    }
    if (yield* Ref.get(held)) {
      yield* Effect.logInfo("Operator input rejected while the host holds startup recovery", {
        runId,
        attemptId,
      });
      return yield* RunInterventionRejectedError.make({
        runId,
        attemptId,
        message:
          "usine restarted and hasn't reached this attempt yet. Try again once the run no longer reconnects.",
      });
    }
    yield* stepExecutor.intervene(attemptId, intervention).pipe(
      Effect.mapError((error) =>
        RunInterventionRejectedError.make({
          runId,
          attemptId,
          message: Match.valueTags(error, {
            RunawayFailure: () => "The attempt reached its runaway limit",
            ChildSessionBudgetFailure: () => "The attempt reached its child-session budget",
            QuestionFailure: () => "The attempt ended with a question for the operator",
            BlockedFailure: ({ message }) => message,
            GitHubPushFailure: ({ message }) => message,
            InfraFailure: ({ message }) => message,
            ProviderCapacityFailure: ({ message }) => message,
            DefectFailure: ({ message }) => message,
            AgentFailure: ({ message }) => message,
            ConfigurationFailure: ({ message }) => message,
            MissingLabelsFailure: ({ message }) => message,
          }),
        }),
      ),
      Effect.tapError((error) =>
        Effect.logWarning("Operator input delivery failed", {
          runId,
          attemptId,
          message: error.message,
        }),
      ),
    );
  });

  const resolveFailure = Effect.fn("RunEngine.resolveFailure")(function* (
    runId: RunId,
    attemptId: AttemptId,
    operator: Option.Option<OperatorActor>,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId });
    if (!(yield* store.resolveFailure(runId, attemptId, operator))) return;
    yield* Effect.logInfo(
      "The operator resolved the Agent's question or blocker; the Item's queued Events get their turn",
      {
        runId,
        attemptId,
      },
    );
    yield* driver.continueWithNewest(runId);
  }, Effect.uninterruptible);

  const pickOutcome = Effect.fn("RunEngine.pickOutcome")(function* (
    runId: RunId,
    attemptId: AttemptId,
    outcome: OutcomeName,
    operator: Option.Option<OperatorActor>,
  ) {
    yield* Effect.annotateCurrentSpan({ runId, attemptId, outcome });
    const current = yield* store.snapshot(runId);
    const fields = { runId, attemptId, loop: current.run.loop, outcome };
    const rejected = (reason: string) =>
      Effect.logInfo("Outcome pick rejected", { ...fields, reason }).pipe(
        Effect.andThen(
          RunOperationRejectedError.make({
            runId,
            operation: "pickOutcome",
            state: current.run.state._tag,
          }),
        ),
      );
    const picked = pickableAttempt(current, attemptId, outcome);
    if (Result.isFailure(picked)) return yield* rejected(picked.failure);
    const outcomes = yield* labelWriter.outcomes(current.run.loop);
    const declared = Option.flatMap(outcomes, (declaredOutcomes) =>
      Option.fromUndefinedOr(declaredOutcomes[outcome]),
    );
    if (Option.isNone(declared)) return yield* rejected("The Loop no longer declares the outcome");
    const run = templateRun(current, attemptId);
    const context = yield* labelWriter.context(run, "outcome", Option.some(outcome));
    const effects = yield* labelWriter.declared(run, context, false);
    yield* runner
      .apply(
        Option.getOrElse(effects, () => []),
        run,
        context,
        "operator",
      )
      .pipe(
        Effect.mapError(({ message }) =>
          OutcomeLabelsRefusedError.make({
            runId,
            outcome,
            message: `usine couldn't apply the labels of outcome ${outcome}: ${message}`,
          }),
        ),
      );
    yield* store.pickOutcome(runId, attemptId, outcome, operator, declared.value);
    yield* driver.continueWithNewest(runId);
  }, Effect.uninterruptible);

  const revoke = Effect.fn("RunEngine.revoke")(function* (
    loop: LoopName,
    itemKey: ItemKey,
    scope: RevokeScope = "all",
  ) {
    yield* Effect.annotateCurrentSpan({ loop, itemKey, scope });
    const revoked = yield* store.revoke(loop, itemKey, scope);
    yield* Effect.forEach(revoked, driver.stop, { concurrency: "unbounded", discard: true });
    if (revoked[0] !== undefined) yield* driver.continueWithNewest(revoked[0]);
    return revoked;
  }, Effect.uninterruptible);

  const inspect = Effect.fn("RunEngine.inspect")(function* (runId: RunId) {
    return yield* store.snapshot(runId);
  });

  const transcript = Effect.fn("RunEngine.transcript")(function* (query: TranscriptQuery) {
    return yield* store.transcript(query);
  });

  const discardLeftovers = Effect.fn("RunEngine.discardLeftovers")(function* (worker: WorkerName) {
    yield* Effect.annotateCurrentSpan({ worker });
    yield* driver.recovered;
    if ((yield* stepExecutor.workers).includes(worker)) {
      const running = yield* store.openAttempts(worker);
      yield* Effect.logInfo(
        "Leftovers kept; the Worker is configured or still runs Attempts, so its Attempts stay tracked",
        { worker, running },
      );
      return yield* LeftoversDiscardRejectedError.make({ worker, running });
    }
    const attempts = yield* store.discardLeftovers(worker);
    yield* Effect.logInfo(
      "Discarded the leftovers of the Attempts on a Worker that is not configured; startup no longer reconciles them",
      { worker, attempts: attempts.length },
    );
    yield* stepExecutor.discard(worker, attempts);
    return attempts.length;
  });

  const scheduleEffects = runner.schedule.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => Effect.logError("Could not schedule effects", { cause }),
    ),
    Effect.andThen(Effect.sleep("1 second")),
    Effect.forever,
    Effect.forkScoped,
  );
  const interval = yield* ReconcileInterval;
  const reconcilePeriodically = Effect.sleep(interval).pipe(
    Effect.andThen(driver.reconcile),
    Effect.tapError((error) =>
      Effect.logError("Periodic Run reconcile failed; the next one tries again", {
        errorTag: error._tag,
      }),
    ),
    Effect.ignore,
    Effect.forever,
    Effect.forkScoped,
  );
  // Startup reconciliation runs here because this layer is memoized; `Layer.tap` would run it
  // once per service the engine is provided to.
  if (Option.isNone(hold)) {
    yield* driver.recoverWorkspaces;
    yield* scheduleEffects;
    yield* driver.reconcile;
    yield* reconcilePeriodically;
  } else {
    /** Nothing waits for a held recovery, so it tries again instead of failing the startup. */
    const persistently = <A, R>(recovery: Effect.Effect<A, RunStoreError, R>) =>
      recovery.pipe(
        Effect.tapError((error) =>
          Effect.logError("Held startup recovery failed; trying again", {
            errorTag: error._tag,
            message: error.message,
          }),
        ),
        Effect.retry(Schedule.spaced("5 seconds")),
        Effect.orDie,
      );
    yield* Effect.logInfo("The host holds startup recovery; the engine touches no Attempt");
    yield* Effect.gen(function* () {
      yield* hold.value;
      yield* Ref.set(held, false);
      yield* Effect.logInfo("The host released startup recovery");
      yield* persistently(driver.recoverWorkspaces);
      yield* scheduleEffects;
      yield* persistently(driver.reconcile);
      yield* reconcilePeriodically;
    }).pipe(Effect.forkScoped);
  }

  const settleCi = Effect.fn("RunEngine.settleCi")(function* (
    runId: RunId,
    head: CommitSha,
    resolution: CiResolution,
  ) {
    if (yield* store.settleCi(runId, head, resolution)) yield* driver.continueWithNewest(runId);
  }, Effect.uninterruptible);

  return {
    awaitingCi: store.awaitingCi,
    expireCiRerunWatches: store.expireCiRerunWatches,
    watchCiRerun: store.watchCiRerun,
    settleCi,
    approve,
    cancel,
    discardLeftovers,
    drain: admission.drain,
    handover: (meanwhile: Effect.Effect<void>) => admission.handover(HANDOVER_LIMIT, meanwhile),
    startedAt,
    attemptPhases: admission.phases,
    deferForUpgrade: admission.deferForUpgrade,
    waitForUpgrade: admission.waitForUpgrade,
    cancelUpgrade: admission.cancelUpgrade,
    upgradeDrain: admission.upgradeDrain,
    capacityWaits: capacity.waits,
    inspect,
    intervene,
    reconcile: driver.reconcile,
    admitCiFixes: driver.admitCiFixes,
    retry,
    resolveFailure,
    pickOutcome,
    revoke,
    runAgain,
    submit,
    transcript,
  } as const;
});

/** The service that records Events and drives their Runs through approval, execution, retry, and cancellation. */
export class RunEngine extends Context.Service<
  RunEngine,
  {
    /** Returns persisted CI waits and active rerun watches without changing them. */
    readonly awaitingCi: Effect.Effect<ReadonlyArray<CiObservation>, EnginePersistenceError>;
    /** Removes and returns watches past their deadline, leaving the failures unresolved. */
    readonly expireCiRerunWatches: Effect.Effect<
      ReadonlyArray<CiRerunWatch>,
      EnginePersistenceError
    >;
    /** Watches unresolved incomplete CI waits for this workflow and commit again. */
    readonly watchCiRerun: (
      request: WorkflowRerun,
      head: CommitSha,
    ) => Effect.Effect<void, RunStoreError>;
    /** Settles this head once. Stale observations leave the run unchanged. */
    readonly settleCi: (
      runId: RunId,
      head: CommitSha,
      resolution: CiResolution,
    ) => Effect.Effect<void, RunEngineError>;
    /** Stops admitting Attempts, including retries, and waits for admitted Attempts to finish. Admission stays closed until restart. */
    readonly drain: Effect.Effect<void>;
    /**
     * Stops admitting Attempts, runs `meanwhile`, and then waits for the Attempts that prepare,
     * reattach, or finish, including those whose agent finished during `meanwhile`. Takes at most
     * `HANDOVER_LIMIT` in total. Doesn't wait for running agents: the caller then closes the
     * runtime, which stops them, and the next start resumes them.
     */
    readonly handover: (meanwhile: Effect.Effect<void>) => Effect.Effect<void>;
    /** When this engine started. An earlier process left the open Attempts that began before. */
    readonly startedAt: DateTime.Utc;
    /** What each admitted Attempt does now, by its Run. */
    readonly attemptPhases: Effect.Effect<ReadonlyMap<RunId, AttemptPhase>>;
    /** Defers reservations and new attempts for an upgrade that doesn't wait for admitted ones. */
    readonly deferForUpgrade: (target: ReleaseVersion) => Effect.Effect<void>;
    /** Defers reservations and new attempts while admitted attempts finish. */
    readonly waitForUpgrade: (target: ReleaseVersion) => Effect.Effect<void>;
    /** Reopens upgrade admission without reopening a process shutdown. */
    readonly cancelUpgrade: Effect.Effect<void>;
    /** The pending upgrade and the runs it defers in this process. */
    readonly upgradeDrain: Effect.Effect<Option.Option<UpgradeDrain>>;
    /** The capacity groups at capacity in this process and the Runs that wait for them. */
    readonly capacityWaits: Effect.Effect<ReadonlyArray<CapacityWait>>;
    /** Records the approval Event and its source, and opens the Run's approval gate. A repeated approval keeps the first source. */
    readonly approve: (
      runId: RunId,
      approval: Event,
      source: ApprovalSource,
    ) => Effect.Effect<void, RunEngineError>;
    /**
     * Cancels an open Run and interrupts its active Attempt; does nothing for a closed Run. If the
     * Attempt's parent task can't be confirmed stopped, fails with `AttemptCancellationError`, and
     * until a reconcile confirms the stop, the Attempt keeps its Worker slot (#475) and no Run of
     * the Loop on the Item starts an Attempt (#523).
     */
    readonly cancel: (runId: RunId) => Effect.Effect<void, RunEngineError>;
    /**
     * Stops reconciling the Attempts recorded on `worker`, then removes with
     * `StepExecutor.discard` what they left outside their checkouts, and returns the number of
     * Attempts marked. Leaves their checkouts in place. Fails with
     * `LeftoversDiscardRejectedError` if `worker` is in `StepExecutor.workers`.
     */
    readonly discardLeftovers: (
      worker: WorkerName,
    ) => Effect.Effect<number, RunEngineError | LeftoversDiscardRejectedError>;
    /** Returns the Run's state, effective task and Agent, Step result, and Attempt history. */
    readonly inspect: (runId: RunId) => Effect.Effect<RunSnapshot, RunEngineError>;
    /** Sends operator input to `attemptId`. Fails with `RunInterventionRejectedError` if it isn't the Run's running Attempt. */
    readonly intervene: (
      runId: RunId,
      attemptId: AttemptId,
      intervention: Intervention,
    ) => Effect.Effect<void, RunEngineError>;
    /**
     * Starts a fiber for every open Run without one, except Runs waiting for approval, and opens the
     * queued Events that no closed Run continued, and retries the parent task stops that a cancel,
     * a failed Attempt, or startup couldn't confirm. A Run whose Loop and Item have an unconfirmed
     * stop starts no Attempt until a reconcile confirms it. Runs at startup and every
     * `ReconcileInterval`.
     */
    readonly reconcile: Effect.Effect<void, RunEngineError>;
    /**
     * Admits, as `reconcile` does, the queue of every Loop and Item without an open Run whose newest
     * queued Event is a CI fix. When that fix no longer matches, the Item's next queued Event is
     * rechecked, and a trigger match among them can open its Run. Returns the opened Runs.
     */
    readonly admitCiFixes: Effect.Effect<ReadonlyArray<RunId>, RunEngineError>;
    /**
     * Marks the current failed Attempt as resolved without changing its outcome. If the Attempt
     * stopped with a question or blocker, the Loop evaluates the Item's queued Events again.
     */
    readonly resolveFailure: (
      runId: RunId,
      attemptId: AttemptId,
      operator: Option.Option<OperatorActor>,
    ) => Effect.Effect<void, RunEngineError>;
    /**
     * Ends the failed Run whose latest Attempt, `attemptId`, reported success without an outcome
     * that usine could apply, with the operator's pick: applies the labels that the current Loop
     * declares for `outcome`, records it on the Attempt's report, resolves the failure, and closes
     * the Run as succeeded. Fails with `RunOperationRejectedError` when the Run doesn't offer the
     * outcome anymore, and with `OutcomeLabelsRefusedError`, leaving the Run failed, when GitHub
     * refuses the labels.
     */
    readonly pickOutcome: (
      runId: RunId,
      attemptId: AttemptId,
      outcome: OutcomeName,
      operator: Option.Option<OperatorActor>,
    ) => Effect.Effect<void, RunEngineError>;
    /**
     * Requests another Attempt for a failed Run with its existing Event, applying the request's
     * task and Agent if set. A Run that waits after a capacity refusal, or that waits for its
     * capacity group without an Attempt, starts its next Attempt now, which tests the group. The
     * Attempt records the request as its start reason.
     */
    readonly retry: (runId: RunId, request?: RetryRequest) => Effect.Effect<void, RunEngineError>;
    /**
     * Opens a new Run for the Item state of a succeeded or canceled Run, with the request's task
     * and Agent, as an operator Event. The Item's cycle budget and the Loop's approval gate apply.
     */
    readonly runAgain: (
      runId: RunId,
      request: RunAgainRequest,
    ) => Effect.Effect<RunAgainResult, RunEngineError>;
    /** Cancels unstarted Runs and discards queued Events; open-PR scope preserves only CI fixes for its observed failing head. Running Attempts continue. */
    readonly revoke: (
      loop: LoopName,
      itemKey: ItemKey,
      scope?: RevokeScope,
    ) => Effect.Effect<ReadonlyArray<RunId>, RunEngineError>;
    /**
     * Records a matching Event and claims its Run, or queues it behind the Item's running Attempt.
     * Deduplicates repeated Events.
     */
    readonly submit: (submission: Submission) => Effect.Effect<SubmissionResult, RunEngineError>;
    /** Returns the requested part of an Attempt's transcript, in append order. */
    readonly transcript: (
      query: TranscriptQuery,
    ) => Effect.Effect<ReadonlyArray<TranscriptEntry>, RunEngineError>;
  }
>()("@usine/engine/engine/engine/RunEngine") {}

/**
 * Returns the engine layers on `database`, which stores all durable Run state. Requires `Digest`
 * for Run IDs, `StepExecutor` for Workers, `TriggerCondition` to re-check queued Events, and
 * `LoopEffects` to read Loops' label changes and outcomes and apply them.
 */
export const layerWithDatabase = <DatabaseError, DatabaseRequirements>(
  database: Layer.Layer<
    RunDatabase | StepOutputStore | TranscriptCodec,
    DatabaseError,
    DatabaseRequirements
  >,
): Layer.Layer<
  | ActivityLog
  | AttentionAcknowledgements
  | BoardMoves
  | PullRequestMerges
  | CursorStore
  | CycleBudgets
  | ItemProjectionReader
  | ItemProjectionWriter
  | LoopControl
  | EffectApplications
  | EffectRunner
  | LoopSubscriptions
  | RepositoryLabelProjectionReader
  | RepositoryLabelProjectionWriter
  | RunEngine
  | RunReader
  | StepOutputStore
  | UnconfirmedStops,
  RunEngineError | DatabaseError,
  | BillingPools
  | Digest.Digest
  | LoopEffects
  | StepExecutor
  | TriggerCondition
  | DatabaseRequirements
> => {
  const store = RunStore.layer.pipe(Layer.provide(database));
  const itemWriter = ItemProjectionWriter.layer.pipe(Layer.provide(database));
  const controls = LoopControl.layer.pipe(Layer.provide(database));
  const labelRecords = EffectApplications.layer.pipe(Layer.provide(database));
  const runner = EffectRunner.layer.pipe(Layer.provide(store), Layer.provide(database));
  const driver = RunDriver.layer.pipe(
    Layer.provide(runner),
    Layer.provideMerge(store),
    Layer.provideMerge(AttemptAdmission.layer),
    Layer.provideMerge(ProviderCapacity.layer),
    Layer.provide(itemWriter),
    Layer.provide(controls),
    Layer.provide(labelRecords),
    Layer.provide(database),
  );
  const runEngine = Layer.mergeAll(
    Layer.effect(RunEngine, makeRunEngine),
    Layer.effect(
      UnconfirmedStops,
      Effect.gen(function* () {
        const running = yield* RunDriver;
        return UnconfirmedStops.of({ list: running.unconfirmedStops });
      }),
    ),
  ).pipe(Layer.provide(driver), Layer.provide(runner));
  return Layer.mergeAll(
    runEngine,
    runner,
    Layer.effect(StepOutputStore, StepOutputStore).pipe(Layer.provide(database)),
    ActivityLog.layer.pipe(Layer.provide(database)),
    AttentionAcknowledgements.layer.pipe(Layer.provide(database)),
    BoardMoves.layer.pipe(Layer.provide(database)),
    PullRequestMerges.layer.pipe(Layer.provide(database)),
    CycleBudgets.layer.pipe(Layer.provide(database)),
    RunReader.layer.pipe(Layer.provide(database)),
    CursorStore.layer.pipe(Layer.provide(database)),
    ItemProjectionReader.layer.pipe(Layer.provide(database)),
    itemWriter,
    labelRecords,
    RepositoryLabelProjectionReader.layer.pipe(Layer.provide(database)),
    RepositoryLabelProjectionWriter.layer.pipe(Layer.provide(database)),
    controls,
    LoopSubscriptions.layer.pipe(Layer.provide(database)),
  );
};

export type { CiObservation, CiRerunWatch } from "./ci.ts";
export { Submission, ciFixDedupKey } from "./submission.ts";
export {
  type RevokeScope,
  Claimed,
  Queued,
  Suppressed,
  Ignored,
  CycleBlocked,
  IgnoreReason,
  SubmissionResult,
} from "@usine/core/run/submission";
export { RunAgainRequest, RunAgainResult } from "./run-again.ts";
export { RetryRequest } from "./retry.ts";
export {
  type ConfigurationHoldFacts,
  failedOnConfiguration,
  holdsForConfiguration,
} from "./lifecycle.ts";
export { RunEngineHold, RunEngineShutdown } from "./shutdown.ts";
export { type AttemptPhase, isShort } from "./phase.ts";
export { UnconfirmedStop, UnconfirmedStops } from "./unconfirmed-stops.ts";
export {
  RunNotFoundError,
  OutcomeLabelsRefusedError,
  RunOperationRejectedError,
  RunRetryBlockedError,
  EnginePersistenceError,
  AttemptCancellationError,
  RunInterventionRejectedError,
  LeftoversDiscardRejectedError,
  RunStoreError,
  RunEngineError,
} from "./error.ts";

export { UpgradeDrain, UpgradeWait } from "./upgrade.ts";
export { CapacityWait, CredentialHolders } from "./capacity/capacity.ts";
