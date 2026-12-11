import { CycleGeneration } from "@usine/core/cycle-budget";
import { ItemKey } from "@usine/core/item";
import { jsonKey } from "@usine/core/json-key";
import type { LoopName } from "@usine/core/loop";
import { canonicalRepositoryName, type RepositoryName } from "@usine/core/repository";
import type { SubmissionResult } from "@usine/core/run/submission";
import type { PluginError } from "@usine/plugin";
import { PluginFailures } from "@usine/plugin/host";
import type {
  Observation,
  SourceContext,
  SubscribedLoop,
  Subscriptions,
  TriggerIntake,
} from "@usine/plugin/source";
import { Clock, Cron, DateTime, Duration, Effect, Option, Ref, Result, Schema } from "effect";
import { type ScheduleCycle, ScheduleCronFailure, ScheduleTickFailure } from "./cycle.ts";
import { scheduleCycleReports } from "./failures.ts";
import { ScheduleSettings, scheduleStream } from "./streams.ts";

/** The maximum concurrent ticks, kept small to avoid piling up the core's write transactions. */
const FANOUT_CONCURRENCY = 4;
/** The longest wait between two cycles, and the wait when no schedule has a next boundary. */
const IDLE_WAKE_MILLIS = 60_000;

interface WatchedSchedule {
  readonly loop: SubscribedLoop;
  readonly settings: ScheduleSettings;
}

interface ScheduleBoundaries {
  readonly latest: DateTime.Utc;
  readonly latestLocal: string;
  readonly next: DateTime.Utc;
}

interface DueTick extends WatchedSchedule {
  readonly repository: RepositoryName;
  readonly scheduledAt: DateTime.Utc;
  readonly scheduledAtLocal: string;
}

/** What one due tick gave: a submission, a condition that didn't hold, or an evaluation failure. */
type TickOutcome =
  | { readonly _tag: "Submitted"; readonly result: SubmissionResult }
  | { readonly _tag: "Skipped" }
  | { readonly _tag: "EvaluationFailed" };

/** The latest boundary that a loop's tick was submitted for, under the loop's trigger key. */
interface FiredTick {
  readonly key: string;
  readonly at: number;
}

const decodeSettings = Schema.decodeUnknownOption(ScheduleSettings);

/**
 * Returns the subscribed loops on the schedule stream with their settings. Logs and leaves out a
 * loop whose settings don't decode, which the core's checks of the stream's settings prevent.
 */
const watchedSchedules = Effect.fn("ScheduleTicks.watchedSchedules")(function* (
  loops: ReadonlyArray<SubscribedLoop>,
) {
  const watched: Array<WatchedSchedule> = [];
  for (const loop of loops) {
    if (loop.stream !== scheduleStream.name) continue;
    const settings = decodeSettings(loop.settings);
    if (Option.isNone(settings)) {
      yield* Effect.logError("Schedule loop skipped: its trigger settings have no valid cron", {
        loop: loop.name,
      });
      continue;
    }
    watched.push({ loop, settings: settings.value });
  }
  return watched;
});

/**
 * Returns the latest occurrence at or before `now`, since `Cron.prev` alone excludes an exact
 * match. Across a DST fall-back, both UTC instants of the repeated local time are boundaries.
 * A local time skipped by a DST spring-forward moves forward by the length of the gap: with a
 * one-hour gap, 02:15 fires at 03:15 and 02:30 at 03:30.
 */
const latestScheduledAt = (cron: Cron.Cron, now: DateTime.Utc): DateTime.Utc => {
  const minuteBoundary = DateTime.toDateUtc(now);
  minuteBoundary.setUTCSeconds(0, 0);
  return DateTime.fromDateUnsafe(
    Cron.match(cron, minuteBoundary) ? minuteBoundary : Cron.prev(cron, minuteBoundary),
  );
};

const nextScheduledAt = (cron: Cron.Cron, now: DateTime.Utc): DateTime.Utc =>
  DateTime.fromDateUnsafe(Cron.next(cron, DateTime.toDateUtc(now)));

const localTime = (scheduledAt: DateTime.Utc, tz: string): string =>
  Option.match(DateTime.setZoneNamed(scheduledAt, tz), {
    onNone: () => DateTime.formatIso(scheduledAt),
    onSome: DateTime.formatIsoZoned,
  });

const earliest = (values: ReadonlyArray<DateTime.Utc>): Option.Option<DateTime.Utc> => {
  if (values.length === 0) return Option.none();
  return DateTime.make(Math.min(...values.map(DateTime.toEpochMillis)));
};

/**
 * The item of a repository's ticks. It keeps the `github` prefix that it had before the schedule
 * stream became a plugin, so that its runs keep their item.
 */
const itemKey = (repository: RepositoryName): ItemKey =>
  ItemKey.make(jsonKey(["github", canonicalRepositoryName(repository)]));

const tickPayload = (due: DueTick): Schema.JsonObject => ({
  tick: {
    scheduledAt: DateTime.formatIso(due.scheduledAt),
    scheduledAtLocal: due.scheduledAtLocal,
    cron: due.settings.cron,
    tz: due.settings.tz,
  },
});

/**
 * Returns the observation of a due tick for its loop alone. Its fingerprint is the canonical
 * repository name and the tick's time, so its dedup keys and Run IDs are those of the schedule
 * triggers before the intake.
 */
const tickObservation = (due: DueTick): Observation => ({
  stream: due.loop.stream,
  repository: due.repository,
  item: itemKey(due.repository),
  cycleGeneration: CycleGeneration.make(0),
  payload: tickPayload(due),
  changedAt: Option.none(),
  fingerprint: [canonicalRepositoryName(due.repository), DateTime.formatIso(due.scheduledAt)],
  revision: Option.none(),
  loops: Option.some([due.loop.name]),
  revokeScope: "all",
});

class CronBoundaryError extends Schema.TaggedError<
  CronBoundaryError,
  { readonly Brand: unique symbol }
>()("CronBoundaryError", {
  cause: Schema.Defect(),
}) {}

/**
 * Returns the schedule source's ticking: `tick` evaluates the latest due tick of every subscribed
 * schedule loop at one instant, and `run` ticks until interrupted. The fired-tick memory lives as
 * long as the returned value.
 */
export const scheduleTicks = Effect.gen(function* () {
  const failures = yield* PluginFailures;
  // Remembers fired ticks to skip repeat work. After a restart, or when a loop's trigger changes,
  // no tick is remembered and the latest missed tick fires; the core's dedup ledger keeps a tick
  // from opening a second run.
  const lastFired = yield* Ref.make<ReadonlyMap<LoopName, FiredTick>>(new Map());
  // Cron sources were checked when the configuration loaded, so `parseUnsafe` doesn't throw;
  // results are cached by cron and time zone. A repeated local time fires at both of its instants.
  const parsedCrons = new Map<string, Cron.Cron>();
  const cronFor = ({ settings }: WatchedSchedule): Cron.Cron => {
    const key = jsonKey([settings.cron, settings.tz]);
    const cached = parsedCrons.get(key);
    if (cached !== undefined) return cached;
    const parsed = Cron.parseUnsafe(settings.cron, settings.tz, { onDstOverlap: "both" });
    parsedCrons.set(key, parsed);
    return parsed;
  };

  const submitTick = Effect.fn("ScheduleTicks.submitTick")(function* (
    intake: TriggerIntake,
    due: DueTick,
  ) {
    const fields = {
      loop: due.loop.name,
      repository: due.repository,
      scheduledAt: DateTime.formatIso(due.scheduledAt),
    };
    yield* Effect.annotateCurrentSpan(fields);
    const result = yield* intake.observe(tickObservation(due));
    const [submitted] = result.submissions;
    if (submitted !== undefined) {
      yield* Effect.logInfo("Submitted scheduled Tick", {
        ...fields,
        scheduledAtLocal: due.scheduledAtLocal,
        result: submitted._tag,
      });
      return { _tag: "Submitted", result: submitted } satisfies TickOutcome;
    }
    if (result.failures.length > 0) {
      yield* Effect.logWarning(
        "Scheduled Tick could not be evaluated; the core reports it and the next cycle retries",
        { ...fields, failures: result.failures.length },
      );
      return { _tag: "EvaluationFailed" } satisfies TickOutcome;
    }
    yield* Effect.logDebug("Scheduled Tick did not match its expression", fields);
    return { _tag: "Skipped" } satisfies TickOutcome;
  });

  const tick = Effect.fn("ScheduleTicks.tick")(function* (
    subscriptions: Subscriptions,
    intake: TriggerIntake,
  ) {
    const now = yield* DateTime.now;
    const schedules = yield* watchedSchedules(subscriptions.loops);
    const fired = yield* Ref.get(lastFired);

    const due: Array<DueTick> = [];
    const cronFailures: Array<ScheduleCronFailure> = [];
    const boundariesByLoop = new Map<LoopName, FiredTick>();
    const nexts: Array<DateTime.Utc> = [];
    let alreadyFired = 0;
    for (const schedule of schedules) {
      const { loop, settings } = schedule;
      if (loop.repositories.length === 0) {
        yield* Effect.logWarning("Schedule loop selected no repositories", { loop: loop.name });
      }
      // Cron evaluation throws for a valid expression that matches no date, and one schedule's
      // failure must not stop the others.
      const computed = yield* Effect.try({
        try: (): ScheduleBoundaries => {
          const cron = cronFor(schedule);
          const latest = latestScheduledAt(cron, now);
          return {
            latest,
            latestLocal: localTime(latest, settings.tz),
            next: nextScheduledAt(cron, now),
          };
        },
        catch: (cause) => CronBoundaryError.make({ cause }),
      }).pipe(Effect.result);
      if (Result.isFailure(computed)) {
        const message = String(computed.failure.cause);
        yield* Effect.logError("Schedule cron boundaries could not be computed", {
          loop: loop.name,
          cron: settings.cron,
          tz: settings.tz,
          message,
        });
        cronFailures.push(
          ScheduleCronFailure.make({
            loop: loop.name,
            cron: settings.cron,
            tz: settings.tz,
            message,
          }),
        );
        continue;
      }
      const boundaries = computed.success;
      nexts.push(boundaries.next);
      const latestEpoch = DateTime.toEpochMillis(boundaries.latest);
      const last = fired.get(loop.name);
      if (last !== undefined && last.key === loop.key && last.at >= latestEpoch) {
        alreadyFired += 1;
        yield* Effect.logDebug("Tick already fired", {
          loop: loop.name,
          scheduledAt: DateTime.formatIso(boundaries.latest),
        });
        continue;
      }
      if (loop.repositories.length === 0) continue;
      boundariesByLoop.set(loop.name, { key: loop.key, at: latestEpoch });
      yield* Effect.logInfo("Schedule tick due", {
        loop: loop.name,
        cron: settings.cron,
        tz: settings.tz,
        scheduledAt: DateTime.formatIso(boundaries.latest),
        scheduledAtLocal: boundaries.latestLocal,
        repositories: loop.repositories.length,
        nextTickAt: DateTime.formatIso(boundaries.next),
      });
      for (const repository of loop.repositories) {
        due.push({
          ...schedule,
          repository,
          scheduledAt: boundaries.latest,
          scheduledAtLocal: boundaries.latestLocal,
        });
      }
    }
    yield* Effect.annotateCurrentSpan({ schedules: schedules.length, fanout: due.length });

    const settled = yield* Effect.forEach(
      due,
      (candidate) =>
        Effect.result(submitTick(intake, candidate)).pipe(
          Effect.map((result) => ({ candidate, result })),
        ),
      { concurrency: FANOUT_CONCURRENCY },
    );

    const submissions: Array<SubmissionResult> = [];
    const tickFailures: Array<ScheduleTickFailure> = [];
    const submittedLoops = new Set<LoopName>();
    const failedLoops = new Set<LoopName>();
    let skipped = 0;
    for (const { candidate, result } of settled) {
      if (Result.isSuccess(result)) {
        const outcome = result.success;
        if (outcome._tag === "Submitted") {
          submissions.push(outcome.result);
          submittedLoops.add(candidate.loop.name);
        } else if (outcome._tag === "EvaluationFailed") {
          failedLoops.add(candidate.loop.name);
        } else skipped += 1;
        continue;
      }
      const error: PluginError = result.failure;
      failedLoops.add(candidate.loop.name);
      yield* Effect.logError("Scheduled Tick failed; sibling fanout was unaffected", {
        loop: candidate.loop.name,
        repository: candidate.repository,
        scheduledAt: DateTime.formatIso(candidate.scheduledAt),
        errorTag: error._tag,
        message: error.message,
      });
      tickFailures.push(
        ScheduleTickFailure.make({
          loop: candidate.loop.name,
          repository: candidate.repository,
          scheduledAt: candidate.scheduledAt,
          errorTag: error._tag,
          message: error.message,
        }),
      );
    }

    // Only loops that submitted without a failure advance the fired-tick memory, so unmatched
    // ticks and failed loops are retried next cycle. The dedup ledger absorbs duplicate
    // submissions.
    yield* Ref.update(lastFired, (memory) => {
      const next = new Map(memory);
      for (const [loop, boundary] of boundariesByLoop) {
        if (submittedLoops.has(loop) && !failedLoops.has(loop)) next.set(loop, boundary);
      }
      return next;
    });

    const cycle: ScheduleCycle = {
      loops: schedules.length,
      fanout: due.length,
      submissions,
      skipped,
      alreadyFired,
      failures: [...cronFailures, ...tickFailures],
      nextTickAt: earliest(nexts),
    };
    yield* failures.replace(scheduleCycleReports(cycle)).pipe(
      Effect.catch((error) =>
        Effect.logError("Could not report the schedule cycle's failures", {
          message: error.message,
        }),
      ),
    );
    return cycle;
  });

  /** Waits `sleepMs`, or until the subscriptions may have changed. */
  const waitForNextTick = (changed: SourceContext["changed"], sleepMs: number) =>
    Effect.raceFirst(
      Effect.sleep(Duration.millis(sleepMs)),
      changed.pipe(
        Effect.andThen(
          Effect.logInfo(
            "Subscriptions changed; evaluating schedules now instead of after the sleep",
          ),
        ),
      ),
    );

  // `run` never returns, so wrapping it in Effect.fn would open a span that never closes; `tick`
  // opens the span for each cycle.
  const run = (context: SourceContext): Effect.Effect<never> =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        Effect.flatMap(context.subscriptions, (subscriptions) =>
          tick(subscriptions, context.intake),
        ),
      );
      if (Result.isFailure(result)) {
        yield* Effect.logError("Schedule cycle could not read its subscriptions; retrying", {
          message: result.failure.message,
          sleepMs: IDLE_WAKE_MILLIS,
        });
        // `changed` completes at once while no read has succeeded, so the retry waits the full
        // sleep.
        yield* Effect.sleep(Duration.millis(IDLE_WAKE_MILLIS));
        return;
      }
      const cycle = result.success;
      const now = yield* Clock.currentTimeMillis;
      const target = Option.match(cycle.nextTickAt, {
        onNone: () => now + IDLE_WAKE_MILLIS,
        onSome: DateTime.toEpochMillis,
      });
      const sleepMs = Math.min(IDLE_WAKE_MILLIS, Math.max(0, target - now));
      const summary = {
        loops: cycle.loops,
        fanout: cycle.fanout,
        submissions: cycle.submissions.length,
        skipped: cycle.skipped,
        alreadyFired: cycle.alreadyFired,
        failures: cycle.failures.length,
        nextTickAt: Option.match(cycle.nextTickAt, {
          onNone: () => "none",
          onSome: DateTime.formatIso,
        }),
        sleepMs,
      };
      // Quiet cycles log at Debug; cycles that acted or failed log at Info.
      if (cycle.fanout === 0 && cycle.failures.length === 0) {
        yield* Effect.logDebug("Schedule cycle complete", summary);
      } else {
        yield* Effect.logInfo("Schedule cycle complete", summary);
      }
      yield* waitForNextTick(context.changed, sleepMs);
    }).pipe(Effect.forever);

  return { tick, run };
});
