import { InstanceScope } from "@usine/core/access";
import { ChangeBus } from "@usine/core/changes";
import type { Worker } from "@usine/config/factory";
import type { ContainerImage, WorkerName } from "@usine/core/worker";
import {
  type Executor,
  ExecutorOperationError,
  type ExecutorError,
  fullPreflight,
  type MachineCheck,
  type PreflightImage,
  type PreflightReport,
  type WorkerCapabilityError,
} from "@usine/executor";
import { isUnansweredCheck, withinCheckLimit } from "@usine/executor/check-limit";
import {
  Array as Arr,
  Cause,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberMap,
  Option,
  Ref,
  Result,
  Semaphore,
  TxRef,
} from "effect";
import {
  recordPreflight,
  unchecked,
  WorkerPreflightRejectedError,
  type WorkerPreflight,
} from "../worker-status.ts";
import { type PreflightRoster, type ReloadCheck, withRoster } from "./roster.ts";
import { SUPERSEDED_REASON, supersededPreflightsFor } from "./superseded-preflights.ts";

const withoutWorker = <A>(
  current: ReadonlyMap<WorkerName, A>,
  worker: WorkerName,
): ReadonlyMap<WorkerName, A> =>
  current.has(worker) ? new Map([...current].filter(([name]) => name !== worker)) : current;

interface PreflightRecords {
  /** The last preflight of each Worker. */
  readonly current: ReadonlyMap<WorkerName, WorkerPreflight>;
  /**
   * The record of each Worker before the machine creation failures that `current` shows, which
   * the Worker's next machine creation restores.
   */
  readonly beforeMachineFailures: ReadonlyMap<WorkerName, WorkerPreflight>;
}

/** A passed preflight of `worker` for `roster` that ended at `checkedAt`. */
export interface PassedCheck {
  readonly worker: WorkerName;
  readonly roster: PreflightRoster;
  readonly checkedAt: DateTime.Utc;
  readonly report: PreflightReport;
  /** The Worker's `failureCount` when the preflight started. */
  readonly failuresBefore: number;
}

interface PreflightConfiguration {
  readonly workers: ReadonlyArray<Worker>;
  readonly roster: PreflightRoster;
}

/**
 * What a Worker needs after a preflight that checked it again: nothing, more retries, or a `pull`
 * preflight of the Attempt `image` that a `defer` preflight found missing. A `Superseded` preflight
 * changed nothing, and `attemptFailed` started the retries.
 */
type Recovery =
  | { readonly _tag: "Recovered" }
  | { readonly _tag: "Superseded" }
  | { readonly _tag: "Failing" }
  | { readonly _tag: "ImageMissing"; readonly image: ContainerImage };

/** Why a Worker takes no Attempt while a preflight pulls its Attempt `image`. */
const pullingMessage = (image: ContainerImage) =>
  `The worker doesn't have the attempt image ${image}; it takes attempts once a preflight pulls and checks it.`;

/** Returns `error` with a message that names `worker`. */
const named = (worker: WorkerName, error: ExecutorOperationError) =>
  ExecutorOperationError.make({
    operation: error.operation,
    cause: error.cause,
    message: `worker "${worker}": ${error.message}`,
    progress: error.progress,
  });

/**
 * Why a Worker takes no Attempt after a defect ended its check, which isn't tried again. A preflight
 * on demand needs an idle Worker, and an Attempt that waits to reattach keeps its slot.
 */
const CRASHED_MESSAGE =
  "The check stopped on an unexpected error. The orchestrator log has the cause. To check the worker again after you fix it, select Run preflight, or restart usine if the worker still has active attempts.";

/**
 * How far a Worker is from the first check that it passes in this process. `checking`: its startup
 * check runs. `unanswered`: no check has had an answer from it. `failing`: it answered, and no check
 * has passed.
 */
type BeforeFirstPass = "checking" | "unanswered" | "failing";

/**
 * A check of `worker` that runs now. A `background` check pulls an image whose tag can have moved,
 * and the Worker's Attempts don't wait for it.
 */
interface RunningCheck {
  readonly worker: WorkerName;
  readonly background: boolean;
}

/** Whether a check with `outcome` lets the Worker run Attempts, which need its Attempt image. */
const isPass = (outcome: Result.Result<PreflightReport, ExecutorError>): boolean =>
  Result.isSuccess(outcome) && Option.isNone(outcome.success.missingImage);

export const preflightFor = Effect.fn("WorkerScheduler.preflightFor")(function* (
  executor: Pick<Executor["Service"], "preflight">,
  initialize: (worker: Worker) => Effect.Effect<void, ExecutorError>,
) {
  const bus = yield* ChangeBus;
  const changed = (worker: WorkerName) =>
    bus.publish([{ audience: InstanceScope.make(), target: { kind: "worker", id: worker } }]);
  const configuration = yield* Ref.make<PreflightConfiguration>({
    workers: [],
    roster: { brains: [], decisions: [] },
  });
  const records = yield* Ref.make<PreflightRecords>({
    current: new Map(),
    beforeMachineFailures: new Map(),
  });
  const blocked = yield* TxRef.make<ReadonlyMap<WorkerName, string>>(new Map());
  const superseded = yield* supersededPreflightsFor(blocked);
  const { failureCount, isSuperseded } = superseded;
  const requested = yield* TxRef.make<ReadonlySet<WorkerName>>(new Set());
  const running = yield* TxRef.make<ReadonlyArray<RunningCheck>>([]);
  // The Workers of the startup that haven't passed a check yet.
  const unpassed = yield* TxRef.make<ReadonlyMap<WorkerName, BeforeFirstPass>>(new Map());
  const startupChecked = yield* Deferred.make<void>();
  const inFlight = Effect.all([TxRef.get(requested), TxRef.get(running)]).pipe(
    Effect.map(
      ([requested, running]) => new Set([...requested, ...running.map(({ worker }) => worker)]),
    ),
  );
  const retries = yield* FiberMap.make<WorkerName>();
  const exclusive = yield* Semaphore.make(1);

  const record = Effect.fn("WorkerScheduler.recordPreflight")(function* (
    worker: WorkerName,
    roster: PreflightRoster,
    checkedAt: DateTime.Utc,
    outcome: Result.Result<PreflightReport, ExecutorError>,
    failuresBefore: number,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    if (isPass(outcome)) yield* TxRef.update(unpassed, (current) => withoutWorker(current, worker));
    else if (Result.isSuccess(outcome) || !isUnansweredCheck(outcome.failure))
      yield* TxRef.update(unpassed, (current) =>
        current.has(worker) ? new Map(current).set(worker, "failing") : current,
      );
    if (yield* isSuperseded(worker, failuresBefore)) return;
    const dropped = yield* Ref.modify(records, ({ current, beforeMachineFailures }) => [
      beforeMachineFailures.has(worker),
      {
        current: new Map(current).set(
          worker,
          recordPreflight(
            current.get(worker) ?? unchecked(worker),
            roster.brains,
            checkedAt,
            outcome,
            roster.decisions,
          ),
        ),
        beforeMachineFailures: withoutWorker(beforeMachineFailures, worker),
      },
    ]);
    if (dropped)
      yield* Effect.logInfo(
        "A newer worker check replaced the failed machine creation's check; the next machine doesn't restore the earlier record",
        { worker },
      );
  });

  /** Records a check that ends now with `exit`, unless it was interrupted or is superseded. */
  const recordExit = Effect.fn("WorkerScheduler.recordPreflightExit")(function* (
    worker: WorkerName,
    roster: PreflightRoster,
    exit: Exit.Exit<PreflightReport, ExecutorError>,
    failuresBefore: number,
  ) {
    const outcome: Option.Option<Result.Result<PreflightReport, ExecutorError>> = Exit.isSuccess(
      exit,
    )
      ? Option.some(Result.succeed(exit.value))
      : Option.map(Exit.findErrorOption(exit), Result.fail);
    if (Option.isNone(outcome)) return;
    const checkedAt = yield* DateTime.now;
    yield* record(worker, roster, checkedAt, outcome.value, failuresBefore);
  });

  /**
   * Records a check that failed while the Worker created a machine. The next machine that the
   * Worker creates clears the failure.
   */
  const machineFailed = Effect.fn("WorkerScheduler.recordMachineFailure")(function* (
    worker: WorkerName,
    roster: PreflightRoster,
    error: WorkerCapabilityError,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    const checkedAt = yield* DateTime.now;
    yield* Ref.update(records, ({ current, beforeMachineFailures }) => {
      const previous = current.get(worker) ?? unchecked(worker);
      return {
        current: new Map(current).set(
          worker,
          recordPreflight(previous, roster.brains, checkedAt, Result.fail(error), roster.decisions),
        ),
        beforeMachineFailures: beforeMachineFailures.has(worker)
          ? beforeMachineFailures
          : new Map(beforeMachineFailures).set(worker, previous),
      };
    });
    yield* Effect.logInfo("Machine creation failed a worker check; the next machine clears it", {
      worker,
      capability: error.capability,
    });
    yield* changed(worker);
  });

  /**
   * Records a check that failed while an Attempt prepared on the Worker, such as too little free
   * disk space, and disables scheduling on the Worker until a preflight passes, as a failed
   * preflight does. Only a preflight that starts later resumes scheduling: an earlier one in
   * `retries` is stopped, and the result of any other is superseded.
   */
  const attemptFailed = Effect.fn("WorkerScheduler.recordAttemptCheckFailure")(function* (
    worker: WorkerName,
    roster: PreflightRoster,
    error: WorkerCapabilityError,
  ) {
    yield* Effect.annotateCurrentSpan({ worker, capability: error.capability });
    const failures = yield* superseded.attemptFailed(worker, error.message);
    const stopped = yield* FiberMap.has(retries, worker);
    yield* FiberMap.run(retries, worker, retry(worker, "later"));
    if (stopped)
      yield* Effect.logInfo("Stopped the worker's earlier preflight or its retries", {
        worker,
        capability: error.capability,
        reason: "A worker check failed while an attempt prepared",
      });
    yield* recordExit(worker, roster, Exit.fail(error), failures);
    yield* Effect.logWarning(
      "A worker check failed while an attempt prepared; scheduling disabled until preflight passes",
      { worker, capability: error.capability, message: error.message },
    );
    yield* changed(worker);
  });

  /**
   * Records a machine that the Worker created: its check if it got one, or else the record from
   * before the machine creation failures that the current record shows.
   */
  const machineCreated = Effect.fn("WorkerScheduler.recordMachineCreation")(function* (
    worker: WorkerName,
    checked: Option.Option<MachineCheck>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    if (Option.isSome(checked)) {
      const { brains, decisions, containerLimits, findings, gatewayUpgrade, models } =
        checked.value;
      const failures = yield* failureCount(worker);
      yield* recordExit(
        worker,
        { brains, decisions },
        Exit.succeed({ ...fullPreflight, containerLimits, findings, gatewayUpgrade, models }),
        failures,
      );
      return yield* changed(worker);
    }
    const restored = yield* Ref.modify(records, (state) => {
      const before = state.beforeMachineFailures.get(worker);
      if (before === undefined) return [false, state] as const;
      return [
        true,
        {
          current: new Map(state.current).set(worker, before),
          beforeMachineFailures: withoutWorker(state.beforeMachineFailures, worker),
        },
      ] as const;
    });
    if (!restored) return;
    yield* Effect.logInfo(
      "Machine created; cleared the worker check that a machine creation failed",
      {
        worker,
      },
    );
    yield* changed(worker);
  });

  /**
   * Preflights `worker` for `roster`, and runs `onExit` with the result before the Worker leaves
   * `running`. With `image` `defer`, as a configuration save runs it, an SSH Worker pulls no
   * Attempt image. `limit` bounds the check. The Worker's Attempts don't wait for a `background`
   * check.
   */
  const preflightWorker = (
    worker: Worker,
    roster: PreflightRoster,
    image: PreflightImage,
    failuresBefore: number,
    onExit: (exit: Exit.Exit<PreflightReport, ExecutorError>) => Effect.Effect<void>,
    limit: typeof withinCheckLimit = (check) => check,
    background = false,
  ) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        const started: RunningCheck = { worker: worker.name, background };
        return TxRef.update(running, (current) => [...current, started]).pipe(
          Effect.andThen(changed(worker.name)),
          Effect.as(started),
        );
      }),
      () =>
        initialize(worker).pipe(
          Effect.andThen(
            executor.preflight(
              worker.name,
              roster.brains,
              worker.maxConcurrentAttempts,
              image,
              roster.decisions,
            ),
          ),
          limit,
          Effect.mapError((error) =>
            error._tag === "ExecutorOperationError" && !isUnansweredCheck(error)
              ? named(worker.name, error)
              : error,
          ),
          Effect.onExit(onExit),
          Effect.flatMap((report) =>
            Effect.map(DateTime.now, (checkedAt): PassedCheck => ({
              worker: worker.name,
              roster,
              checkedAt,
              report,
              failuresBefore,
            })),
          ),
        ),
      (started) =>
        TxRef.update(running, (current) => current.filter((check) => check !== started)).pipe(
          Effect.andThen(changed(worker.name)),
        ),
    );

  /**
   * Preflights `worker` for `roster` within `limit`, and records and returns the result. The
   * Worker's Attempts don't wait for a `background` check.
   */
  const check = Effect.fn("WorkerScheduler.checkPreflight")(function* (
    worker: Worker,
    roster: PreflightRoster,
    image: PreflightImage,
    limit?: typeof withinCheckLimit,
    background = false,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: worker.name, image, background });
    const failuresBefore = yield* failureCount(worker.name);
    const result = yield* preflightWorker(
      worker,
      roster,
      image,
      failuresBefore,
      (exit) => recordExit(worker.name, roster, exit, failuresBefore),
      limit,
      background,
    ).pipe(
      Effect.map(({ report }) => report),
      Effect.result,
    );
    return { result, failuresBefore };
  });

  /**
   * Preflights `worker` for `roster` without recording the result, as a configuration save does:
   * `accept` records it once the save applies.
   */
  const probe = Effect.fn("WorkerScheduler.probePreflight")(function* (
    worker: Worker,
    roster: PreflightRoster,
    image: PreflightImage,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: worker.name, image });
    const failuresBefore = yield* failureCount(worker.name);
    return yield* preflightWorker(worker, roster, image, failuresBefore, () => Effect.void).pipe(
      // The save shows the message without the Worker.
      Effect.mapError((error) =>
        error._tag === "ExecutorOperationError" && isUnansweredCheck(error)
          ? named(worker.name, error)
          : error,
      ),
    );
  });

  /**
   * Runs the checks of a configuration reload at once, without recording them, and returns those
   * that passed. They leave image pulls to a preflight that runs after the save applies, because
   * the save waits for them. A failed check that isn't required is logged.
   */
  const probeReload = Effect.fn("WorkerScheduler.probeReload")(function* (
    checks: ReadonlyArray<ReloadCheck>,
  ) {
    yield* Effect.annotateCurrentSpan({ workers: checks.map(({ worker }) => worker.name) });
    const passed = yield* Effect.forEach(
      checks,
      ({ worker, roster, required }) =>
        probe(worker, roster, "defer").pipe(
          Effect.asSome,
          Effect.catchIf(
            () => !required,
            (cause) =>
              Effect.logInfo(
                "The preflight of the reload's decision brains failed; the reload applies without their model lists",
                { worker: worker.name, errorTag: cause._tag, message: cause.message },
              ).pipe(Effect.as(Option.none<PassedCheck>())),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return Arr.getSomes(passed);
  });

  /**
   * Records `result`, a preflight that checked the Worker `name` again. A passed preflight
   * resumes scheduling on a blocked Worker, unless it found its Attempt image missing. A failed
   * one blocks the Worker. A superseded one changes nothing.
   */
  const settle = Effect.fn("WorkerScheduler.settlePreflight")(function* (
    name: WorkerName,
    { result, failuresBefore }: Effect.Success<ReturnType<typeof check>>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: name });
    if (yield* isSuperseded(name, failuresBefore)) {
      yield* Effect.logInfo("Ignored the result of a worker preflight; scheduling stays disabled", {
        worker: name,
        reason: SUPERSEDED_REASON,
      });
      return { _tag: "Superseded" } satisfies Recovery;
    }
    const wasBlocked = (yield* TxRef.get(blocked)).has(name);
    if (Result.isFailure(result)) {
      yield* TxRef.update(blocked, (current) => new Map(current).set(name, result.failure.message));
      yield* Effect.logWarning(
        wasBlocked
          ? "Worker preflight still fails; scheduling stays disabled"
          : "Worker preflight failed; scheduling disabled",
        { worker: name, errorTag: result.failure._tag, message: result.failure.message },
      );
      yield* changed(name);
      return { _tag: "Failing" } satisfies Recovery;
    }
    const missing = result.success.missingImage;
    if (Option.isSome(missing)) {
      yield* TxRef.update(blocked, (current) =>
        new Map(current).set(name, pullingMessage(missing.value)),
      );
      yield* changed(name);
      return { _tag: "ImageMissing", image: missing.value } satisfies Recovery;
    }
    yield* TxRef.update(blocked, (current) => withoutWorker(current, name));
    yield* changed(name);
    yield* Effect.logInfo(
      wasBlocked
        ? "Worker preflight passed; scheduling resumed"
        : "Worker preflight passed; the worker kept taking attempts",
      { worker: name },
    );
    return { _tag: "Recovered" } satisfies Recovery;
  });

  /**
   * Runs a `pull` preflight of the Worker `name` with the current roster, unless a configuration
   * save removed it. The preflight runs outside `exclusive`, and its result is settled inside it.
   * The Worker's Attempts don't wait for a `background` one.
   */
  const recheck = Effect.fn("WorkerScheduler.repeatPreflight")(function* (
    name: WorkerName,
    background = false,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: name, background });
    const recovered: Recovery = { _tag: "Recovered" };
    const { workers, roster } = yield* Ref.get(configuration);
    const worker = workers.find((worker) => worker.name === name);
    if (worker === undefined) {
      yield* Effect.logInfo("The worker left the configuration; its preflight retries stop", {
        worker: name,
      });
      return recovered;
    }
    const checked = yield* check(worker, roster, "pull", undefined, background);
    return yield* exclusive.withPermit(settle(name, checked));
  });

  /** Runs `recheck` for the blocked Worker `name`, unless a configuration save unblocked it. */
  const recover = (name: WorkerName) =>
    Effect.flatMap(TxRef.get(blocked), (current) =>
      current.has(name) ? recheck(name) : Effect.succeed<Recovery>({ _tag: "Recovered" }),
    );

  /**
   * Supervises `checks`, the checks of `worker` that run in the background. A defect ends them: it is
   * logged with its cause, and the Worker takes no Attempt and isn't checked again on its own.
   */
  const supervised = (worker: WorkerName, checks: Effect.Effect<void>) =>
    checks.pipe(
      Effect.tapCause((cause) =>
        Cause.hasDies(cause)
          ? Effect.logError(
              "A worker check stopped on an unexpected error; scheduling disabled until a later check passes",
              { worker, cause },
            ).pipe(
              Effect.andThen(
                TxRef.update(blocked, (current) => new Map(current).set(worker, CRASHED_MESSAGE)),
              ),
              Effect.andThen(changed(worker)),
            )
          : Effect.void,
      ),
    );

  /**
   * Retries the `pull` preflight of the blocked Worker `name` until it passes: at once if `first`
   * is `now`, or in the background of a Worker that isn't blocked if `first` is `unblocked`, then
   * after 1, 2, and 5 minutes, and then every 10 minutes. A configuration save that checks the
   * Worker again or removes it interrupts the retries.
   */
  const retry = (name: WorkerName, first: "now" | "later" | "unblocked") =>
    Effect.gen(function* () {
      if (first === "now" && (yield* recover(name))._tag === "Recovered") return;
      if (first === "unblocked" && (yield* recheck(name, true))._tag === "Recovered") return;
      for (let failures = 0; ; failures += 1) {
        const minutes = [1, 2, 5][failures] ?? 10;
        yield* Effect.logInfo("Worker preflight will be retried; its runs wait", {
          worker: name,
          retryAfterMinutes: minutes,
        });
        yield* Effect.sleep(Duration.minutes(minutes));
        if ((yield* recover(name))._tag === "Recovered") return;
      }
    }).pipe((retries) => supervised(name, retries));

  /**
   * Starts the `pull` preflight of the Attempt `image` that a `defer` preflight of `worker` found
   * missing, and its retries while it fails. The caller has blocked the Worker with
   * `pullingMessage`.
   */
  const pullLater = Effect.fn("WorkerScheduler.pullAttemptImageLater")(function* (
    worker: WorkerName,
    image: ContainerImage,
  ) {
    yield* Effect.annotateCurrentSpan({ worker, image });
    yield* Effect.logInfo(
      "The worker doesn't have its attempt image; a preflight pulls and checks it, and the worker takes no attempt until it passes",
      { worker, image },
    );
    yield* FiberMap.run(retries, worker, retry(worker, "now"));
  });

  /**
   * Starts a `pull` preflight of `worker`, which passed a `defer` preflight with the `image` of the
   * machine although its tag can have moved. The Worker stays available, and its Attempts start,
   * until the preflight fails; it's then blocked and retried. `attemptFailed` stops the preflight.
   */
  const pullMoved = Effect.fn("WorkerScheduler.pullMovedAttemptImage")(function* (
    worker: WorkerName,
    image: ContainerImage,
  ) {
    yield* Effect.annotateCurrentSpan({ worker, image });
    yield* Effect.logInfo(
      "The save checked the attempt image that the worker has; a preflight now pulls its tag, which can have moved",
      { worker, image },
    );
    yield* FiberMap.run(retries, worker, retry(worker, "unblocked"));
  });

  /**
   * Runs the startup check of `worker`. The Worker takes Attempts as soon as it passes; after a
   * failure or without an answer in time, the retries run.
   */
  const checkAtStartup = Effect.fn("WorkerScheduler.startupPreflight")(function* (
    worker: Worker,
    roster: PreflightRoster,
  ) {
    const { name } = worker;
    yield* Effect.annotateCurrentSpan({ worker: name });
    const { result } = yield* check(worker, roster, "pull", withinCheckLimit);
    if (Result.isFailure(result)) {
      const error = result.failure;
      yield* TxRef.update(blocked, (current) => new Map(current).set(name, error.message));
      yield* Effect.logWarning("Worker preflight failed; scheduling disabled", {
        worker: name,
        errorTag: error._tag,
        message: error.message,
      });
      yield* FiberMap.run(retries, name, retry(name, "later"));
    } else yield* Effect.logInfo("Worker startup preflight passed", { worker: name });
  });

  /** Records that the startup check of `name` ended, whatever its result. */
  const startupCheckEnded = Effect.fn("WorkerScheduler.startupPreflightEnded")(function* (
    name: WorkerName,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: name });
    yield* TxRef.update(unpassed, (current) =>
      current.get(name) === "checking" ? new Map(current).set(name, "unanswered") : current,
    );
    yield* TxRef.update(
      requested,
      (current) => new Set([...current].filter((worker) => worker !== name)),
    );
    yield* changed(name);
  });

  /**
   * Starts the startup check of each Worker and returns without waiting for one. No Worker takes an
   * Attempt before its check passes, and a configuration save waits until every check has ended.
   */
  const start = Effect.fn("WorkerScheduler.preflight")(function* (
    workers: ReadonlyArray<Worker>,
    roster: PreflightRoster,
  ) {
    yield* Ref.set(configuration, { workers, roster });
    const names = workers.map(({ name }) => name);
    yield* TxRef.set(unpassed, new Map(names.map((name) => [name, "checking"])));
    yield* TxRef.set(requested, new Set(names));
    yield* exclusive
      .withPermit(
        Effect.forEach(
          workers,
          (worker) =>
            supervised(worker.name, checkAtStartup(worker, roster)).pipe(
              Effect.ensuring(startupCheckEnded(worker.name)),
              // `supervised` reported a defect, which must not end the checks of the other Workers.
              Effect.exit,
            ),
          { concurrency: "unbounded", discard: true },
        ),
      )
      .pipe(
        Effect.andThen(Deferred.succeed(startupChecked, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
  });

  const run = Effect.fn("WorkerScheduler.runPreflight")(function* (
    name: WorkerName,
    leased: Effect.Effect<number>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: name });
    const acquire = Effect.tx(
      Effect.gen(function* () {
        if ((yield* inFlight).has(name))
          return yield* WorkerPreflightRejectedError.make({
            worker: name,
            reason: "preflight-running",
            message: `Preflight is already running on worker "${name}".`,
          });
        if ((yield* leased) > 0)
          return yield* WorkerPreflightRejectedError.make({
            worker: name,
            reason: "attempt-running",
            message: `An attempt is running on worker "${name}". Run preflight after all attempts end.`,
          });
        yield* TxRef.update(requested, (current) => new Set([...current, name]));
      }),
    );
    return yield* Effect.acquireUseRelease(
      acquire,
      () =>
        exclusive.withPermit(
          Effect.gen(function* () {
            const { workers, roster } = yield* Ref.get(configuration);
            const worker = workers.find((worker) => worker.name === name);
            if (worker === undefined)
              return yield* WorkerPreflightRejectedError.make({
                worker: name,
                reason: "not-configured",
                message: `Worker "${name}" is not configured.`,
              });
            yield* Effect.logInfo("On-demand worker preflight started", { worker: name });
            const { result } = yield* check(worker, roster, "pull");
            if (Result.isFailure(result)) {
              yield* TxRef.update(blocked, (current) =>
                new Map(current).set(name, result.failure.message),
              );
              yield* Effect.logWarning("On-demand worker preflight failed; scheduling disabled", {
                worker: name,
                errorTag: result.failure._tag,
                message: result.failure.message,
              });
              yield* FiberMap.run(retries, name, retry(name, "later"));
            } else {
              yield* TxRef.update(blocked, (current) => withoutWorker(current, name));
              yield* FiberMap.remove(retries, name);
              yield* Effect.logInfo("On-demand worker preflight passed; scheduling resumed", {
                worker: name,
              });
            }
            const [stored, dropped] = yield* Ref.modify(records, (state) => {
              const previous = state.current.get(name) ?? unchecked(name);
              const pruned = withRoster(previous, roster);
              const kept = new Set(pruned.harnesses.map(({ harness }) => harness));
              return [
                [
                  pruned,
                  previous.harnesses.flatMap(({ harness }) => (kept.has(harness) ? [] : [harness])),
                ] as const,
                { ...state, current: new Map(state.current).set(name, pruned) },
              ];
            });
            if (dropped.length > 0)
              yield* Effect.logInfo(
                "On-demand worker preflight dropped the results of harnesses that no saved agent uses",
                { worker: name, harnesses: dropped },
              );
            yield* changed(name);
            return stored;
          }),
        ),
      () =>
        TxRef.update(
          requested,
          (current) => new Set([...current].filter((worker) => worker !== name)),
        ),
    ).pipe(
      Effect.tapError((error) =>
        Effect.logInfo("On-demand worker preflight refused", {
          worker: name,
          reason: error.reason,
        }),
      ),
    );
  });

  /**
   * Applies the preflights of a configuration save: records each of `probed`, and resumes
   * scheduling on its Worker, unless the preflight found the Worker's Attempt image missing.
   * That Worker waits for a preflight that pulls the image. A Worker whose image has a moving tag
   * is preflighted again, and takes Attempts meanwhile. A Worker whose preflight is superseded
   * stays blocked and is preflighted again at once, and so is each other blocked Worker when
   * `roster` drops a harness.
   */
  const accept = Effect.fn("WorkerScheduler.acceptPreflight")(function* (
    declared: ReadonlyArray<Worker>,
    roster: PreflightRoster,
    probed: ReadonlyArray<PassedCheck>,
  ) {
    const kept = new Set(roster.brains.map(({ harness }) => harness));
    const droppedHarnesses = new Set(
      (yield* Ref.get(configuration)).roster.brains.flatMap(({ harness }) =>
        kept.has(harness) ? [] : [harness],
      ),
    );
    const names = new Set(declared.map(({ name }) => name));
    const left = (yield* Ref.get(configuration)).workers.flatMap(({ name }) =>
      names.has(name) ? [] : [name],
    );
    yield* Ref.set(configuration, { workers: declared, roster });
    yield* TxRef.update(
      unpassed,
      (current) => new Map([...current].filter(([worker]) => names.has(worker))),
    );
    const outdated = yield* Effect.filter(probed, ({ worker, failuresBefore }) =>
      isSuperseded(worker, failuresBefore),
    );
    const stale = new Set(outdated.map(({ worker }) => worker));
    const passed = probed.filter(({ worker }) => !stale.has(worker));
    yield* Effect.forEach(
      passed,
      ({ worker, roster, checkedAt, report, failuresBefore }) =>
        record(worker, roster, checkedAt, Result.succeed(report), failuresBefore),
      { discard: true },
    );
    const checked = new Set(passed.map(({ worker }) => worker));
    const missing = new Map(
      passed.flatMap(({ worker, report }) =>
        Option.isSome(report.missingImage) ? [[worker, report.missingImage.value] as const] : [],
      ),
    );
    const previous = yield* TxRef.get(blocked);
    const next = new Map([
      ...[...previous].filter(([worker]) => names.has(worker) && !checked.has(worker)),
      ...[...missing].map(([worker, image]) => [worker, pullingMessage(image)] as const),
    ]);
    yield* TxRef.set(blocked, next);
    // An earlier save's pull of a moving tag can still check a Worker that isn't blocked.
    yield* Effect.forEach(
      [...left, ...checked].filter((worker) => !previous.has(worker)),
      Effect.fnUntraced(function* (worker) {
        if (!(yield* FiberMap.has(retries, worker))) return;
        yield* FiberMap.remove(retries, worker);
        yield* Effect.logInfo("Stopped the background preflight of the worker's moving image tag", {
          worker,
          reason: names.has(worker)
            ? "The save checked the worker again"
            : "The worker left the configuration",
        });
      }),
      { discard: true },
    );
    yield* Effect.forEach(missing, ([worker, image]) => pullLater(worker, image), {
      discard: true,
    });
    yield* Effect.forEach(
      stale,
      (worker) =>
        Effect.logInfo(
          "Ignored the save's preflight of a worker; the worker stays blocked and is preflighted again now",
          { worker, reason: SUPERSEDED_REASON },
        ).pipe(Effect.andThen(FiberMap.run(retries, worker, retry(worker, "now")))),
      { discard: true },
    );
    if (droppedHarnesses.size > 0)
      yield* Effect.forEach(
        [...next.keys()].filter((worker) => !missing.has(worker) && !stale.has(worker)),
        (worker) =>
          Effect.logInfo(
            "The save removed the last agent of a harness; the blocked worker is preflighted again now",
            { worker, harnesses: [...droppedHarnesses] },
          ).pipe(Effect.andThen(FiberMap.run(retries, worker, retry(worker, "now")))),
        { discard: true },
      );
    yield* Effect.forEach(
      [...previous.keys()].filter((worker) => !next.has(worker)),
      (worker) =>
        FiberMap.remove(retries, worker).pipe(
          Effect.andThen(
            Effect.logInfo(
              names.has(worker)
                ? "Worker preflight passed on reload; scheduling resumed"
                : "Failed worker removed; preflight retries stopped",
              { worker },
            ),
          ),
        ),
      { discard: true },
    );
    yield* Effect.forEach(
      passed,
      ({ worker, report }) =>
        Option.isSome(report.unpulledImage)
          ? pullMoved(worker, report.unpulledImage.value)
          : Effect.void,
      { discard: true },
    );
  });

  /**
   * Preflights the Workers whose connection a configuration save changed, without pulling their
   * Attempt images. Retries the ones that fail, and then pulls the images that the machines lack
   * and those whose tags can have moved.
   */
  const refresh = Effect.fn("WorkerScheduler.refreshPreflight")(function* (
    workers: ReadonlyArray<Worker>,
  ) {
    yield* Effect.annotateCurrentSpan({ workers: workers.map(({ name }) => name) });
    yield* TxRef.update(
      blocked,
      (current) =>
        new Map([
          ...current,
          ...workers.map(({ name }) => [name, "Checking changed worker connection"] as const),
        ]),
    );
    const { roster } = yield* Ref.get(configuration);
    yield* Effect.forEach(
      workers,
      (worker) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(retries, worker.name);
          yield* Effect.logInfo("Worker connection changed; running attempts keep their machine", {
            worker: worker.name,
          });
          const checked = yield* check(worker, roster, "defer");
          const { result } = checked;
          const recovery = yield* settle(worker.name, checked);
          if (recovery._tag === "Failing")
            yield* FiberMap.run(retries, worker.name, retry(worker.name, "later"));
          else if (recovery._tag === "ImageMissing") yield* pullLater(worker.name, recovery.image);
          else if (
            recovery._tag === "Recovered" &&
            Result.isSuccess(result) &&
            Option.isSome(result.success.unpulledImage)
          )
            yield* pullMoved(worker.name, result.success.unpulledImage.value);
        }),
      { concurrency: "unbounded", discard: true },
    );
  });

  /** Completes once `worker` isn't blocked and no check runs that its Attempts wait for. */
  const wait = (worker: WorkerName) =>
    Effect.tx(
      Effect.gen(function* () {
        if (
          (yield* TxRef.get(blocked)).has(worker) ||
          (yield* TxRef.get(requested)).has(worker) ||
          (yield* TxRef.get(running)).some((check) => check.worker === worker && !check.background)
        )
          return yield* Effect.txRetry;
      }),
    );

  /**
   * Completes once the startup check of `worker` ends, and returns whether the Worker answered it
   * or a later check.
   */
  const ended = (worker: WorkerName) =>
    Effect.tx(
      Effect.gen(function* () {
        const state = (yield* TxRef.get(unpassed)).get(worker);
        if (state === "checking") return yield* Effect.txRetry;
        return state !== "unanswered";
      }),
    );

  /** Completes once `worker` answered a check, passed or not, or a save removed it. */
  const answered = (worker: WorkerName) =>
    Effect.tx(
      Effect.gen(function* () {
        const state = (yield* TxRef.get(unpassed)).get(worker);
        if (state === "checking" || state === "unanswered") return yield* Effect.txRetry;
      }),
    );

  /** Returns whether `worker` passed its startup check or a later one, or a save removed it. */
  const hasPassed = (worker: WorkerName) =>
    Effect.map(TxRef.get(unpassed), (current) => !current.has(worker));

  /**
   * Completes with `None` once `hasPassed` returns true for `worker`, or before that with the reason
   * why it takes no Attempt, once that reason differs from `known`.
   */
  const passedOrReason = (worker: WorkerName, known: Option.Option<string>) =>
    Effect.tx(
      Effect.gen(function* () {
        if (!(yield* TxRef.get(unpassed)).has(worker)) return Option.none<string>();
        const reason = (yield* TxRef.get(blocked)).get(worker);
        if (reason === undefined || Option.contains(known, reason)) return yield* Effect.txRetry;
        return Option.some(reason);
      }),
    );

  const unavailable = TxRef.get(blocked).pipe(
    Effect.map((current) => [...current].map(([worker, message]) => ({ worker, message }))),
  );

  return {
    wait,
    start,
    /** The startup checks, for the engine and the reattachments. */
    checks: { ended, answered, hasPassed, passedOrReason },
    /** The part of `WorkerStatus` that the checks give. */
    status: {
      checking: inFlight,
      unavailable,
      startupFailures: Deferred.await(startupChecked).pipe(Effect.andThen(unavailable)),
      preflights: Effect.all([Ref.get(records), Ref.get(configuration)]).pipe(
        Effect.map(([{ current }, { roster }]) =>
          [...current.values()].map((preflight) => withRoster(preflight, roster)),
        ),
      ),
    },
    run,
    refresh,
    check,
    probeReload,
    machineFailed,
    attemptFailed,
    machineCreated,
    accept,
    exclusive,
    blocked: Effect.all([TxRef.get(blocked), TxRef.get(requested)]).pipe(
      Effect.map(([blocked, requested]) => new Set([...blocked.keys(), ...requested])),
    ),
  };
});
