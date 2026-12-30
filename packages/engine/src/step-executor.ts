import type {
  AttemptRecovery,
  RecoveredLeftovers,
  RecoverySink,
} from "@usine/core/attempt/salvage";
import { Agent } from "@usine/core/agent";
import { Attempt, AttemptTask, type AttemptId, type StopReason } from "@usine/core/attempt";
import { SalvagePushed } from "@usine/core/attempt/salvage";
import { Event } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopPermissions } from "@usine/core/loop";
import { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import { Run, type RunId } from "@usine/core/run";
import { Step } from "@usine/core/step";
import { type Brand, Schema, Context, Effect, type Option, type Result } from "effect";
import type * as AttemptChannel from "@usine/core/attempt/channel";
import type { AttemptFailure } from "@usine/core/attempt/failure";
import type { WorkerKind, WorkerName } from "@usine/core/worker";
import type { StepCompletion } from "@usine/core/step/result";
import type { Submission } from "./engine/submission.ts";

/** The saved Event, effective task and Agent, and Step of one Attempt. */
export class StepExecution extends Schema.Class<
  StepExecution,
  Brand.Brand<"@usine/engine/step-executor/StepExecution">
>("@usine/engine/StepExecution")({
  /** The saved attempt to execute or reattach, including its worker assignment. */
  attempt: Attempt,
  /** The run's original event and payload slice; retries retain this input. */
  event: Event,
  /** The run whose step this attempt tries. */
  run: Run,
  /** The item that started the run. */
  itemKey: ItemKey,
  /** The saved step to execute and record a result for. */
  step: Step,
  /** The managed repo to check out on the assigned worker. */
  repository: RepositoryName,
  /** The repository revision to resolve for the checkout when no salvage overrides it. */
  revision: RepositoryRevision,
  /** The effective task for this attempt, including any edit-and-retry amendment. */
  task: AttemptTask,
  /** The agent definition for this attempt, including its persona and brain spec. */
  agent: Agent,
  /** The Attempt's access to `repository`, from the Run's Loop. */
  permissions: LoopPermissions,
  /** The newest pushed salvage of an earlier Attempt of the Run, which the checkout resumes from. */
  resume: Schema.Option(SalvagePushed),
  /** Whether to reattach to the Attempt's live parent task instead of starting it. */
  reattach: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(false))),
  /** Whether the Run has a CI policy, so the Attempt's pull request must be verified on origin. */
  requiresCi: Schema.Boolean,
}) {}

/** A reservation of one Worker slot for an Attempt, freed by `release`. */
export interface WorkerLease {
  /** The worker whose capacity is reserved for the attempt. */
  readonly worker: WorkerName;
  /** The kind of `worker`, which the Run records on an Attempt it starts there. */
  readonly kind: WorkerKind;
  /** Frees the reserved slot after execution or recovery; the lease owner must run this effect. */
  readonly release: Effect.Effect<void>;
}

/**
 * The channel sink for one execution. The executor runs `checkoutAcquired` after preparing the
 * checkout and before launching the Attempt; from then on, it salvages and releases the
 * checkout. Before that, the engine reconciles a kept checkout through `StepExecutor.recover`
 * (#180).
 */
export interface ExecutionSink extends AttemptChannel.Sink {
  /**
   * Records that checkout preparation succeeded and the executor is responsible for salvage and
   * release; run before launching the attempt.
   */
  readonly checkoutAcquired: Effect.Effect<void>;
}

/** The service that runs Attempts on Workers. */
export class StepExecutor extends Context.Service<
  StepExecutor,
  {
    /**
     * The configured Workers, plus each removed Worker until its last Attempt ends. The engine
     * calls `recover` only for Attempts on these Workers.
     */
    readonly workers: Effect.Effect<ReadonlyArray<WorkerName>>;
    /**
     * Returns whether the Attempt's parent task survived an orchestrator restart: it still runs,
     * or it finished and its result is still on the Worker. `interrupt` has no parent task to stop for
     * an Attempt that isn't live.
     */
    readonly isLive: (attemptId: AttemptId) => Effect.Effect<boolean, AttemptFailure>;
    /**
     * Returns the result that an open Attempt's parent task stored before an orchestrator restart,
     * or `None` if nothing was stored.
     */
    readonly outcome: (
      attemptId: AttemptId,
    ) => Effect.Effect<
      Option.Option<Result.Result<StepCompletion, AttemptFailure>>,
      AttemptFailure
    >;
    /**
     * Reconciles the checkout of an Attempt that no Run reattaches, recording its salvage before
     * releasing it. Stops a live parent task first, and fails, leaving the checkout, if it can't
     * confirm the stop. For an open Attempt whose parent task failed before a launch recorded it,
     * also records the comments the Attempt posted on the Run's Item. Returns `gone` if neither
     * the Attempt's machine nor its checkout is left.
     */
    readonly recover: <E>(
      attempt: AttemptRecovery,
      record: RecoverySink<E>,
    ) => Effect.Effect<RecoveredLeftovers, E | AttemptFailure>;
    /**
     * Stops the Attempt's work for `reason`, including a parent task that survived a restart. Fails
     * if the parent task can't be confirmed stopped. The engine also calls it after `execute`
     * fails, and keeps the Attempt's Worker slot while it fails (#512). Once a stop is confirmed,
     * the executor salvages and removes a checkout that it kept while the stop was unconfirmed
     * (#523).
     */
    readonly interrupt: (
      attemptId: AttemptId,
      reason: StopReason,
    ) => Effect.Effect<void, AttemptFailure>;
    /** Sends a non-terminal operator action to a live session of the Attempt. */
    readonly intervene: (
      attemptId: AttemptId,
      intervention: AttemptChannel.Intervention,
    ) => Effect.Effect<void, AttemptFailure>;
    /**
     * Waits for a Worker slot for the next Attempt of `runId` and returns its lease, which the
     * caller releases. If `worker` is set, waits for a slot on that Worker only (#177). The agent
     * of `submission` is the one that the Attempt runs, which an operator retry can have changed
     * since the Run opened.
     */
    readonly reserve: (
      runId: RunId,
      submission: Submission,
      worker: Option.Option<WorkerName>,
    ) => Effect.Effect<WorkerLease, AttemptFailure>;
    /**
     * Takes a slot on `worker` immediately for `attemptId`, an Attempt that already runs there,
     * even if no slot is free, so the Worker can exceed its capacity until enough Attempts end
     * (#177). On a Worker that creates a machine per Attempt, the lease holds that Attempt's
     * machine (#550).
     */
    readonly occupy: (worker: WorkerName, attemptId: AttemptId) => Effect.Effect<WorkerLease>;
    /**
     * Removes the Worker resources that no Attempt holds, such as the machines that a provisioned
     * Worker created for Attempts of an earlier process (#550), or the Codex homes that a crash
     * left on an SSH Worker. The engine runs it after startup recovery and at each reconcile.
     * Never fails; the executor logs what it couldn't remove.
     */
    readonly sweep: Effect.Effect<void>;
    /**
     * Removes what `attempts`, whose leftovers the operator discarded, left on `worker` outside
     * their checkouts, such as their Codex homes on an SSH Worker. `worker` isn't in `workers`.
     * The engine runs it after it stops tracking the Attempts. Never fails; the executor logs
     * what it couldn't remove.
     */
    readonly discard: (
      worker: WorkerName,
      attempts: ReadonlyArray<AttemptId>,
    ) => Effect.Effect<void>;
    /**
     * Runs the reserved Attempt, or reattaches to it if `execution.reattach` is set, records channel
     * activity through `io`, and returns its result. Runs `io.checkoutAcquired` after preparing the
     * checkout, and never if preparation fails.
     */
    readonly execute: (
      execution: StepExecution,
      io: ExecutionSink,
    ) => Effect.Effect<StepCompletion, AttemptFailure>;
  }
>()("@usine/engine/step-executor/StepExecutor") {}

/**
 * The checks that the host runs of its Workers at startup. The engine reconciles the Attempts on a
 * Worker once that Worker's check ends. Without a host's checks, every Worker has answered.
 */
export const WorkerStartupChecks = Context.Reference<{
  /**
   * Completes once the startup check of `worker` ends, and returns whether the Worker answered it,
   * passed or not. A check that ran out of time has no answer.
   */
  readonly ended: (worker: WorkerName) => Effect.Effect<boolean>;
  /**
   * Completes once `worker` answered a check, or the configuration no longer has it.
   */
  readonly answered: (worker: WorkerName) => Effect.Effect<void>;
}>("@usine/engine/WorkerStartupChecks", {
  defaultValue: () => ({ ended: () => Effect.succeed(true), answered: () => Effect.void }),
});
