import { jsonKey } from "@usine/core/json-key";
import { ChangeBus } from "@usine/core/changes";
import { CycleGeneration } from "@usine/core/cycle-budget";
import type { ConfigFileError } from "@usine/config/file";
import type { LoadedInstance } from "@usine/config/instance";
import type { LoopFile } from "@usine/config/loop";
import type { ManagedRepo } from "@usine/config/factory";
import { ConfigParser } from "@usine/config/parser";
import { repositoryContext } from "@usine/config/payload-slices";
import { StreamCatalog, type Trigger } from "@usine/config/stream";
import type { Source } from "@usine/core/expression";
import { matchesLoop } from "@usine/config/project";
import { AttemptTask } from "@usine/core/attempt";
import { AgentName } from "@usine/core/agent";
import { DedupKey } from "@usine/core/event";
import { ItemKey } from "@usine/core/item";
import { LoopName } from "@usine/core/loop";
import { RepositoryName, canonicalRepositoryName } from "@usine/core/repository";
import {
  RunEngine,
  type EnginePersistenceError,
  type RunEngineError,
  SubmissionResult,
} from "@usine/engine/engine";
import { LoopControl } from "@usine/engine/loop-control";
import { ExpressionEngine, type ExpressionError } from "@usine/expression/expression-engine";
import {
  type Brand,
  Clock,
  Context,
  Cron,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import { reloadedFrom, type WatchedInstance } from "./reloads.ts";
import {
  configFileErrorLogFields,
  DEFAULT_BRANCH_REVISION,
  type LoopAgentResolutionError,
  type ResolvedLoop,
  resolveTriggerLoop,
  submissionLogFields,
  triggerSubmission,
} from "./trigger-submission.ts";
import { GitHubIdentity } from "@usine/github/identity";
import { ScheduleSettings, scheduleStream } from "./plugins/bundled/schedule/streams.ts";
import { streamEnvironment } from "./stream-environment.ts";

/** The maximum concurrent submissions, kept small to avoid piling up SQLite write transactions. */
const FANOUT_CONCURRENCY = 4;
/** The wake interval when no schedule has a next boundary. */
const IDLE_WAKE_MILLIS = 60_000;

/** A schedule loop's trigger: its condition and its decoded settings. */
interface ScheduleTrigger extends ScheduleSettings {
  readonly if: Source;
}

interface WatchedSchedule {
  readonly loop: LoopFile;
  readonly repositories: ReadonlyArray<ManagedRepo>;
  readonly trigger: ScheduleTrigger;
}

interface ScheduleBoundaries {
  readonly latest: DateTime.Utc;
  readonly latestLocal: string;
  readonly next: DateTime.Utc;
}

interface DueTick extends ResolvedLoop {
  readonly repository: ManagedRepo;
  readonly scheduledAt: DateTime.Utc;
  readonly scheduledAtLocal: string;
  readonly trigger: ScheduleTrigger;
}

type ScheduleTriggerError = ConfigFileError | ExpressionError | RunEngineError;

const scheduleFailureLogFields = (error: ScheduleTriggerError) => {
  const common = { errorTag: error._tag, message: error.message };
  if (error._tag === "ConfigFileError") {
    return { ...common, ...configFileErrorLogFields(error) };
  }
  if (error._tag === "ExpressionCheckError" || error._tag === "ExpressionEvaluationError") {
    return { ...common, expression: error.source };
  }
  return common;
};

/** A schedule Loop whose Agent is no longer in the loaded roster. */
export class ScheduleAgentFailure extends Schema.TaggedClass<
  ScheduleAgentFailure,
  Brand.Brand<"@usine/orchestrator/schedule-triggers/ScheduleAgentFailure">
>("@usine/orchestrator/ScheduleAgentFailure")("ScheduleAgentFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The referenced agent name. */
  agent: AgentName,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/** A selected repository whose Tick couldn't be evaluated or submitted. */
export class ScheduleTickFailure extends Schema.TaggedClass<
  ScheduleTickFailure,
  Brand.Brand<"@usine/orchestrator/schedule-triggers/ScheduleTickFailure">
>("@usine/orchestrator/ScheduleTickFailure")("ScheduleTickFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The managed repo, in `owner/name` form. */
  repository: RepositoryName,
  /** The UTC cron boundary whose repository submission failed. */
  scheduledAt: Schema.DateTimeUtc,
  /** The failure tag for callers to classify the error. */
  errorTag: Schema.NonEmptyString,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A schedule whose cron boundaries couldn't be computed at this instant. `Cron.prev` and
 * `Cron.next` fail when the expression matches no date, such as February 30; the schedule
 * retries next cycle.
 */
export class ScheduleCronFailure extends Schema.TaggedClass<
  ScheduleCronFailure,
  Brand.Brand<"@usine/orchestrator/schedule-triggers/ScheduleCronFailure">
>("@usine/orchestrator/ScheduleCronFailure")("ScheduleCronFailure", {
  /** The project-qualified loop name. */
  loop: LoopName,
  /** The configured cron expression whose boundaries could not be computed. */
  cron: Schema.String,
  /** The configured schedule time zone. */
  tz: Schema.String,
  /** The diagnostic text to show to the operator. */
  message: Schema.String,
}) {}

/**
 * A schedule evaluation failure affecting one loop or one selected repository; sibling evaluations
 * continue.
 */
export const ScheduleFailure = Schema.Union([
  ScheduleAgentFailure,
  ScheduleCronFailure,
  ScheduleTickFailure,
]);
/**
 * A schedule evaluation failure affecting one loop or one selected repository; sibling evaluations
 * continue.
 */
export type ScheduleFailure = typeof ScheduleFailure.Type;

/** The result of evaluating every schedule loop at one instant. */
export class ScheduleCycle extends Schema.Class<
  ScheduleCycle,
  Brand.Brand<"@usine/orchestrator/schedule-triggers/ScheduleCycle">
>("@usine/orchestrator/ScheduleCycle")({
  /** The number of unpaused schedule loops evaluated. */
  loops: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The number of due loop and repository pairs evaluated. */
  fanout: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Run engine results for matching ticks, including deduplicated submissions. */
  submissions: Schema.Array(SubmissionResult),
  /** The due loop and repository pairs whose condition did not match. */
  skipped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The loops whose latest cron boundary was already submitted in this process. */
  alreadyFired: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Agent, cron, or per-repository failures; sibling evaluations continue. */
  failures: Schema.Array(ScheduleFailure),
  /** The earliest next cron boundary, or `None` without a computable schedule. */
  nextTickAt: Schema.Option(Schema.DateTimeUtc),
}) {}

const decodeSettings = Schema.decodeUnknownOption(ScheduleSettings);

/**
 * Returns the schedule loops of `instance` with their decoded triggers. Logs and leaves out a loop
 * whose trigger doesn't decode, which the parser's checks of the schedule stream prevent.
 */
const watchedSchedules = Effect.fn("ScheduleTriggers.watchedSchedules")(function* (
  instance: LoadedInstance,
) {
  const watched: Array<WatchedSchedule> = [];
  for (const loop of instance.loops) {
    if (loop.trigger.on !== scheduleStream.name) continue;
    const condition = loop.trigger.if;
    const settings = decodeSettings(loop.trigger.settings);
    if (condition === undefined || Option.isNone(settings)) {
      yield* Effect.logError("Schedule loop skipped: its trigger has no condition or no cron", {
        loop: loop.name,
      });
      continue;
    }
    watched.push({
      loop,
      repositories: instance.config.repos.filter((repository) =>
        matchesLoop(instance.config, loop, repository),
      ),
      trigger: { ...settings.value, if: condition },
    });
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

const itemKey = (repository: ManagedRepo): ItemKey =>
  ItemKey.make(jsonKey(["github", canonicalRepositoryName(repository.name)]));

const eventKey = (loop: LoopFile, repository: ManagedRepo, scheduledAt: DateTime.Utc): DedupKey =>
  DedupKey.make(
    jsonKey([loop.name, canonicalRepositoryName(repository.name), DateTime.formatIso(scheduledAt)]),
  );

const tickPayload = (due: DueTick): Schema.JsonObject => ({
  tick: {
    scheduledAt: DateTime.formatIso(due.scheduledAt),
    scheduledAtLocal: due.scheduledAtLocal,
    cron: due.trigger.cron,
    tz: due.trigger.tz,
  },
});

/** Turns due schedule ticks into one Event per selected repository. */
export class ScheduleTriggers extends Context.Service<
  ScheduleTriggers,
  {
    /**
     * Evaluates the latest due Tick of every schedule. Reports a repository or cron failure without
     * stopping the other schedules, and forgets fired Ticks when the instance differs from the
     * previous tick's.
     */
    readonly tick: (
      instance: LoadedInstance,
    ) => Effect.Effect<ScheduleCycle, EnginePersistenceError>;
    /**
     * Runs ticks until interrupted, sleeping until the earliest next Tick for at most a minute. An
     * accepted reload ends the sleep so the next tick evaluates the reloaded Loops.
     */
    readonly run: (instances: WatchedInstance) => Effect.Effect<never>;
    /** The most recent completed cycle, or `None` before the first evaluation. */
    readonly latest: Effect.Effect<Option.Option<ScheduleCycle>>;
  }
>()("@usine/orchestrator/schedule-triggers/ScheduleTriggers") {
  /**
   * Provides schedule evaluation and submission with in-memory fired-tick tracking and durable
   * event deduplication.
   */
  static readonly layer = Layer.effect(
    ScheduleTriggers,
    Effect.gen(function* () {
      const bus = yield* ChangeBus;
      const config = yield* ConfigParser;
      const expressions = yield* ExpressionEngine;
      const streams = yield* StreamCatalog;
      const identity = yield* GitHubIdentity;
      const runs = yield* RunEngine;
      const loops = yield* LoopControl;
      const latestCycle = yield* Ref.make(Option.none<ScheduleCycle>());
      // Remembers fired Ticks to skip repeat work. After a restart or reload, the empty map fires
      // the latest missed Tick; the dedup ledger guarantees correctness.
      const lastFired = yield* Ref.make({
        instance: Option.none<LoadedInstance>(),
        ticks: new Map<LoopName, number>(),
      });
      // Cron sources were validated at the config boundary, so `parseUnsafe` is safe; results are
      // cached per loop trigger. A repeated local time fires at both of its instants.
      const parsedCrons = new WeakMap<Trigger, Cron.Cron>();
      const cronFor = ({ loop, trigger }: WatchedSchedule): Cron.Cron => {
        const cached = parsedCrons.get(loop.trigger);
        if (cached !== undefined) return cached;
        const parsed = Cron.parseUnsafe(trigger.cron, trigger.tz, { onDstOverlap: "both" });
        parsedCrons.set(loop.trigger, parsed);
        return parsed;
      };

      const submitTick = Effect.fn("ScheduleTriggers.submitTick")(function* (
        due: DueTick,
        receivedAt: DateTime.Utc,
      ) {
        yield* Effect.annotateCurrentSpan({
          loop: due.loop.name,
          repository: due.repository.name,
          agent: due.agent.name,
          scheduledAt: DateTime.formatIso(due.scheduledAt),
        });
        const payload = tickPayload(due);
        const context = { repo: repositoryContext(due.repository), item: payload };
        const environment = yield* streamEnvironment(due.loop.trigger.on);
        const matches = yield* expressions.evaluateBoolean(due.trigger.if, environment, context);
        if (!matches) {
          yield* Effect.logDebug("Scheduled Tick did not match its expression", {
            loop: due.loop.name,
            repository: due.repository.name,
            agent: due.agent.name,
            scheduledAt: DateTime.formatIso(due.scheduledAt),
          });
          return Option.none<SubmissionResult>();
        }

        const dedupKey = eventKey(due.loop, due.repository, due.scheduledAt);
        const task = yield* config.renderPrompt(due.loop, context);
        const submission = yield* triggerSubmission(expressions, identity.kind, {
          cycleGeneration: CycleGeneration.make(0),
          agent: due.agent,
          dedupKey,
          itemKey: itemKey(due.repository),
          lanes: Option.none(),
          loop: due.loop,
          payload,
          receivedAt,
          repository: due.repository,
          revision: DEFAULT_BRANCH_REVISION,
          task: AttemptTask.make(task),
        });
        const submitted = yield* runs.submit(submission);
        yield* Effect.logInfo("Submitted scheduled Tick", {
          loop: due.loop.name,
          repository: due.repository.name,
          agent: due.agent.name,
          scheduledAt: DateTime.formatIso(due.scheduledAt),
          scheduledAtLocal: due.scheduledAtLocal,
          result: submitted._tag,
          ...submissionLogFields(submitted),
        });
        return Option.some(submitted);
      });

      const tick = Effect.fn("ScheduleTriggers.tick")(
        function* (instance: LoadedInstance) {
          const now = yield* DateTime.now;

          const paused = new Set(
            (yield* loops.states).filter((state) => state.paused).map((state) => state.loop),
          );
          for (const loop of instance.loops) {
            if (loop.trigger.on === scheduleStream.name && paused.has(loop.name)) {
              yield* Effect.logDebug("Paused Loop skipped during schedule evaluation", {
                loop: loop.name,
              });
            }
          }
          const schedules = (yield* watchedSchedules(instance)).filter(
            ({ loop }) => !paused.has(loop.name),
          );
          const fired = yield* Ref.modify(lastFired, (memory) => {
            const current = Option.contains(memory.instance, instance)
              ? memory
              : { instance: Option.some(instance), ticks: new Map<LoopName, number>() };
            return [current.ticks, current] as const;
          });

          const due: Array<DueTick> = [];
          const agentFailures: Array<ScheduleAgentFailure> = [];
          const cronFailures: Array<ScheduleCronFailure> = [];
          const boundariesByLoop = new Map<LoopName, number>();
          const nexts: Array<DateTime.Utc> = [];
          let alreadyFired = 0;
          for (const schedule of schedules) {
            if (schedule.repositories.length === 0) {
              yield* Effect.logWarning("Schedule loop selected no repositories", {
                loop: schedule.loop.name,
              });
            }
            // Cron evaluation throws for a valid expression that matches no date, and one
            // schedule's failure must not stop the others.
            const computed = yield* Effect.try({
              try: (): ScheduleBoundaries => {
                const cron = cronFor(schedule);
                const latest = latestScheduledAt(cron, now);
                return {
                  latest,
                  latestLocal: localTime(latest, schedule.trigger.tz),
                  next: nextScheduledAt(cron, now),
                };
              },
              catch: (cause) => CronBoundaryError.make({ cause }),
            }).pipe(Effect.result);
            if (Result.isFailure(computed)) {
              yield* Effect.logError("Schedule cron boundaries could not be computed", {
                loop: schedule.loop.name,
                cron: schedule.trigger.cron,
                tz: schedule.trigger.tz,
                message: String(computed.failure.cause),
              });
              cronFailures.push(
                ScheduleCronFailure.make({
                  loop: schedule.loop.name,
                  cron: schedule.trigger.cron,
                  tz: schedule.trigger.tz,
                  message: String(computed.failure.cause),
                }),
              );
              continue;
            }
            const boundaries = computed.success;
            nexts.push(boundaries.next);
            const latestEpoch = DateTime.toEpochMillis(boundaries.latest);
            const last = fired.get(schedule.loop.name);
            if (last !== undefined && last >= latestEpoch) {
              alreadyFired += 1;
              yield* Effect.logDebug("Tick already fired", {
                loop: schedule.loop.name,
                scheduledAt: DateTime.formatIso(boundaries.latest),
              });
              continue;
            }
            const resolved = yield* Effect.result(resolveTriggerLoop(instance, schedule.loop));
            if (Result.isFailure(resolved)) {
              const error: LoopAgentResolutionError = resolved.failure;
              yield* Effect.logError("Schedule loop could not resolve its Agent", {
                loop: error.loop,
                agent: error.agent,
                errorTag: error._tag,
                message: error.message,
              });
              agentFailures.push(
                ScheduleAgentFailure.make({
                  loop: error.loop,
                  agent: error.agent,
                  message: error.message,
                }),
              );
              continue;
            }
            if (schedule.repositories.length === 0) continue;
            boundariesByLoop.set(schedule.loop.name, latestEpoch);
            yield* Effect.logInfo("Schedule tick due", {
              loop: schedule.loop.name,
              agent: resolved.success.agent.name,
              cron: schedule.trigger.cron,
              tz: schedule.trigger.tz,
              scheduledAt: DateTime.formatIso(boundaries.latest),
              scheduledAtLocal: boundaries.latestLocal,
              repositories: schedule.repositories.length,
              nextTickAt: DateTime.formatIso(boundaries.next),
            });
            for (const repository of schedule.repositories) {
              due.push({
                agent: resolved.success.agent,
                loop: schedule.loop,
                repository,
                scheduledAt: boundaries.latest,
                scheduledAtLocal: boundaries.latestLocal,
                trigger: schedule.trigger,
              });
            }
          }
          yield* Effect.annotateCurrentSpan({ schedules: schedules.length, fanout: due.length });

          const settled = yield* Effect.forEach(
            due,
            (candidate) =>
              Effect.result(submitTick(candidate, now)).pipe(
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
              if (Option.isSome(result.success)) {
                submissions.push(result.success.value);
                submittedLoops.add(candidate.loop.name);
              } else skipped += 1;
              continue;
            }
            const error: ScheduleTriggerError = result.failure;
            failedLoops.add(candidate.loop.name);
            yield* Effect.logError("Scheduled Tick failed; sibling fanout was unaffected", {
              loop: candidate.loop.name,
              repository: candidate.repository.name,
              agent: candidate.agent.name,
              scheduledAt: DateTime.formatIso(candidate.scheduledAt),
              ...scheduleFailureLogFields(error),
            });
            tickFailures.push(
              ScheduleTickFailure.make({
                loop: candidate.loop.name,
                repository: candidate.repository.name,
                scheduledAt: candidate.scheduledAt,
                errorTag: error._tag,
                message: error.message,
              }),
            );
          }

          // Only Loops that submitted without a failure advance the fired-Tick memory, so unmatched
          // Ticks and failed Loops are retried next cycle. The dedup ledger absorbs duplicate
          // submissions.
          yield* Ref.update(lastFired, (memory) => {
            const next = new Map(memory.ticks);
            for (const [loop, latestEpoch] of boundariesByLoop) {
              if (submittedLoops.has(loop) && !failedLoops.has(loop)) {
                next.set(loop, latestEpoch);
              }
            }
            return { ...memory, ticks: next };
          });

          const cycle = ScheduleCycle.make({
            loops: schedules.length,
            fanout: due.length,
            submissions,
            skipped,
            alreadyFired,
            failures: [...agentFailures, ...cronFailures, ...tickFailures],
            nextTickAt: earliest(nexts),
          });
          const previous = yield* Ref.getAndSet(latestCycle, Option.some(cycle));
          const failuresChanged =
            Option.isNone(previous) || jsonKey(previous.value.failures) !== jsonKey(cycle.failures);
          if (failuresChanged) {
            const affected = [
              ...new Set(
                [
                  ...cycle.failures,
                  ...Option.toArray(previous).flatMap(({ failures }) => failures),
                ].map(({ loop }) => loop),
              ),
            ];
            yield* bus.publish(
              affected.map((loop) => ({
                audience: { _tag: "Loop", loop },
                target: { kind: "attention", id: "instance" },
              })),
            );
          }
          return cycle;
        },
        Effect.provideService(StreamCatalog, streams),
      );

      const waitForNextTick = (
        instances: WatchedInstance,
        evaluated: LoadedInstance,
        sleepMs: number,
      ): Effect.Effect<void> =>
        Effect.raceFirst(
          Effect.sleep(Duration.millis(sleepMs)),
          reloadedFrom(instances, evaluated).pipe(
            Effect.andThen(
              Effect.logInfo(
                "Instance reloaded; evaluating schedules now instead of after the sleep",
              ),
            ),
          ),
        );

      // `run` never returns, so wrapping it in Effect.fn would open a span that
      // never closes; `tick` opens the span for each cycle.
      const run = (instances: WatchedInstance): Effect.Effect<never> =>
        Effect.gen(function* () {
          const instance = yield* instances.get;
          const result = yield* Effect.result(tick(instance));
          if (Result.isFailure(result)) {
            yield* Effect.logError("Schedule cycle could not read Loop runtime state; retrying", {
              errorTag: result.failure._tag,
              message: result.failure.message,
              operation: result.failure.operation,
              sleepMs: IDLE_WAKE_MILLIS,
            });
            yield* waitForNextTick(instances, instance, IDLE_WAKE_MILLIS);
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
          yield* waitForNextTick(instances, instance, sleepMs);
        }).pipe(Effect.forever);

      return { latest: Ref.get(latestCycle), run, tick };
    }),
  );
}

class CronBoundaryError extends Schema.TaggedError<
  CronBoundaryError,
  { readonly Brand: unique symbol }
>()("CronBoundaryError", {
  cause: Schema.Defect(),
}) {}
