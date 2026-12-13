import {
  NeedsAttentionView,
  OutcomeCountsView,
  RunStatisticsView,
  StatisticsView,
  type StatisticsWindow,
} from "@usine/api/statistics";

export const statisticsOf = (window: StatisticsWindow) =>
  StatisticsView.make({
    window,
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-01T12:00:00.000Z",
    bucket: "day",
    loops: [],
    tasks: [],
    medianMillis: null,
    periods: [],
    firstTimeRight: 0,
    operatorActions: 0,
    time: null,
    tokens: null,
    untimed: null,
    unmetered: 0,
  });
export const runStatisticsOf = (window: StatisticsWindow) =>
  RunStatisticsView.make({
    window,
    from: "2026-09-01T00:00:00.000Z",
    to: "2026-09-01T12:00:00.000Z",
    bucket: "day",
    runs: OutcomeCountsView.make({ succeeded: 0, failed: 0, canceled: 0 }),
    runTime: null,
    attemptTime: null,
    unmeasuredAttempts: 0,
    throughput: [],
    loops: [],
    agents: [],
    brains: [],
    queueWait: [],
    attemptsPerRun: [],
    utilization: [],
    needsAttention: NeedsAttentionView.make({
      approvals: 0,
      failures: 0,
      periods: [],
      approvalWait: null,
      retryWait: null,
      resolutionWait: null,
      failureWait: null,
    }),
  });
