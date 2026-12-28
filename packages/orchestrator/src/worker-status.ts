import { catalog } from "@usine/agents/harness";
import type { BrainSpec, Harness } from "@usine/core/agent/brain";
import { type HarnessModels, HarnessUnavailableError } from "@usine/core/agent/capability";
import type { ItemKey } from "@usine/core/item";
import type { LoopName } from "@usine/core/loop";
import type { RunId } from "@usine/core/run";
import { type ContainerLimits, type ImageDigest, WorkerName } from "@usine/core/worker";
import {
  type ExecutorError,
  type MachineStatus,
  type MachineStarts,
  type MachineUnavailableReason,
  type PreflightReport,
  progressOf,
  type WorkerCapability,
} from "@usine/executor";
import {
  type Brand,
  Array as Arr,
  Context,
  type DateTime,
  Effect,
  Layer,
  Option,
  Order,
  Result,
  Schema,
} from "effect";
import type { PipelinePosition } from "./lease-order.ts";

/** A Worker's current slot usage in the scheduler. */
export interface WorkerSlots {
  /** The configured worker name. */
  readonly worker: WorkerName;
  /** The maximum concurrent Attempts, or zero while preflight has failed or after a reload removed the Worker. */
  readonly capacity: number;
  /** The number of Attempts with a slot, which can exceed `capacity` after a reload lowered it. */
  readonly leased: number;
}

/** A Run that waits for a Worker slot. */
export interface QueuedRun {
  /** The run associated with this entry. */
  readonly runId: RunId;
  /** The project-qualified loop name. */
  readonly loop: LoopName;
  /** The stored item identity, including its stream and repository. */
  readonly itemKey: ItemKey;
  /** The pipeline ordering used by the scheduler to compare queued runs. */
  readonly position: PipelinePosition;
  /**
   * The fewest queued Runs that take a Worker slot before this one. Of the Runs that wait for their
   * reattached Attempt's Worker, a Run that can take any Worker's slot counts only those of the
   * Worker with the fewest, among the Workers that take new Attempts.
   */
  readonly ahead: number;
}

/** A passed preflight check. */
export interface PreflightPassed {
  /** The discriminator for this preflight outcome. */
  readonly _tag: "Passed";
  /** The time the preflight check completed. */
  readonly checkedAt: DateTime.Utc;
}

/**
 * A passed check of a Worker's own prerequisites that found it running Attempts without a
 * capability that keeps them apart, such as an SSH Worker without Docker.
 */
export interface PreflightDegraded {
  /** The discriminator for this preflight outcome. */
  readonly _tag: "Degraded";
  /** The time the preflight check completed. */
  readonly checkedAt: DateTime.Utc;
  /** The executor's summary for operators. */
  readonly message: string;
}

/**
 * A check that the preflight left for later, such as a provisioned Worker's harness checks,
 * which run on its first machine each day.
 */
export interface PreflightDeferred {
  /** The discriminator for this preflight outcome. */
  readonly _tag: "Deferred";
  /** The time the preflight check completed. */
  readonly checkedAt: DateTime.Utc;
  /** When the check runs instead, for operators. */
  readonly message: string;
}

/** A preflight check that found a missing prerequisite or couldn't run. */
export interface PreflightFailed {
  /** The discriminator for this preflight outcome. */
  readonly _tag: "Failed";
  /** The time the preflight check completed. */
  readonly checkedAt: DateTime.Utc;
  /** The missing prerequisite, or `None` if the check itself failed, such as a timed-out probe. */
  readonly capability: Option.Option<WorkerCapability>;
  /** The executor's summary for operators. */
  readonly message: string;
}

/** The last outcome of one preflight check and when it ended. */
export type PreflightCheck =
  | PreflightPassed
  | PreflightDegraded
  | PreflightDeferred
  | PreflightFailed;

/**
 * A provisioned Worker that couldn't create a machine, and when it tries again. The Runs it
 * would serve keep waiting.
 */
export interface ProvisioningPause {
  /** The last quota refusal, retained until a machine is created. */
  readonly quota: Option.Option<string>;
  /** Runs with a lease on this worker that have no machine yet. */
  readonly waitingRuns: ReadonlyArray<RunId>;
  /** The configured worker name. */
  readonly worker: WorkerName;
  /** Why the creation failed, or `check` if the first machine of the day failed its preflight. */
  readonly reason: MachineUnavailableReason | "check";
  /** The diagnostic text to show to the operator. */
  readonly message: string;
  /** The number of failed creations in a row. */
  readonly failures: number;
  /** The most recent machine creation or preflight failure time. */
  readonly failedAt: DateTime.Utc;
  /** The earliest time to try creating a machine again. */
  readonly retryAt: DateTime.Utc;
  /** Whether the Worker still waits for `retryAt` before it creates a machine. */
  readonly blocked: boolean;
}

/** A Run whose Attempt couldn't be reattached after a restart yet, and is tried again. */
export interface ReconnectingRun {
  /** The run associated with this entry. */
  readonly runId: RunId;
  /** The Worker whose slot the Attempt keeps. */
  readonly worker: WorkerName;
  /** Why the last try failed, for operators. */
  readonly error: string;
}

/** The last preflight of one harness on a Worker. */
export interface HarnessPreflight {
  /** The coding-agent CLI checked by preflight. */
  readonly harness: Harness;
  /** The latest preflight outcome for this harness. */
  readonly check: PreflightCheck;
  /**
   * The models that the harness listed in the last check of the Worker's machine, one list per
   * provider; empty if it listed none.
   */
  readonly models: ReadonlyArray<HarnessModels>;
}

/**
 * The last preflight of a Worker: its own prerequisites (machine, Git, memory, Gateway, and
 * credentials), each checked harness, and the limits of its Attempt containers.
 */
export interface WorkerPreflight {
  /** The configured worker name. */
  readonly worker: WorkerName;
  /** `None` until a preflight checked the Worker's own prerequisites. */
  readonly prerequisites: Option.Option<PreflightCheck>;
  /** In harness name order. */
  readonly harnesses: ReadonlyArray<HarnessPreflight>;
  /**
   * The limits of each Attempt container from the last passed preflight that checked the
   * Worker's machine. `None` before one, or if that machine had no Docker.
   */
  readonly containerLimits: Option.Option<ContainerLimits>;
  /**
   * What the last passed preflight that checked the Worker's machine found missing that
   * Attempts run without, such as a kernel log that the SSH user can't read.
   */
  readonly findings: ReadonlyArray<string>;
  /**
   * Why the Worker's Gateway needs an upgrade to match the orchestrator, from the last passed
   * preflight. `None` before one, or if the Worker has no Gateway or its Gateway matches.
   */
  readonly gatewayUpgrade: Option.Option<string>;
}

const isHarnessUnavailable = Schema.is(HarnessUnavailableError);

const byHarness = Order.mapInput(Order.String, ({ harness }: HarnessPreflight) => harness);

const harnessesOf = (brains: ReadonlyArray<BrainSpec>): ReadonlyArray<Harness> =>
  Arr.dedupe(brains.map(({ harness }) => harness));

/** Returns `harnesses` with `check` as the last check of each harness in `checked`. */
const withCheck = (
  harnesses: ReadonlyArray<HarnessPreflight>,
  checked: ReadonlyArray<Harness>,
  check: PreflightCheck,
): ReadonlyArray<HarnessPreflight> =>
  Arr.sort(
    [
      ...harnesses.filter(({ harness }) => !checked.includes(harness)),
      ...checked.map((harness) => ({
        harness,
        check,
        models: harnesses.find((previous) => previous.harness === harness)?.models ?? [],
      })),
    ],
    byHarness,
  );

/**
 * Returns `harnesses` with the lists of `reported`, which a check read for the providers of `asked`.
 * A provider of `asked` without a list loses its last one. Every other provider keeps its list,
 * because a configuration save checks only the new brains.
 */
const withModels = (
  harnesses: ReadonlyArray<HarnessPreflight>,
  asked: ReadonlyArray<BrainSpec>,
  reported: ReadonlyArray<HarnessModels>,
): ReadonlyArray<HarnessPreflight> =>
  harnesses.map((entry) => {
    const lists = reported.filter(({ harness }) => harness === entry.harness);
    const replaced = new Set([
      ...lists.map(({ provider }) => provider),
      ...asked.flatMap((brain) =>
        brain.harness === entry.harness
          ? Option.toArray(Option.map(catalog.modelProvider(brain), ({ id }) => id))
          : [],
      ),
    ]);
    return {
      ...entry,
      models: [...entry.models.filter(({ provider }) => !replaced.has(provider)), ...lists],
    };
  });

/**
 * Returns `previous` updated with one preflight of `brains`. A degraded report passes every
 * harness and records the prerequisites as degraded, and a deferred report records every
 * harness as deferred. A deferred report checked no machine, so it keeps the container limits
 * and findings of `previous`, unless it deferred only a missing image. The preflight also read the
 * models of the providers of `decisions`.
 *
 * An unavailable harness fails that harness, and any other failure fails the prerequisites. With
 * the failure's `progress`, the harnesses of the brains that passed before it pass, and the lists
 * of their providers, and of the decision brains' that it asked for, replace the earlier ones. An unavailable harness also loses the list of the
 * failed brain's provider, unless an earlier brain read it. A provider that the preflight didn't
 * reach keeps its list. Without `progress`, no harness was asked for its models: the harnesses of
 * `brains` before the unavailable one pass, and that one loses its models.
 */
export const recordPreflight = (
  previous: WorkerPreflight,
  brains: ReadonlyArray<BrainSpec>,
  checkedAt: DateTime.Utc,
  outcome: Result.Result<PreflightReport, ExecutorError>,
  decisions: ReadonlyArray<BrainSpec> = [],
): WorkerPreflight => {
  const harnesses = harnessesOf(brains);
  const passed: PreflightCheck = { _tag: "Passed", checkedAt };
  if (Result.isSuccess(outcome)) {
    const checked = withCheck(
      previous.harnesses,
      harnesses,
      Option.match(outcome.success.deferred, {
        onNone: () => passed,
        onSome: (message): PreflightCheck => ({ _tag: "Deferred", checkedAt, message }),
      }),
    );
    const checkedMachine =
      Option.isNone(outcome.success.deferred) || Option.isSome(outcome.success.missingImage);
    return {
      worker: previous.worker,
      prerequisites: Option.some(
        Option.match(outcome.success.degraded, {
          onNone: () => passed,
          onSome: (message): PreflightCheck => ({ _tag: "Degraded", checkedAt, message }),
        }),
      ),
      // A deferred check asked no harness for its models.
      harnesses: Option.isSome(outcome.success.deferred)
        ? checked
        : withModels(checked, [...brains, ...decisions], outcome.success.models),
      containerLimits: checkedMachine ? outcome.success.containerLimits : previous.containerLimits,
      findings: checkedMachine ? outcome.success.findings : previous.findings,
      // A deferred report still checked the Gateway.
      gatewayUpgrade: outcome.success.gatewayUpgrade,
    };
  }
  const error = outcome.failure;
  const capability =
    error._tag === "WorkerCapabilityError" ? Option.some(error.capability) : Option.none();
  const failed: PreflightCheck = { _tag: "Failed", checkedAt, capability, message: error.message };
  const progress = progressOf(error);
  if (error._tag === "WorkerCapabilityError" && isHarnessUnavailable(error.cause)) {
    const unavailable = error.cause.harness;
    return {
      ...previous,
      harnesses: Option.match(progress, {
        onNone: () =>
          withCheck(
            withCheck(
              previous.harnesses,
              Arr.takeWhile(harnesses, (harness) => harness !== unavailable),
              passed,
            ),
            [unavailable],
            failed,
          ).map((entry) => (entry.harness === unavailable ? { ...entry, models: [] } : entry)),
        onSome: (finished) =>
          withModels(
            withCheck(
              withCheck(previous.harnesses, harnessesOf(finished.passed), passed),
              [unavailable],
              failed,
            ),
            [...finished.passed, ...finished.decisions, ...Option.toArray(finished.failed)],
            finished.models,
          ),
      }),
    };
  }
  return {
    ...previous,
    prerequisites: Option.some(failed),
    harnesses: Option.match(progress, {
      onNone: () => previous.harnesses,
      onSome: (finished) =>
        withModels(
          withCheck(previous.harnesses, harnessesOf(finished.passed), passed),
          [...finished.passed, ...finished.decisions],
          finished.models,
        ),
    }),
  };
};

/** Returns the preflight record of a Worker that no preflight has checked. */
export const unchecked = (worker: WorkerName): WorkerPreflight => ({
  worker,
  prerequisites: Option.none(),
  harnesses: [],
  containerLimits: Option.none(),
  findings: [],
  gatewayUpgrade: Option.none(),
});

/** An on-demand preflight could not reserve the configured worker. */
export class WorkerPreflightRejectedError extends Schema.TaggedError<
  WorkerPreflightRejectedError,
  Brand.Brand<"@usine/orchestrator/worker-status/WorkerPreflightRejectedError">
>("@usine/orchestrator/WorkerPreflightRejectedError")("WorkerPreflightRejectedError", {
  worker: WorkerName,
  reason: Schema.Literals([
    "not-configured",
    "attempt-running",
    "preflight-running",
    "unavailable",
  ]),
  message: Schema.String,
}) {}

/** A worker excluded from scheduling until its startup preflight passes. */
export interface WorkerPreflightFailure {
  /** The configured worker name. */
  readonly worker: WorkerName;
  /** The diagnostic text to show to the operator. */
  readonly message: string;
}

/**
 * The scheduler's current slot usage, queued Runs, last preflight of each Worker, and the
 * provisioned Workers' machines and pauses.
 */
export class WorkerStatus extends Context.Service<
  WorkerStatus,
  {
    /**
     * The slots of each Worker in `usine.yaml` order, then of each removed Worker until its last
     * Attempt ends.
     */
    readonly slots: Effect.Effect<ReadonlyArray<WorkerSlots>>;
    /** The Runs that wait for a Worker slot, in the order they take one (`leaseOrder`). */
    readonly queue: Effect.Effect<ReadonlyArray<QueuedRun>>;
    /**
     * The last preflight of each Worker checked since startup, with the harnesses of the running
     * configuration's brains only. A refused reload's preflight leaves it unchanged.
     */
    readonly preflights: Effect.Effect<ReadonlyArray<WorkerPreflight>>;
    /** The digest of the image that new Attempt containers start from, of each Worker that has one. */
    readonly imageDigests: Effect.Effect<ReadonlyMap<WorkerName, ImageDigest>>;
    /** Workers with a queued or running preflight. */
    readonly checking: Effect.Effect<ReadonlySet<WorkerName>>;
    /**
     * Checks one idle worker and replaces its last preflight result. Drops the result of each
     * harness that no brain of the running configuration uses.
     */
    readonly runPreflight: (
      worker: WorkerName,
    ) => Effect.Effect<WorkerPreflight, WorkerPreflightRejectedError>;
    /** Startup failures that still prevent scheduling, including the latest retry message. */
    readonly unavailable: Effect.Effect<ReadonlyArray<WorkerPreflightFailure>>;
    /** Completes once every startup check ended, and returns what `unavailable` has then. */
    readonly startupFailures: Effect.Effect<ReadonlyArray<WorkerPreflightFailure>>;
    /** The machines of the provisioned Workers in flight, oldest first. */
    readonly machines: Effect.Effect<ReadonlyArray<MachineStatus>>;
    /** Persisted provider creation counts by UTC day. */
    readonly machineStarts: Effect.Effect<ReadonlyArray<MachineStarts>>;
    /** The provisioned Workers whose last machine creation failed. */
    readonly provisioning: Effect.Effect<ReadonlyArray<ProvisioningPause>>;
    /** The Runs whose reattachment failed at least once and is tried again. */
    readonly reconnecting: Effect.Effect<ReadonlyArray<ReconnectingRun>>;
  }
>()("@usine/orchestrator/worker-status/WorkerStatus") {
  /** A status with no Workers, no queued Runs, and no preflights, as in setup mode. */
  static readonly idle = Layer.succeed(WorkerStatus)({
    slots: Effect.succeed([]),
    queue: Effect.succeed([]),
    preflights: Effect.succeed([]),
    imageDigests: Effect.succeed(new Map()),
    checking: Effect.succeed(new Set()),
    runPreflight: (worker) =>
      Effect.fail(
        WorkerPreflightRejectedError.make({
          worker,
          reason: "unavailable",
          message: "Preflight is unavailable until the GitHub App is set up.",
        }),
      ),
    unavailable: Effect.succeed([]),
    startupFailures: Effect.succeed([]),
    machines: Effect.succeed([]),
    machineStarts: Effect.succeed([]),
    provisioning: Effect.succeed([]),
    reconnecting: Effect.succeed([]),
  });
}
