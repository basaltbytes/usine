import {
  type Brand,
  Array as EffectArray,
  DateTime,
  Duration,
  Effect,
  Match,
  Option,
  Schema,
  SchemaTransformation,
} from "effect";
import { Agent, AgentName } from "../agent/agent.ts";
import { type BrainSpec, Harness, ModelId, StoredBrain } from "../agent/brain.ts";
import { closedStruct } from "../closed-struct.ts";
import { jsonKey } from "../json-key.ts";
import { OperatorActor } from "../operator.ts";
import type { RunState } from "../run/state.ts";
import { RunId } from "../run/run.ts";
import { Comment, StepResult } from "../step/result.ts";
import { StepName } from "../step/step.ts";
import {
  ContainerId,
  ContainerMemoryMib,
  CredentialHolder,
  type CredentialHolderOf,
  WorkerKind,
  WorkerName,
} from "../worker.ts";
import {
  AttemptFailure,
  isAutoRetryableFailure,
  isBranchUnpushed,
  isCutBeforeAgentStarted,
  ProviderCapacityFailure,
} from "./failure.ts";
import { AttemptOutcome } from "./outcome.ts";
import { AttemptSalvage } from "./salvage.ts";
import { AttemptStart } from "./start.ts";
import { AttemptId } from "./id.ts";

export { AttemptId } from "./id.ts";

/** The 1-based position of the Attempt in its Step. */
export const AttemptNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("AttemptNumber"),
);
export type AttemptNumber = typeof AttemptNumber.Type;

/**
 * The total attempt cap for automatic retries, including the first try. Attempts that a provider
 * refused for capacity, or that a restart ended before their agent started, don't count.
 */
export const MAX_AUTO_ATTEMPTS = AttemptNumber.make(3);

/** The task text for the agent: the interpolated loop prompt or the operator's edit-and-retry text. */
export const AttemptTask = Schema.String.check(
  Schema.isPattern(/\S/u, { message: "Expected non-blank task text" }),
).pipe(Schema.brand("AttemptTask"));
export type AttemptTask = typeof AttemptTask.Type;

/**
 * Why the engine stops an Attempt's parent task: the operator canceled the Attempt (`cancel`), the
 * Attempt failed (`failed`), or startup found the Attempt closed or not reattached (`startup`).
 */
export const StopReason = Schema.Literals(["cancel", "failed", "startup"]);
export type StopReason = typeof StopReason.Type;

/** The task and Agent that an operator sets for a Run's later Attempts. */
export class AttemptContext extends Schema.Class<
  AttemptContext,
  Brand.Brand<"@usine/core/attempt/attempt/AttemptContext">
>("AttemptContext")({
  /** The effective task text for subsequent attempts in the run. */
  task: AttemptTask,
  /** The agent definition selected for subsequent attempts. */
  agent: Agent,
}) {}

/** An operator's resolution of a failed attempt; the login is absent if none was recorded. */
export class FailureResolution extends Schema.Class<
  FailureResolution,
  Brand.Brand<"@usine/core/attempt/attempt/FailureResolution">
>("FailureResolution")(
  closedStruct({
    /** The time the operator marked the attempt's failure resolved. */
    resolvedAt: Schema.DateTimeUtcFromString,
    /** The operator login attributed to the resolution, or `None` if unavailable. */
    operator: Schema.OptionFromNullOr(OperatorActor),
  }),
) {}

const Kills = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** A process identified by the worker kernel's OOM diagnostic. */
export class MemoryKilledProcess extends Schema.Class<
  MemoryKilledProcess,
  Brand.Brand<"@usine/core/attempt/attempt/MemoryKilledProcess">
>("MemoryKilledProcess")({
  /** The kernel task name, which can be truncated and excludes command-line arguments. */
  command: Schema.NonEmptyString,
  /** The process ID in the worker host's PID namespace. */
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
}) {}

/** The most killed processes a record keeps; its kill count includes the ones it drops. */
export const MAX_KILLED_PROCESSES = 20;

const killedProcesses = Schema.Array(MemoryKilledProcess).pipe(
  // Records written before the cap keep their first processes.
  Schema.decodeTo(
    Schema.toType(
      Schema.Array(MemoryKilledProcess).check(Schema.isMaxLength(MAX_KILLED_PROCESSES)),
    ),
    SchemaTransformation.transform<
      ReadonlyArray<MemoryKilledProcess>,
      ReadonlyArray<MemoryKilledProcess>
    >({
      decode: (processes) => processes.slice(0, MAX_KILLED_PROCESSES),
      encode: (processes) => processes,
    }),
  ),
  Schema.withDecodingDefaultKey(Effect.succeed([])),
  Schema.withConstructorDefault(Effect.succeed([])),
);

/**
 * The processes that the kernel killed in an Attempt's containers because a container reached
 * its memory limit, `memoryMib`: the limit of the last container that recorded kills.
 */
export class OutOfMemoryKills extends Schema.Class<
  OutOfMemoryKills,
  Brand.Brand<"@usine/core/attempt/attempt/OutOfMemoryKills">
>("OutOfMemoryKills")({
  /** The total processes the kernel killed across the attempt's containers. */
  kills: Kills,
  /** The memory limit, in MiB, of the last container that recorded kills. */
  memoryMib: ContainerMemoryMib,
  /**
   * Available kernel process identities, at most `MAX_KILLED_PROCESSES`; older records and
   * unreadable logs have none.
   */
  processes: killedProcesses,
}) {}

/**
 * The processes that the kernel killed in one of an Attempt's containers, `container`, because it
 * reached its memory limit, `memoryMib`. A reattachment runs the Attempt in a new container.
 */
export class ContainerOutOfMemoryKills extends Schema.Class<
  ContainerOutOfMemoryKills,
  Brand.Brand<"@usine/core/attempt/attempt/ContainerOutOfMemoryKills">
>("ContainerOutOfMemoryKills")({
  /** The runtime ID of the container that recorded the kills. */
  container: ContainerId,
  /** The cumulative processes the kernel killed in this container. */
  kills: Kills,
  /** This container's memory limit in MiB. */
  memoryMib: ContainerMemoryMib,
  /**
   * Available kernel process identities, at most `MAX_KILLED_PROCESSES`; older records and
   * unreadable logs have none.
   */
  processes: killedProcesses,
}) {}

/** Returns the kills in `containers` together, with the memory limit of the last one. */
export const totalOutOfMemoryKills = (
  containers: EffectArray.NonEmptyReadonlyArray<ContainerOutOfMemoryKills>,
): OutOfMemoryKills =>
  OutOfMemoryKills.make({
    kills: containers.reduce((total, { kills }) => total + kills, 0),
    memoryMib: EffectArray.lastNonEmpty(containers).memoryMib,
    processes: containers.flatMap(({ processes }) => processes).slice(0, MAX_KILLED_PROCESSES),
  });

/** Returns an operator-facing sentence that names the killed processes and the memory limit. */
export const describeOutOfMemoryKills = ({
  kills,
  memoryMib,
  processes,
}: OutOfMemoryKills): string => {
  const killed = kills === 1 ? "A process was" : `${kills} processes were`;
  const commands = new Set(processes.map(({ command }) => command));
  const details = [...commands, `limit ${memoryMib.toLocaleString("en-US")} MiB`];
  return `${killed} killed for memory (${details.join(", ")}).`;
};

/**
 * One try of a Step on a Worker.
 *
 * - `outcome`: `None` while the Attempt runs.
 * - `endedAt`: the time the outcome was recorded; `None` while running and for older records.
 * - `salvage`: what the executor kept of the workspace after an unsuccessful end.
 * - `start`: the reason the Attempt started; `None` for older records.
 * - `reattachedAt`: the last time an orchestrator restart reattached the Attempt.
 * - `comments`: the comments and reviews posted by an unsuccessful Attempt; a successful
 *   Attempt's are in the Step result.
 * - `outOfMemory`: the processes the kernel killed in the Attempt's containers for memory, in all
 *   of them together; `None` if it killed none or the Attempt ran without a container.
 */
export class Attempt extends Schema.Class<
  Attempt,
  Brand.Brand<"@usine/core/attempt/attempt/Attempt">
>("Attempt")({
  /** The identity of this try, distinct from every retry. */
  id: AttemptId,
  /** The run whose step this attempt tries. */
  runId: RunId,
  /** The step name under which the run stores a successful result. */
  stepName: StepName,
  /** The worker assigned to this attempt. */
  worker: WorkerName,
  /**
   * The kind of `worker` when the attempt started, which decides its GitHub writer, or `None` for
   * older records.
   */
  workerKind: Schema.Option(WorkerKind).pipe(
    Schema.withDecodingDefaultKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The 1-based position of this attempt in the step, including automatic retries. */
  number: AttemptNumber,
  /** The child-session brain settings recorded for this attempt. */
  brain: StoredBrain,
  /** The effective task text supplied when this attempt started. */
  task: AttemptTask,
  /** The agent selected for this attempt. */
  agent: AgentName,
  /** Whether an operator action was accepted during this attempt. */
  operatorIntervened: Schema.Boolean,
  /** The Pi parent model of an attempt that an earlier version started with a Pi parent session, or `None`. */
  parentModel: Schema.OptionFromNullOr(ModelId),
  /** The time this attempt started, also the start of its attribution window. */
  startedAt: Schema.DateTimeUtc,
  /** The terminal result, or `None` while the attempt is open. */
  outcome: Schema.Option(AttemptOutcome),
  /** The harvested result retained independently of later retries and CI settlement. */
  result: Schema.Option(StepResult).pipe(
    Schema.withDecodingDefaultKey(Effect.succeedNone),
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** The time the outcome was recorded, or `None` while open or for older records. */
  endedAt: Schema.Option(Schema.DateTimeUtc),
  /** The workspace recovery result after an unsuccessful end, or `None` if none was recorded. */
  salvage: Schema.Option(AttemptSalvage),
  /** The operator's recorded failure resolution, or `None` for unresolved or older records. */
  failureResolution: Schema.Option(FailureResolution).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<FailureResolution>())),
  ),
  /** The reason this attempt started, or `None` for older records. */
  start: Schema.Option(AttemptStart).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<AttemptStart>())),
  ),
  /** The most recent restart reattachment time, or `None` if never reattached. */
  reattachedAt: Schema.Option(Schema.DateTimeUtc).pipe(
    Schema.withConstructorDefault(Effect.succeedNone),
  ),
  /** Comments and reviews from an unsuccessful attempt; successful attempts record them in the step result. */
  comments: Schema.Array(Comment).pipe(Schema.withConstructorDefault(Effect.succeed([]))),
  /** The memory-related process kills across this attempt's containers, or `None` if none were recorded. */
  outOfMemory: Schema.Option(OutOfMemoryKills).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<OutOfMemoryKills>())),
  ),
}) {}

/**
 * The time span of an Attempt, open while `endedAt` is `None`, used to attribute GitHub writes
 * by Attempts that share one App login.
 */
export class AttemptWindow extends Schema.Class<
  AttemptWindow,
  Brand.Brand<"@usine/core/attempt/attempt/AttemptWindow">
>("AttemptWindow")({
  /** The attempt to which writes in this window may belong. */
  attemptId: AttemptId,
  /** The start time, rounded down to the second when comparing GitHub timestamps. */
  startedAt: Schema.DateTimeUtc,
  /** The inclusive end time, or `None` while the window remains open. */
  endedAt: Schema.Option(Schema.DateTimeUtc),
}) {}

/** Returns the Attempt's window, or `None` if it ended before end times were recorded. */
export const windowOf = (
  attempt: Pick<Attempt, "id" | "outcome" | "startedAt" | "endedAt">,
): Option.Option<AttemptWindow> =>
  Option.isSome(attempt.outcome) && Option.isNone(attempt.endedAt)
    ? Option.none()
    : Option.some(
        AttemptWindow.make({
          attemptId: attempt.id,
          startedAt: attempt.startedAt,
          endedAt: attempt.endedAt,
        }),
      );

/** Returns the window start truncated to the second, the precision of GitHub timestamps. */
const opening = (window: AttemptWindow) => {
  const start = DateTime.toEpochMillis(window.startedAt);
  return start - (start % 1_000);
};

/** Returns whether `window` is open or ended at or after `millis`. */
const reaches = (window: AttemptWindow, millis: number) =>
  Option.match(window.endedAt, {
    onNone: () => true,
    onSome: (end) => millis <= DateTime.toEpochMillis(end),
  });

/** Returns whether the GitHub timestamp `at` is inside `window`. */
export const windowHolds = (window: AttemptWindow, at: DateTime.Utc): boolean => {
  const time = DateTime.toEpochMillis(at);
  return opening(window) <= time && reaches(window, time);
};

/** Returns whether a GitHub timestamp can be inside both windows. */
export const windowsOverlap = (left: AttemptWindow, right: AttemptWindow): boolean =>
  reaches(left, opening(right)) && reaches(right, opening(left));

/** Windows for attributing comments to an Attempt and reported issues to its Run. */
export class AttemptWindows extends Schema.Class<
  AttemptWindows,
  Brand.Brand<"@usine/core/attempt/attempt/AttemptWindows">
>("AttemptWindows")({
  /** The harvested attempt's window, or `None` when older records lack its end time. */
  own: Schema.Option(AttemptWindow),
  /** Other attempts by the same agent on the same item whose windows overlap this one. */
  overlapping: Schema.Array(AttemptWindow),
  run: closedStruct({
    /** The individual attempt windows, excluding gaps between attempts. */
    attempts: Schema.Array(AttemptWindow),
    /** Attempts of other runs by the same agent on the item that overlap a run window. */
    overlapping: Schema.Array(AttemptWindow),
  }),
}) {}

export const emptyAttemptWindows = AttemptWindows.make({
  own: Option.none(),
  overlapping: [],
  run: { attempts: [], overlapping: [] },
});

interface RunAttemptWindow {
  readonly runId: RunId;
  readonly agent: AgentName;
  readonly window: AttemptWindow;
}

/** Derives comment and issue attribution windows from attempts on the same item. */
export const attemptWindowsOf = (
  own: RunAttemptWindow,
  others: ReadonlyArray<RunAttemptWindow>,
): AttemptWindows => {
  const run = [...others.filter(({ runId }) => runId === own.runId), own];
  const overlaps = (left: RunAttemptWindow, right: RunAttemptWindow) =>
    left.agent === right.agent && windowsOverlap(left.window, right.window);
  return AttemptWindows.make({
    own: Option.some(own.window),
    overlapping: others.filter((other) => overlaps(own, other)).map(({ window }) => window),
    run: {
      attempts: run.map(({ window }) => window),
      overlapping: others
        .filter(
          (other) => other.runId !== own.runId && run.some((attempt) => overlaps(attempt, other)),
        )
        .map(({ window }) => window),
    },
  });
};

/** Returns the capacity refusal that ended `attempt`, or `None`. */
export const capacityRefusal = (
  attempt: Pick<Attempt, "outcome">,
): Option.Option<ProviderCapacityFailure> =>
  Option.flatMap(attempt.outcome, (outcome) =>
    outcome._tag === "Failed" && outcome.failure._tag === "ProviderCapacityFailure"
      ? Option.some(outcome.failure)
      : Option.none(),
  );

/**
 * The harness and model of an Attempt's child sessions, and the holder of the credential that the
 * harness used, which a provider capacity refusal applies to. Workers behind one Gateway that holds
 * the credential share a group, and a model can have its own usage limit.
 */
export class CapacityGroup extends Schema.Class<
  CapacityGroup,
  Brand.Brand<"@usine/core/attempt/attempt/CapacityGroup">
>("CapacityGroup")({
  /** The harness of the Attempt's child sessions. */
  harness: Harness,
  /** The model of the Attempt's child sessions. */
  model: ModelId,
  /** The Worker or Gateway that holds the credential the harness used. */
  holder: CredentialHolder,
}) {}

/** Returns the capacity group of `brain` on `worker`, whose credential holder `holderOf` returns. */
export const capacityGroupOf = (
  brain: Pick<BrainSpec, "harness" | "model">,
  worker: WorkerName,
  holderOf: CredentialHolderOf,
): CapacityGroup =>
  CapacityGroup.make({
    harness: brain.harness,
    model: brain.model,
    holder: holderOf(worker, brain),
  });

/** Identifies `group` in the engine's capacity state and in the operator's attention entries. */
export const capacityGroupKey = ({ holder, harness, model }: CapacityGroup): string =>
  jsonKey([
    holder._tag,
    Match.valueTags(holder, {
      Worker: ({ worker }) => worker,
      Gateway: ({ destination }) => destination,
    }),
    harness,
    model,
  ]);

/** A Run's consecutive capacity refusals since the last Attempt that the provider didn't refuse. */
export interface CapacityRefusals<A> {
  /** The refusals in the capacity group of the newest one, newest first, which a wait follows. */
  readonly streak: ReadonlyArray<A>;
  /** The refusals in other groups, newest first, which neither move the wait nor lengthen it. */
  readonly elsewhere: ReadonlyArray<A>;
}

/**
 * Returns the consecutive capacity refusals that end `attempts`, ordered oldest to newest, split
 * by whether they are in the capacity group of the newest one. `holderOf` returns the holder of
 * the credential that each Attempt's harness used on its Worker.
 */
export const capacityRefusals = <A extends Pick<Attempt, "outcome" | "worker" | "brain">>(
  attempts: ReadonlyArray<A>,
  holderOf: CredentialHolderOf,
): CapacityRefusals<A> => {
  const refusals = EffectArray.takeWhile(EffectArray.reverse(attempts), (attempt) =>
    Option.isSome(capacityRefusal(attempt)),
  );
  const [newest] = refusals;
  if (newest === undefined) return { streak: [], elsewhere: [] };
  const keyOf = ({ brain, worker }: A) =>
    capacityGroupKey(capacityGroupOf(brain, worker, holderOf));
  const key = keyOf(newest);
  return {
    streak: refusals.filter((attempt) => keyOf(attempt) === key),
    elsewhere: refusals.filter((attempt) => keyOf(attempt) !== key),
  };
};

/** Returns whether `attempt` failed because its session ended without pushing its branch. */
const leftBranchUnpushed = ({ outcome }: Pick<Attempt, "outcome">): boolean =>
  Option.exists(outcome, (ended) => ended._tag === "Failed" && isBranchUnpushed(ended.failure));

/** Returns whether an Attempt that ended with `failure` leaves the retry cap as it was. */
const isUncounted = (failure: AttemptFailure): boolean =>
  failure._tag === "ProviderCapacityFailure" || isCutBeforeAgentStarted(failure);

/**
 * Returns whether `failure` permits an automatic retry. A capacity refusal and a restart before the
 * agent started always do, and Attempts that ended with one don't count. Another retryable failure
 * does while the failed Attempt and the counted `earlier` ones are fewer than `maxAutoAttempts`. A
 * failure with `branchUnpushed` doesn't if an `earlier` Attempt also ended with one.
 */
export const shouldAutoRetry = (options: {
  readonly failure: AttemptFailure;
  readonly earlier: ReadonlyArray<Pick<Attempt, "outcome">>;
  readonly maxAutoAttempts: AttemptNumber;
}): boolean => {
  if (isUncounted(options.failure)) return true;
  if (!isAutoRetryableFailure(options.failure)) return false;
  if (isBranchUnpushed(options.failure) && options.earlier.some(leftBranchUnpushed)) return false;
  const counted = options.earlier.filter(
    ({ outcome }) =>
      !Option.exists(outcome, (ended) => ended._tag === "Failed" && isUncounted(ended.failure)),
  );
  return counted.length + 1 < options.maxAutoAttempts;
};

/** The waits after consecutive capacity refusals; the last one repeats. */
const CAPACITY_BACKOFF = [
  Duration.minutes(5),
  Duration.minutes(15),
  Duration.minutes(30),
  Duration.minutes(60),
] as const;

/**
 * Returns the wait after `refusals` consecutive capacity refusals: 5, 15, and 30 minutes, then 60
 * minutes for every later one.
 */
export const capacityBackoff = (refusals: number): Duration.Duration =>
  CAPACITY_BACKOFF[Math.min(Math.max(refusals, 1), CAPACITY_BACKOFF.length) - 1] ??
  Duration.minutes(60);

/**
 * The next attempt of a run that waits for model provider capacity, after its own capacity refusal
 * or another run's, with its earliest start time.
 */
export class ProviderRetry extends Schema.Class<
  ProviderRetry,
  Brand.Brand<"@usine/core/attempt/attempt/ProviderRetry">
>("ProviderRetry")(
  closedStruct({
    /** The 1-based number of the attempt to start when the wait ends. */
    nextAttempt: AttemptNumber,
    /** The earliest permitted retry time after the provider backoff. */
    retryAt: Schema.DateTimeUtcFromString,
    /** The provider's latest capacity refusal. */
    message: Schema.NonEmptyString,
    /**
     * Whether another run's attempt tests the capacity group now. The next attempt then starts
     * after that test, and `retryAt` can be past.
     */
    testedByAnotherRun: Schema.Boolean.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(false)),
      Schema.withConstructorDefault(Effect.succeed(false)),
    ),
  }),
) {}

/** Returns the latest of `attempts` and its end if the Run is running and a capacity refusal ended it. */
const latestRefusal = <A extends Pick<Attempt, "outcome" | "endedAt">>(
  state: RunState,
  attempts: ReadonlyArray<A>,
) => {
  const last = attempts.at(-1);
  if (state._tag !== "Running" || last === undefined) return Option.none();
  return Option.flatMap(capacityRefusal(last), (refusal) =>
    Option.map(last.endedAt, (endedAt) => ({ last, endedAt, refusal })),
  );
};

/**
 * Returns whether the Run waits to retry after a capacity refusal: it is running, and a capacity
 * refusal ended its latest Attempt at a recorded time. `attempts` must be ordered oldest to newest.
 */
export const awaitsProviderRetry = (
  state: RunState,
  attempts: ReadonlyArray<Pick<Attempt, "outcome" | "endedAt">>,
): boolean => Option.isSome(latestRefusal(state, attempts));

/**
 * Returns a pending capacity retry from persisted state, including after an orchestrator restart.
 * `attempts` must be ordered oldest to newest. Returns `None` unless `awaitsProviderRetry`. The
 * retry starts no earlier than `capacityBackoff` of the refusals of the `capacityRefusals` streak,
 * with the credential holders of `holderOf`, after the latest one ended, and no earlier than the
 * latest usage-limit reset time that those refusals report.
 */
export const pendingProviderRetry = (
  state: RunState,
  attempts: ReadonlyArray<Pick<Attempt, "number" | "outcome" | "endedAt" | "worker" | "brain">>,
  holderOf: CredentialHolderOf,
): Option.Option<ProviderRetry> => {
  const latest = latestRefusal(state, attempts);
  if (Option.isNone(latest)) return Option.none();
  const { last, endedAt, refusal } = latest.value;
  const { streak } = capacityRefusals(attempts, holderOf);
  const backoff = DateTime.addDuration(endedAt, capacityBackoff(streak.length));
  const resets = streak.flatMap((attempt) =>
    Option.toArray(Option.flatMap(capacityRefusal(attempt), ({ resetsAt }) => resetsAt)),
  );
  return Option.some(
    ProviderRetry.make({
      nextAttempt: AttemptNumber.make(last.number + 1),
      retryAt: resets.reduce(DateTime.max, backoff),
      message: refusal.message,
    }),
  );
};

/** The global append order of the stored transcript; distinct from `AttemptChannel.Sequence`. */
export const TranscriptSequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("TranscriptSequence"),
);

export type TranscriptSequence = typeof TranscriptSequence.Type;
