import { jsonKey } from "@usine/core/json-key";
import type { PoolDescriptor } from "@usine/core/agent/pool";
import { TokenCount, UsdAmount } from "@usine/core/agent/session";
import type { AttemptSummary } from "@usine/engine/run-reader";
import type { RunId } from "@usine/core/run";
import * as RunState from "@usine/core/run/state";
import type { WorkerName } from "@usine/core/worker";
import type { RunSummary } from "@usine/engine/run-reader";
import { Array as EffectArray, DateTime, Option } from "effect";
import { type WorkerCapacity, workerSlotMillis } from "./workers.ts";
import type { RunUsageView, SessionUsageView } from "@usine/api/run";
import { poolGroups } from "../usage/projection.ts";
import {
  AgentStatisticsView,
  AttemptCountView,
  BrainStatisticsView,
  CostSummaryView,
  DurationSummaryView,
  LoopStatisticsView,
  NeedsAttentionPeriodView,
  NeedsAttentionView,
  OutcomeCountsView,
  PoolTokensView,
  type StatisticsBucket,
  RunStatisticsView,
  type StatisticsWindow,
  ThroughputPeriodView,
  UsageSummaryView,
  WorkerQueueWaitView,
  WorkerUtilizationView,
} from "@usine/api/statistics";
import {
  epoch,
  median,
  periodStart,
  periodStarts,
  replacedBeforeStart,
  spanBucket,
  startOfUtcDay,
  sum,
  utcDay,
  windowStart,
} from "./window.ts";

/** The stored facts that `runStatisticsView` reduces. */
export interface RunStatisticsFacts {
  readonly window: StatisticsWindow;
  readonly now: DateTime.Utc;
  /** The Runs that closed in the window and the open Runs. */
  readonly runs: ReadonlyArray<RunSummary>;
  /** The usage of each closed Run in `runs`. */
  readonly usage: ReadonlyMap<RunId, RunUsageView>;
  readonly workers: ReadonlyArray<WorkerCapacity>;
  /** The pools that the harness catalog declares, in catalog order. */
  readonly pools: ReadonlyArray<PoolDescriptor>;
}

/** Returns when a closed Run closed; the fallback only covers the nullable stored field. */
const closedAt = (summary: RunSummary): number =>
  Option.match(summary.closedAt, {
    onSome: epoch,
    onNone: () => {
      const last = summary.attempts.at(-1);
      return last === undefined
        ? epoch(summary.run.openedAt)
        : Option.match(last.endedAt, {
            onSome: epoch,
            onNone: () => epoch(last.startedAt),
          });
    },
  });

/** Returns the median of `durations`, or null if there are none. */
export const durationSummary = (durations: ReadonlyArray<number>): DurationSummaryView | null =>
  Option.match(median(durations), {
    onNone: () => null,
    onSome: (middle) =>
      DurationSummaryView.make({ count: durations.length, medianMillis: Math.round(middle) }),
  });

type Outcome = "succeeded" | "failed" | "canceled";

/**
 * Returns whether `attempt` failed only because its CI wait lacked a Loop's labels, which the
 * operator caused by changing the Loop or upgrading usine. CI passed, so it isn't the Agent's
 * failure.
 */
const missingLabels = (attempt: AttemptSummary | undefined): boolean =>
  attempt !== undefined &&
  Option.exists(
    attempt.outcome,
    (outcome) => outcome._tag === "Failed" && outcome.failure._tag === "MissingLabelsFailure",
  );

const runOutcome = (summary: RunSummary): Outcome | null => {
  switch (summary.run.state._tag) {
    case "Succeeded":
      return "succeeded";
    case "Failed":
      return missingLabels(summary.attempts.at(-1)) ? null : "failed";
    case "Canceled":
      return "canceled";
    default:
      return null;
  }
};

const attemptOutcome = (attempt: AttemptSummary): Outcome | null =>
  Option.match(attempt.outcome, {
    onNone: () => null,
    onSome: ({ _tag }) =>
      _tag === "AwaitingCi" || _tag === "HandedOff" || missingLabels(attempt)
        ? null
        : _tag === "Succeeded"
          ? "succeeded"
          : _tag === "Failed"
            ? "failed"
            : "canceled",
  });

const outcomeCounts = (outcomes: ReadonlyArray<Outcome | null>): OutcomeCountsView =>
  OutcomeCountsView.make({
    succeeded: outcomes.filter((outcome) => outcome === "succeeded").length,
    failed: outcomes.filter((outcome) => outcome === "failed").length,
    canceled: outcomes.filter((outcome) => outcome === "canceled").length,
  });

/** Returns the Attempt's wall time, or `None` while it runs or if its end wasn't recorded. */
export const attemptMillis = (attempt: AttemptSummary): Option.Option<number> =>
  Option.isNone(attempt.outcome)
    ? Option.none()
    : Option.map(attempt.endedAt, (endedAt) =>
        Math.max(0, epoch(endedAt) - epoch(attempt.startedAt)),
      );

const runMillis = (summary: RunSummary): number =>
  Math.max(0, closedAt(summary) - epoch(summary.run.openedAt));

/**
 * Sums the tokens and prices of `units`, each the sessions of one Run or Attempt, and the tokens
 * per pool of `pools`. A unit is priced if it has a session and each of its sessions has a price.
 */
const usageSummary = (
  pools: ReadonlyArray<PoolDescriptor>,
  units: ReadonlyArray<ReadonlyArray<SessionUsageView>>,
): UsageSummaryView => {
  const sessions = units.flat();
  const tokens = sum(sessions.map((session) => session.tokens));
  const priced = units.filter((unit) => unit.length > 0 && unit.every(({ cost }) => cost !== null));
  const usd = sum(
    priced.flatMap((unit) => unit.flatMap(({ cost }) => (cost === null ? [] : [cost.usd]))),
  );
  return UsageSummaryView.make({
    measured: units.length,
    tokens: TokenCount.make(tokens),
    meanTokens: units.length === 0 ? null : TokenCount.make(Math.round(tokens / units.length)),
    pools: poolGroups(pools, sessions).map(({ pool, members }) =>
      PoolTokensView.make({
        pool: pool.id,
        label: pool.label,
        tokens: TokenCount.make(sum(members.map((session) => session.tokens))),
      }),
    ),
    cost:
      priced.length === 0
        ? null
        : CostSummaryView.make({
            usd: UsdAmount.make(usd),
            meanUsd: UsdAmount.make(usd / priced.length),
            estimate: priced.some((unit) => unit.some(({ cost }) => cost?.estimate === true)),
            priced: priced.length,
          }),
  });
};

const runSessions = (
  summary: RunSummary,
  usage: ReadonlyMap<RunId, RunUsageView>,
): ReadonlyArray<SessionUsageView> => usage.get(summary.run.id)?.sessions ?? [];

/** Returns the closed Runs grouped by `key`, the largest group first, then by key. */
const groupRuns = <K extends string>(
  runs: ReadonlyArray<RunSummary>,
  key: (summary: RunSummary) => K,
): ReadonlyArray<readonly [K, EffectArray.NonEmptyReadonlyArray<RunSummary>]> =>
  Object.values(EffectArray.groupBy(runs, (summary): string => key(summary)))
    .map((members) => [key(members[0]), members] as const)
    .sort(
      ([leftName, left], [rightName, right]) =>
        right.length - left.length || leftName.localeCompare(rightName),
    );

const runGroup = (
  pools: ReadonlyArray<PoolDescriptor>,
  runs: ReadonlyArray<RunSummary>,
  usage: ReadonlyMap<RunId, RunUsageView>,
) => ({
  outcomes: outcomeCounts(runs.map(runOutcome)),
  time: durationSummary(runs.map(runMillis)),
  usage: usageSummary(
    pools,
    runs
      .filter(({ attempts }) => attempts.length > 0)
      .map((summary) => runSessions(summary, usage)),
  ),
});

const brainGroups = (
  pools: ReadonlyArray<PoolDescriptor>,
  runs: ReadonlyArray<RunSummary>,
  usage: ReadonlyMap<RunId, RunUsageView>,
): ReadonlyArray<BrainStatisticsView> => {
  const ended = runs.flatMap((summary) =>
    summary.attempts
      .filter((attempt) => Option.isSome(attempt.outcome))
      .map((attempt) => ({
        attempt,
        sessions: runSessions(summary, usage).filter(({ attemptId }) => attemptId === attempt.id),
      })),
  );
  const groups = EffectArray.groupBy(ended, ({ attempt: { brain } }) =>
    jsonKey([brain.harness, brain.model, brain.effort]),
  );
  return Object.values(groups)
    .map((members) =>
      BrainStatisticsView.make({
        brain: members[0].attempt.brain,
        outcomes: outcomeCounts(members.map(({ attempt }) => attemptOutcome(attempt))),
        time: durationSummary(
          members.flatMap(({ attempt }) => Option.toArray(attemptMillis(attempt))),
        ),
        usage: usageSummary(
          pools,
          members.map(({ sessions }) => sessions),
        ),
      }),
    )
    .sort(
      (left, right) =>
        right.outcomes.succeeded +
          right.outcomes.failed +
          right.outcomes.canceled -
          (left.outcomes.succeeded + left.outcomes.failed + left.outcomes.canceled) ||
        left.brain.harness.localeCompare(right.brain.harness) ||
        left.brain.model.localeCompare(right.brain.model) ||
        left.brain.effort.localeCompare(right.brain.effort),
    );
};

/** Counts `instants` per period of `starts`; instants outside every period are left out. */
const perPeriod = (
  bucket: StatisticsBucket,
  starts: ReadonlyArray<number>,
  instants: ReadonlyArray<number>,
): ReadonlyMap<number, number> => {
  const counts = new Map(starts.map((start) => [start, 0]));
  for (const instant of instants) {
    const start = periodStart(bucket, instant);
    const count = counts.get(start);
    if (count !== undefined) counts.set(start, count + 1);
  }
  return counts;
};

const firstAttempt = (summary: RunSummary): AttemptSummary | undefined =>
  summary.attempts.reduce<AttemptSummary | undefined>(
    (first, attempt) => (first === undefined || attempt.number < first.number ? attempt : first),
    undefined,
  );

const automaticRestart = (attempt: AttemptSummary | undefined): boolean =>
  attempt !== undefined &&
  Option.exists(
    attempt.start,
    ({ _tag }) => _tag === "InfraRetry" || _tag === "ProviderRetry" || _tag === "AfterRestart",
  );

/** Whether the operator started the Attempt by retrying the failed Run, with or without an edit. */
export const operatorRetry = (attempt: AttemptSummary | undefined): attempt is AttemptSummary =>
  attempt !== undefined &&
  Option.exists(attempt.start, ({ _tag }) => _tag === "OperatorRetry" || _tag === "EditAndRetry");

/**
 * Returns the approvals asked for and the failures raised in the window, from the Runs' openings,
 * approvals, and Attempts.
 */
const needsAttention = (
  runs: ReadonlyArray<RunSummary>,
  from: number,
  bucket: StatisticsBucket,
  starts: ReadonlyArray<number>,
): NeedsAttentionView => {
  const approvals: Array<number> = [];
  const approvalWaits: Array<number> = [];
  const failures: Array<number> = [];
  const retryWaits: Array<number> = [];
  const resolutionWaits: Array<number> = [];
  for (const summary of runs) {
    const opened = epoch(summary.run.openedAt);
    if (opened >= from) {
      Option.match(summary.approval, {
        onNone: () => {
          if (summary.run.state._tag === "Waiting") approvals.push(opened);
        },
        onSome: ({ approvedAt }) => {
          approvals.push(opened);
          approvalWaits.push(Math.max(0, epoch(approvedAt) - opened));
        },
      });
    }
    const ordered = [...summary.attempts].sort((left, right) => left.number - right.number);
    ordered.forEach((attempt, index) => {
      const failed = Option.exists(attempt.outcome, ({ _tag }) => _tag === "Failed");
      if (!failed || Option.isNone(attempt.endedAt)) return;
      const ended = epoch(attempt.endedAt.value);
      const next = ordered[index + 1];
      if (ended < from || automaticRestart(next)) return;
      failures.push(ended);
      if (Option.isSome(attempt.failureResolution)) {
        resolutionWaits.push(
          Math.max(0, epoch(attempt.failureResolution.value.resolvedAt) - ended),
        );
      } else if (operatorRetry(next)) {
        retryWaits.push(Math.max(0, epoch(next.startedAt) - ended));
      }
    });
  }
  const approvalCounts = perPeriod(bucket, starts, approvals);
  const failureCounts = perPeriod(bucket, starts, failures);
  return NeedsAttentionView.make({
    approvals: approvals.length,
    failures: failures.length,
    periods: starts.map((start) =>
      NeedsAttentionPeriodView.make({
        start: utcDay(start),
        approvals: approvalCounts.get(start) ?? 0,
        failures: failureCounts.get(start) ?? 0,
      }),
    ),
    approvalWait: durationSummary(approvalWaits),
    retryWait: durationSummary(retryWaits),
    resolutionWait: durationSummary(resolutionWaits),
    failureWait: durationSummary([...retryWaits, ...resolutionWaits]),
  });
};

/**
 * Reduces the stored facts to the Run statistics of `window`. Run measures cover the Runs that
 * closed in the window; queue wait, Worker utilization, and Needs attention also cover the open
 * Runs.
 */
export const runStatisticsView = ({
  window,
  now,
  runs: stored,
  usage,
  workers,
  pools,
}: RunStatisticsFacts): RunStatisticsView => {
  const to = epoch(now);
  const runs = stored.filter((summary) => !replacedBeforeStart(summary));
  const from = Option.match(windowStart(window, now), {
    onSome: epoch,
    onNone: () =>
      startOfUtcDay(
        runs.reduce(
          (earliest, { run, attempts }) =>
            attempts.reduce(
              (first, { startedAt }) => Math.min(first, epoch(startedAt)),
              Math.min(earliest, epoch(run.openedAt)),
            ),
          to,
        ),
      ),
  });
  const closed = runs.filter(({ run }) => !RunState.isOpen(run.state));
  const bucket = spanBucket(from, to);
  const starts = periodStarts(bucket, from, to);

  const throughputCounts = new Map(
    starts.map((start) => [start, { succeeded: 0, failed: 0, canceled: 0 }]),
  );
  for (const summary of closed) {
    const outcome = runOutcome(summary);
    const period = throughputCounts.get(periodStart(bucket, closedAt(summary)));
    if (outcome !== null && period !== undefined) period[outcome] += 1;
  }

  const ended = closed.flatMap(({ attempts }) =>
    attempts.filter(({ outcome }) => Option.isSome(outcome)),
  );

  const waits = new Map<WorkerName, Array<number>>();
  for (const summary of runs) {
    const first = firstAttempt(summary);
    if (first === undefined || epoch(first.startedAt) < from) continue;
    const ready = Math.max(
      epoch(summary.run.openedAt),
      Option.match(summary.approval, {
        onNone: () => 0,
        onSome: ({ approvedAt }) => epoch(approvedAt),
      }),
    );
    const worker = waits.get(first.worker) ?? [];
    worker.push(Math.max(0, epoch(first.startedAt) - ready));
    waits.set(first.worker, worker);
  }

  const attemptCounts = closed.flatMap(({ attempts }) =>
    attempts.length === 0 ? [] : [attempts.length],
  );
  const mostAttempts = attemptCounts.reduce((most, count) => Math.max(most, count), 0);

  const occupied = (worker: WorkerName): number =>
    sum(
      runs.flatMap(({ attempts }) =>
        attempts
          .filter((attempt) => attempt.worker === worker)
          .flatMap((attempt) => {
            const end = Option.isNone(attempt.outcome)
              ? Option.some(to)
              : Option.map(attempt.endedAt, epoch);
            return Option.toArray(
              Option.map(end, (until) =>
                Math.max(0, Math.min(until, to) - Math.max(epoch(attempt.startedAt), from)),
              ),
            );
          }),
      ),
    );

  return RunStatisticsView.make({
    window,
    from: DateTime.formatIso(DateTime.makeUnsafe(from)),
    to: DateTime.formatIso(now),
    bucket,
    runs: outcomeCounts(closed.map(runOutcome)),
    runTime: durationSummary(closed.map(runMillis)),
    attemptTime: durationSummary(
      ended.flatMap((attempt) => Option.toArray(attemptMillis(attempt))),
    ),
    unmeasuredAttempts: ended.filter(({ endedAt }) => Option.isNone(endedAt)).length,
    throughput: starts.map((start) =>
      ThroughputPeriodView.make({
        start: utcDay(start),
        ...(throughputCounts.get(start) ?? { succeeded: 0, failed: 0, canceled: 0 }),
      }),
    ),
    loops: groupRuns(closed, ({ run }) => run.loop).map(([loop, members]) =>
      LoopStatisticsView.make({ loop, ...runGroup(pools, members, usage) }),
    ),
    agents: groupRuns(closed, ({ agent }) => agent.name).map(([agent, members]) =>
      AgentStatisticsView.make({ agent, ...runGroup(pools, members, usage) }),
    ),
    brains: brainGroups(pools, closed, usage),
    queueWait: [...waits.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([worker, durations]) => {
        const wait = durationSummary(durations);
        return wait === null ? [] : [WorkerQueueWaitView.make({ worker, wait })];
      }),
    attemptsPerRun: Array.from({ length: mostAttempts }, (_, index) =>
      AttemptCountView.make({
        attempts: index + 1,
        runs: attemptCounts.filter((count) => count === index + 1).length,
      }),
    ),
    utilization: workers.flatMap((worker) => {
      const { name, slots } = worker;
      const capacity = workerSlotMillis(worker, from, to);
      if (slots < 1) return [];
      const held = occupied(name);
      return [
        WorkerUtilizationView.make({
          worker: name,
          slots,
          occupiedMillis: Math.round(held),
          share: capacity === 0 ? 0 : Math.min(1, held / capacity),
        }),
      ];
    }),
    needsAttention: needsAttention(runs, from, bucket, starts),
  });
};
