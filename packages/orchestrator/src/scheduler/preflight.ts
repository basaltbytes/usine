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
  Fiber,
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
import {
  EMPTY_ROSTER,
  type PreflightRoster,
  type ReloadCheck,
  type WorkerRosters,
} from "./roster.ts";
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

/** Returns `preflight` without the harnesses that no brain of `roster` uses. */
const withRoster = (preflight: WorkerPreflight, roster: PreflightRoster): WorkerPreflight => {
  const harnesses = new Set(roster.brains.map(({ harness }) => harness));
  return {
    ...preflight,
    harnesses: preflight.harnesses.filter(({ harness }) => harnesses.has(harness)),
  };
};

interface PreflightConfiguration {
  readonly workers: ReadonlyArray<Worker>;
  readonly rosters: WorkerRosters;
}

const rosterIn = (rosters: WorkerRosters, worker: WorkerName): PreflightRoster =>
  rosters.get(worker) ?? EMPTY_ROSTER;

/**
 * What a Worker needs after a preflight that retried it: nothing, more retries, or a `pull`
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
    rosters: new Map(),
  });
  const records = yield* TxRef.make<PreflightRecords>({
    current: new Map(),
    beforeMachineFailures: new Map(),
  });
  const blocked = yield* TxRef.make<ReadonlyMap<WorkerName, string>>(new Map());
  const { failureCount, supersede, unlessSuperseded } = yield* supersededPreflightsFor(blocked);
  const requested = yield* TxRef.make<ReadonlySet<WorkerName>>(new Set());
  const checking = yield* TxRef.make<ReadonlySet<WorkerName>>(new Set());
  // The Workers of the startup that haven't passed a check yet.
  const unpassed = yield* TxRef.make<ReadonlyMap<WorkerName, BeforeFirstPass>>(new Map());
  const startupChecked = yield* Deferred.make<void>();
  const inFlight = Effect.all([TxRef.get(requested), TxRef.get(checking)]).pipe(
    Effect.map(([requested, checking]) => new Set([...requested, ...checking])),
  );
  const retries = yield* FiberMap.make<WorkerName>();
  const exclusive = yield* Semaphore.make(1);

  /**
   * Disables scheduling on `worker` for `reason`, or resumes it if `reason` is `None`. Returns
   * whether the Worker was blocked.
   */
  const setBlocked = (worker: WorkerName, reason: Option.Option<string>) =>
    TxRef.modify(blocked, (current) => [
      current.has(worker),
      Option.match(reason, {
        onNone: () => withoutWorker(current, worker),
        onSome: (message) => new Map(current).set(worker, message),
      }),
    ]);

  /**
   * Records a check of `worker` in one transaction, which can be part of the caller's. Returns
   * whether the check replaced that of a failed machine creation, for `logReplaced`.
   */
  const record = Effect.fn("WorkerScheduler.recordPreflight")(function* (
    worker: WorkerName,
    roster: PreflightRoster,
    checkedAt: DateTime.Utc,
    outcome: Result.Result<PreflightReport, ExecutorError>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    if (isPass(outcome)) yield* TxRef.update(unpassed, (current) => withoutWorker(current, worker));
    else if (Result.isSuccess(outcome) || !isUnansweredCheck(outcome.failure))
      yield* TxRef.update(unpassed, (current) =>
        current.has(worker) ? new Map(current).set(worker, "failing") : current,
      );
    return yield* TxRef.modify(records, ({ current, beforeMachineFailures }) => [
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
  }, Effect.tx);

  /** Logs that a recorded check replaced that of a failed machine creation, if `replaced`. */
  const logReplaced = (worker: WorkerName, replaced: boolean) =>
    replaced
      ? Effect.logInfo(
          "A newer worker check replaced the failed machine creation's check; the next machine doesn't restore the earlier record",
          { worker },
        )
      : Effect.void;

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
    const recorded = yield* unlessSuperseded(
      worker,
      failuresBefore,
      record(worker, roster, checkedAt, outcome.value),
    );
    yield* logReplaced(
      worker,
      Option.getOrElse(recorded, () => false),
    );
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
    yield* TxRef.update(records, ({ current, beforeMachineFailures }) => {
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
    const checkedAt = yield* DateTime.now;
    const replaced = yield* Effect.tx(
      supersede(worker).pipe(
        Effect.andThen(setBlocked(worker, Option.some(error.message))),
        Effect.andThen(record(worker, roster, checkedAt, Result.fail(error))),
      ),
    );
    const stopped = yield* FiberMap.has(retries, worker);
    yield* FiberMap.run(retries, worker, retry(worker, "later"));
    yield* logReplaced(worker, replaced);
    if (stopped)
      yield* Effect.logInfo("Stopped the worker's earlier preflight retries and started new ones", {
        worker,
        capability: error.capability,
        reason: "A worker check failed while an attempt prepared",
      });
    yield* Effect.logWarning(
      "A worker check failed while an attempt prepared; scheduling disabled until preflight passes",
      { worker, capability: error.capability, message: error.message },
    );
    yield* changed(worker);
  });

  /**
   * Records a machine that the Worker created: its check if it got one, or else the record from
   * before the machine creation failures that the current record shows. The creation started at
   * `failuresBefore`, and a superseded check isn't recorded.
   */
  const machineCreated = Effect.fn("WorkerScheduler.recordMachineCreation")(function* (
    worker: WorkerName,
    checked: Option.Option<MachineCheck>,
    failuresBefore: number,
  ) {
    yield* Effect.annotateCurrentSpan({ worker });
    if (Option.isSome(checked)) {
      const { brains, decisions, containerLimits, findings, gatewayUpgrade, models } =
        checked.value;
      const checkedAt = yield* DateTime.now;
      const recorded = yield* unlessSuperseded(
        worker,
        failuresBefore,
        record(
          worker,
          { brains, decisions },
          checkedAt,
          Result.succeed({ ...fullPreflight, containerLimits, findings, gatewayUpgrade, models }),
        ),
      );
      if (Option.isNone(recorded))
        return yield* Effect.logInfo(
          "Ignored the check of a new machine; scheduling stays disabled",
          { worker, reason: SUPERSEDED_REASON },
        );
      yield* logReplaced(worker, recorded.value);
      return yield* changed(worker);
    }
    const restored = yield* TxRef.modify(records, (state) => {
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
   * `checking`. With `image` `defer`, as a configuration save runs it, an SSH Worker pulls no
   * Attempt image. `limit` bounds the check.
   */
  const preflightWorker = (
    worker: Worker,
    roster: PreflightRoster,
    image: PreflightImage,
    onExit: (exit: Exit.Exit<PreflightReport, ExecutorError>) => Effect.Effect<void>,
    limit: typeof withinCheckLimit = (check) => check,
  ) =>
    Effect.acquireUseRelease(
      TxRef.update(checking, (current) => new Set([...current, worker.name])).pipe(
        Effect.andThen(changed(worker.name)),
      ),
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
        ),
      () =>
        TxRef.update(
          checking,
          (current) => new Set([...current].filter((name) => name !== worker.name)),
        ).pipe(Effect.andThen(changed(worker.name))),
    );

  /** Preflights `worker` for `roster` within `limit`, and records and returns the result. */
  const check = Effect.fn("WorkerScheduler.checkPreflight")(function* (
    worker: Worker,
    roster: PreflightRoster,
    image: PreflightImage,
    limit?: typeof withinCheckLimit,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: worker.name, image });
    const failuresBefore = yield* failureCount(worker.name);
    const result = yield* preflightWorker(
      worker,
      roster,
      image,
      (exit) => recordExit(worker.name, roster, exit, failuresBefore),
      limit,
    ).pipe(Effect.result);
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
    const report = yield* preflightWorker(worker, roster, image, () => Effect.void).pipe(
      // The save shows the message without the Worker.
      Effect.mapError((error) =>
        error._tag === "ExecutorOperationError" && isUnansweredCheck(error)
          ? named(worker.name, error)
          : error,
      ),
    );
    const checkedAt = yield* DateTime.now;
    return { worker: worker.name, roster, checkedAt, report, failuresBefore } satisfies PassedCheck;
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
   * Records `result`, a preflight that retried the blocked Worker `name`. A passed preflight
   * resumes scheduling on the Worker, unless it found its Attempt image missing. A superseded one
   * changes nothing.
   */
  const settle = Effect.fn("WorkerScheduler.settlePreflight")(function* (
    name: WorkerName,
    { result, failuresBefore }: Effect.Success<ReturnType<typeof check>>,
  ) {
    yield* Effect.annotateCurrentSpan({ worker: name });
    const reason = Result.match(result, {
      onFailure: ({ message }) => Option.some(message),
      onSuccess: ({ missingImage }) => Option.map(missingImage, pullingMessage),
    });
    const settled = yield* unlessSuperseded(name, failuresBefore, setBlocked(name, reason));
    if (Option.isNone(settled)) {
      yield* Effect.logInfo("Ignored the result of a worker preflight; scheduling stays disabled", {
        worker: name,
        reason: SUPERSEDED_REASON,
      });
      return { _tag: "Superseded" } satisfies Recovery;
    }
    yield* changed(name);
    if (Result.isFailure(result)) {
      yield* Effect.logWarning("Worker preflight still fails; scheduling stays disabled", {
        worker: name,
        errorTag: result.failure._tag,
        message: result.failure.message,
      });
      return { _tag: "Failing" } satisfies Recovery;
    }
    const missing = result.success.missingImage;
    if (Option.isSome(missing))
      return { _tag: "ImageMissing", image: missing.value } satisfies Recovery;
    yield* Effect.logInfo("Worker preflight passed; scheduling resumed", { worker: name });
    return { _tag: "Recovered" } satisfies Recovery;
  });

  /**
   * Runs a `pull` preflight of the blocked Worker `name` with the current roster, unless a
   * configuration save unblocked or removed it. The preflight runs outside `exclusive`, and its
   * result is settled inside it.
   */
  const recover = Effect.fn("WorkerScheduler.retryPreflight")(function* (name: WorkerName) {
    yield* Effect.annotateCurrentSpan({ worker: name });
    const recovered: Recovery = { _tag: "Recovered" };
    if (!(yield* TxRef.get(blocked)).has(name)) return recovered;
    const { workers, rosters } = yield* Ref.get(configuration);
    const worker = workers.find((worker) => worker.name === name);
    if (worker === undefined) {
      yield* Effect.logInfo("The worker left the configuration; its preflight retries stop", {
        worker: name,
      });
      return recovered;
    }
    const checked = yield* check(worker, rosterIn(rosters, name), "pull");
    return yield* exclusive.withPermit(settle(name, checked));
  });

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
   * is `now`, then after 1, 2, and 5 minutes, and then every 10 minutes. A configuration save
   * that checks the Worker again or removes it interrupts the retries.
   */
  const retry = (name: WorkerName, first: "now" | "later") =>
    Effect.gen(function* () {
      if (first === "now" && (yield* recover(name))._tag === "Recovered") return;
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
    rosters: WorkerRosters,
  ) {
    yield* Ref.set(configuration, { workers, rosters });
    const names = workers.map(({ name }) => name);
    yield* TxRef.set(unpassed, new Map(names.map((name) => [name, "checking"])));
    yield* TxRef.set(requested, new Set(names));
    yield* exclusive
      .withPermit(
        Effect.forEach(
          workers,
          (worker) =>
            supervised(worker.name, checkAtStartup(worker, rosterIn(rosters, worker.name))).pipe(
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
            const { workers, rosters } = yield* Ref.get(configuration);
            const worker = workers.find((worker) => worker.name === name);
            if (worker === undefined)
              return yield* WorkerPreflightRejectedError.make({
                worker: name,
                reason: "not-configured",
                message: `Worker "${name}" is not configured.`,
              });
            const roster = rosterIn(rosters, name);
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
              yield* TxRef.update(
                blocked,
                (current) => new Map([...current].filter(([worker]) => worker !== name)),
              );
              yield* FiberMap.remove(retries, name);
              yield* Effect.logInfo("On-demand worker preflight passed; scheduling resumed", {
                worker: name,
              });
            }
            const [stored, dropped] = yield* TxRef.modify(records, (state) => {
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
   * Applies a passed preflight of a configuration save: records it and resumes scheduling on its
   * Worker, unless it found the Worker's Attempt image missing. That Worker waits for a preflight
   * that pulls the image. A Worker whose preflight is superseded stays blocked. Returns whether a
   * new preflight of the Worker starts at once, as in the last two cases.
   */
  const acceptProbe = Effect.fn("WorkerScheduler.acceptProbedPreflight")(function* ({
    worker,
    roster,
    checkedAt,
    report,
    failuresBefore,
  }: PassedCheck) {
    yield* Effect.annotateCurrentSpan({ worker });
    // Read first: a failure of an Attempt after the transaction starts retries that must go on.
    const earlier = yield* FiberMap.get(retries, worker);
    const accepted = yield* unlessSuperseded(
      worker,
      failuresBefore,
      Effect.all({
        replaced: record(worker, roster, checkedAt, Result.succeed(report)),
        wasBlocked: setBlocked(worker, Option.map(report.missingImage, pullingMessage)),
      }),
    );
    if (Option.isNone(accepted)) {
      yield* Effect.logInfo(
        "Ignored the save's preflight of a worker; the worker stays blocked and is preflighted again now",
        { worker, reason: SUPERSEDED_REASON },
      );
      yield* FiberMap.run(retries, worker, retry(worker, "now"));
      return true;
    }
    const { replaced, wasBlocked } = accepted.value;
    yield* logReplaced(worker, replaced);
    if (Option.isSome(report.missingImage)) {
      yield* pullLater(worker, report.missingImage.value);
      return true;
    }
    if (wasBlocked) {
      if (Option.isSome(earlier)) yield* Fiber.interrupt(earlier.value);
      yield* Effect.logInfo("Worker preflight passed on reload; scheduling resumed", { worker });
    }
    return false;
  });

  /**
   * Applies a configuration save with `passed`, its preflights, and stops the retries of the
   * Workers that it removes. When a Worker's eligible roster drops a harness, that Worker is
   * preflighted again at once if it stays blocked.
   */
  const accept = Effect.fn("WorkerScheduler.acceptPreflight")(function* (
    declared: ReadonlyArray<Worker>,
    rosters: WorkerRosters,
    passed: ReadonlyArray<PassedCheck>,
  ) {
    const previousRosters = (yield* Ref.get(configuration)).rosters;
    yield* Ref.set(configuration, { workers: declared, rosters });
    const names = new Set(declared.map(({ name }) => name));
    yield* TxRef.update(
      unpassed,
      (current) => new Map([...current].filter(([worker]) => names.has(worker))),
    );
    const removed = yield* TxRef.modify(blocked, (current) => [
      [...current.keys()].filter((worker) => !names.has(worker)),
      new Map([...current].filter(([worker]) => names.has(worker))),
    ]);
    yield* Effect.forEach(
      removed,
      (worker) =>
        FiberMap.remove(retries, worker).pipe(
          Effect.andThen(
            Effect.logInfo("Failed worker removed; preflight retries stopped", { worker }),
          ),
        ),
      { discard: true },
    );
    const rechecked = yield* Effect.filter(passed, acceptProbe);
    const starting = new Set(rechecked.map(({ worker }) => worker));
    yield* Effect.forEach(
      [...(yield* TxRef.get(blocked)).keys()].filter((worker) => !starting.has(worker)),
      (worker) => {
        const kept = new Set(rosterIn(rosters, worker).brains.map(({ harness }) => harness));
        const droppedHarnesses = new Set(
          rosterIn(previousRosters, worker).brains.flatMap(({ harness }) =>
            kept.has(harness) ? [] : [harness],
          ),
        );
        if (droppedHarnesses.size === 0)
          return Effect.logInfo(
            "The save removed no harness from the blocked worker; its preflight keeps its retry schedule",
            { worker },
          );
        return Effect.logInfo(
          "The save removed the last agent of a harness on this worker; the blocked worker is preflighted again now",
          { worker, harnesses: [...droppedHarnesses] },
        ).pipe(Effect.andThen(FiberMap.run(retries, worker, retry(worker, "now"))));
      },
      { discard: true },
    );
  });

  /**
   * Preflights the Workers whose connection a configuration save changed, without pulling their
   * Attempt images. Retries the ones that fail, and pulls the images that the machines lack.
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
    const { rosters } = yield* Ref.get(configuration);
    yield* Effect.forEach(
      workers,
      (worker) =>
        Effect.gen(function* () {
          yield* FiberMap.remove(retries, worker.name);
          yield* Effect.logInfo("Worker connection changed; running attempts keep their machine", {
            worker: worker.name,
          });
          const checked = yield* check(worker, rosterIn(rosters, worker.name), "defer");
          const recovery = yield* settle(worker.name, checked);
          if (recovery._tag === "Failing")
            yield* FiberMap.run(retries, worker.name, retry(worker.name, "later"));
          else if (recovery._tag === "ImageMissing") yield* pullLater(worker.name, recovery.image);
        }),
      { concurrency: "unbounded", discard: true },
    );
  });

  const wait = (worker: WorkerName) =>
    Effect.tx(
      Effect.gen(function* () {
        if ((yield* TxRef.get(blocked)).has(worker) || (yield* inFlight).has(worker))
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
      preflights: Effect.all([TxRef.get(records), Ref.get(configuration)]).pipe(
        Effect.map(([{ current }, { rosters }]) =>
          [...current.values()].map((preflight) =>
            withRoster(preflight, rosterIn(rosters, preflight.worker)),
          ),
        ),
      ),
    },
    run,
    refresh,
    check,
    probeReload,
    failureCount,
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
