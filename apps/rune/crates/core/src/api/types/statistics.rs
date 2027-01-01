//! Task and run statistics wire DTOs matching `packages/orchestrator/src/operator/statistics/view.ts`.

use serde::{Deserialize, Serialize};

use super::AgentBrain;

/// The UTC window covered by statistics queries (`7d`, `30d`, or `all`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub enum StatisticsWindow {
    #[serde(rename = "7d")]
    Days7,
    #[default]
    #[serde(rename = "30d")]
    Days30,
    #[serde(rename = "all")]
    All,
}

impl StatisticsWindow {
    /// Returns the exact query string value expected by `GET /api/statistics` and
    /// `GET /api/statistics/runs`.
    pub fn as_query_str(self) -> &'static str {
        match self {
            Self::Days7 => "7d",
            Self::Days30 => "30d",
            Self::All => "all",
        }
    }
}

/// A task whose pull request merged in the statistics window.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskDoneView {
    pub repository: String,
    pub number: u64,
    pub merged_at: String,
    pub duration_millis: u64,
}

/// Tasks completed in one day or week bucket.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TaskPeriodView {
    pub start: String,
    #[serde(default)]
    pub tasks: u64,
    #[serde(default)]
    pub median_millis: Option<u64>,
    #[serde(default)]
    pub first_time_right: u64,
    #[serde(default)]
    pub operator_actions: u64,
}

/// One loop's average share (`0..=1`) of measured task time or tokens.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopShareView {
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub share: f64,
}

/// Median summed attempt wall time of a loop's closed runs on measured tasks.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopRunTimeView {
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub runs: u64,
    pub median_millis: u64,
}

/// Time breakdown for completed tasks whose attempts all recorded end times.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskTimeView {
    pub tasks: u64,
    #[serde(default)]
    pub loops: Vec<LoopShareView>,
    pub waiting: f64,
    #[serde(default)]
    pub runs: Vec<LoopRunTimeView>,
}

/// Median cost of completed tasks whose sessions all have a price.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskCostView {
    pub tasks: u64,
    pub median_usd: f64,
    #[serde(default)]
    pub estimate: bool,
}

/// Token and optional cost breakdown for fully metered completed tasks.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskTokensView {
    pub tasks: u64,
    pub median_tokens: u64,
    #[serde(default)]
    pub loops: Vec<LoopShareView>,
    #[serde(default)]
    pub cost: Option<TaskCostView>,
}

/// Completed tasks excluded from duration statistics due to missing attempt end timestamps.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UntimedTasksView {
    pub tasks: u64,
    pub before: String,
}

/// Merged task outcomes grouped by an agent's first-attempt harness and model.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelOutcomeView {
    pub harness: String,
    pub model: String,
    pub tasks: u64,
    #[serde(default)]
    pub mixed: u64,
    #[serde(default)]
    pub first_time_right: u64,
    #[serde(default)]
    pub median_rounds: f64,
    #[serde(default)]
    pub median_millis: u64,
    #[serde(default)]
    pub metered: u64,
    #[serde(default)]
    pub median_tokens: Option<u64>,
    #[serde(default)]
    pub cost: Option<TaskCostView>,
}

/// Models an agent used across completed tasks in the window.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelsView {
    pub agent: String,
    pub tasks: u64,
    #[serde(default)]
    pub opened: u64,
    #[serde(default)]
    pub models: Vec<ModelOutcomeView>,
}

/// Task statistics returned by `GET /api/statistics`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatisticsView {
    #[serde(default)]
    pub window: StatisticsWindow,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub loops: Vec<String>,
    #[serde(default)]
    pub tasks: Vec<TaskDoneView>,
    #[serde(default)]
    pub median_millis: Option<u64>,
    #[serde(default)]
    pub periods: Vec<TaskPeriodView>,
    #[serde(default)]
    pub first_time_right: u64,
    #[serde(default)]
    pub memory_kills: u64,
    #[serde(default)]
    pub memory_kill_attempts: u64,
    #[serde(default)]
    pub repeated_memory_kill_attempts: u64,
    #[serde(default)]
    pub operator_actions: u64,
    #[serde(default)]
    pub time: Option<TaskTimeView>,
    #[serde(default)]
    pub tokens: Option<TaskTokensView>,
    #[serde(default)]
    pub untimed: Option<UntimedTasksView>,
    #[serde(default)]
    pub unmetered: u64,
    #[serde(default)]
    pub agents: Vec<AgentModelsView>,
}

// ---------------------------------------------------------------------------
// Run statistics (`GET /api/statistics/runs`)
// ---------------------------------------------------------------------------

/// Median of at least one measured duration in milliseconds.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DurationSummaryView {
    pub count: u64,
    pub median_millis: u64,
}

/// Terminal outcome counts for closed runs or ended attempts.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OutcomeCountsView {
    #[serde(default)]
    pub succeeded: u64,
    #[serde(default)]
    pub failed: u64,
    #[serde(default)]
    pub canceled: u64,
}

/// Total reported tokens in one billing pool.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoolTokensView {
    pub pool: String,
    pub label: String,
    pub tokens: u64,
}

/// Total and mean USD cost for fully priced runs or attempts.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CostSummaryView {
    pub usd: f64,
    pub mean_usd: f64,
    #[serde(default)]
    pub estimate: bool,
    pub priced: u64,
}

/// Token and cost totals for runs or attempts with at least one attempt.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummaryView {
    #[serde(default)]
    pub measured: u64,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub mean_tokens: Option<u64>,
    #[serde(default)]
    pub pools: Vec<PoolTokensView>,
    #[serde(default)]
    pub cost: Option<CostSummaryView>,
}

/// Closed run statistics grouped by loop.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopStatisticsView {
    #[serde(rename = "loop")]
    pub loop_name: String,
    #[serde(default)]
    pub outcomes: OutcomeCountsView,
    #[serde(default)]
    pub time: Option<DurationSummaryView>,
    #[serde(default)]
    pub usage: UsageSummaryView,
}

/// Closed run statistics grouped by effective agent.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatisticsView {
    pub agent: String,
    #[serde(default)]
    pub outcomes: OutcomeCountsView,
    #[serde(default)]
    pub time: Option<DurationSummaryView>,
    #[serde(default)]
    pub usage: UsageSummaryView,
}

/// Ended attempt statistics grouped by harness, model, and options.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BrainStatisticsView {
    pub brain: AgentBrain,
    #[serde(default)]
    pub outcomes: OutcomeCountsView,
    #[serde(default)]
    pub time: Option<DurationSummaryView>,
    #[serde(default)]
    pub usage: UsageSummaryView,
}

/// Closed runs in one day or week bucket, by outcome.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThroughputPeriodView {
    pub start: String,
    #[serde(default)]
    pub succeeded: u64,
    #[serde(default)]
    pub failed: u64,
    #[serde(default)]
    pub canceled: u64,
}

/// Queue wait time from run opening or approval to first attempt start on a worker.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerQueueWaitView {
    pub worker: String,
    pub wait: DurationSummaryView,
}

/// Histogram bucket of closed runs by attempt count.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AttemptCountView {
    pub attempts: u64,
    pub runs: u64,
}

/// Slot-time utilization for one configured worker over the window.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerUtilizationView {
    pub worker: String,
    pub slots: u64,
    pub occupied_millis: u64,
    pub share: f64,
}

/// Needs-attention approvals and failures raised in one period.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NeedsAttentionPeriodView {
    pub start: String,
    #[serde(default)]
    pub approvals: u64,
    #[serde(default)]
    pub failures: u64,
}

/// Needs-attention counts and operator wait durations across the window.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NeedsAttentionView {
    #[serde(default)]
    pub approvals: u64,
    #[serde(default)]
    pub failures: u64,
    #[serde(default)]
    pub periods: Vec<NeedsAttentionPeriodView>,
    #[serde(default)]
    pub approval_wait: Option<DurationSummaryView>,
    #[serde(default)]
    pub retry_wait: Option<DurationSummaryView>,
    #[serde(default)]
    pub resolution_wait: Option<DurationSummaryView>,
    #[serde(default)]
    pub failure_wait: Option<DurationSummaryView>,
}

/// Accepted provider machine creations by worker and UTC day.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MachineStartsView {
    pub worker: String,
    pub provider: String,
    pub day: String,
    pub count: u64,
}

/// Run statistics returned by `GET /api/statistics/runs`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunStatisticsView {
    #[serde(default)]
    pub window: StatisticsWindow,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub to: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub runs: OutcomeCountsView,
    #[serde(default)]
    pub run_time: Option<DurationSummaryView>,
    #[serde(default)]
    pub attempt_time: Option<DurationSummaryView>,
    #[serde(default)]
    pub unmeasured_attempts: u64,
    #[serde(default)]
    pub throughput: Vec<ThroughputPeriodView>,
    #[serde(default)]
    pub loops: Vec<LoopStatisticsView>,
    #[serde(default)]
    pub agents: Vec<AgentStatisticsView>,
    #[serde(default)]
    pub brains: Vec<BrainStatisticsView>,
    #[serde(default)]
    pub queue_wait: Vec<WorkerQueueWaitView>,
    #[serde(default)]
    pub attempts_per_run: Vec<AttemptCountView>,
    #[serde(default)]
    pub utilization: Vec<WorkerUtilizationView>,
    #[serde(default)]
    pub needs_attention: NeedsAttentionView,
    #[serde(default)]
    pub machine_starts: Vec<MachineStartsView>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn statistics_and_run_statistics_deserialize_full_wire_payloads() {
        assert_eq!(StatisticsWindow::Days7.as_query_str(), "7d");
        assert_eq!(StatisticsWindow::Days30.as_query_str(), "30d");
        assert_eq!(StatisticsWindow::All.as_query_str(), "all");

        let stats: StatisticsView = serde_json::from_value(json!({
            "window": "30d",
            "from": "2026-11-10T00:00:00.000Z",
            "to": "2026-12-10T12:00:00.000Z",
            "bucket": "day",
            "loops": ["core/implement", "core/review"],
            "tasks": [{
                "repository": "acme/core",
                "number": 42,
                "mergedAt": "2026-12-09T10:00:00.000Z",
                "durationMillis": 180000
            }],
            "medianMillis": 180000,
            "periods": [{
                "start": "2026-12-09",
                "tasks": 1,
                "medianMillis": 180000,
                "firstTimeRight": 1,
                "operatorActions": 0
            }],
            "firstTimeRight": 1,
            "memoryKills": 2,
            "memoryKillAttempts": 1,
            "repeatedMemoryKillAttempts": 1,
            "operatorActions": 0,
            "time": {
                "tasks": 1,
                "loops": [{ "loop": "core/implement", "share": 0.75 }],
                "waiting": 0.25,
                "runs": [{ "loop": "core/implement", "runs": 1, "medianMillis": 135000 }]
            },
            "tokens": {
                "tasks": 1,
                "medianTokens": 45000,
                "loops": [{ "loop": "core/implement", "share": 1.0 }],
                "cost": { "tasks": 1, "medianUsd": 0.42, "estimate": true }
            },
            "untimed": null,
            "unmetered": 0,
            "agents": [{
                "agent": "developer",
                "tasks": 1,
                "opened": 1,
                "models": [{
                    "harness": "harness-a",
                    "model": "model-1",
                    "tasks": 1,
                    "mixed": 0,
                    "firstTimeRight": 1,
                    "medianRounds": 1.0,
                    "medianMillis": 180000,
                    "metered": 1,
                    "medianTokens": 45000,
                    "cost": { "tasks": 1, "medianUsd": 0.42, "estimate": false }
                }]
            }]
        }))
        .expect("deserialize StatisticsView");

        assert_eq!(stats.window, StatisticsWindow::Days30);
        assert_eq!(stats.tasks.len(), 1);
        assert_eq!(stats.memory_kills, 2);
        assert_eq!(
            stats.time.as_ref().map(|t| t.loops[0].loop_name.as_str()),
            Some("core/implement")
        );
        assert_eq!(
            stats
                .tokens
                .as_ref()
                .and_then(|t| t.cost.as_ref())
                .map(|c| c.estimate),
            Some(true)
        );
        assert_eq!(stats.agents[0].models[0].harness, "harness-a");

        let run_stats: RunStatisticsView = serde_json::from_value(json!({
            "window": "7d",
            "from": "2026-12-04T00:00:00.000Z",
            "to": "2026-12-10T12:00:00.000Z",
            "bucket": "day",
            "runs": { "succeeded": 5, "failed": 1, "canceled": 0 },
            "runTime": { "count": 6, "medianMillis": 120000 },
            "attemptTime": { "count": 7, "medianMillis": 95000 },
            "unmeasuredAttempts": 0,
            "throughput": [{ "start": "2026-12-10", "succeeded": 5, "failed": 1, "canceled": 0 }],
            "loops": [{
                "loop": "core/implement",
                "outcomes": { "succeeded": 5, "failed": 1, "canceled": 0 },
                "time": { "count": 6, "medianMillis": 120000 },
                "usage": {
                    "measured": 6,
                    "tokens": 120000,
                    "meanTokens": 20000,
                    "pools": [{ "pool": "apiKeys", "label": "API keys", "tokens": 120000 }],
                    "cost": { "usd": 1.2, "meanUsd": 0.2, "estimate": false, "priced": 6 }
                }
            }],
            "agents": [{
                "agent": "developer",
                "outcomes": { "succeeded": 5, "failed": 1, "canceled": 0 },
                "time": { "count": 6, "medianMillis": 120000 },
                "usage": { "measured": 6, "tokens": 120000, "meanTokens": 20000, "pools": [], "cost": null }
            }],
            "brains": [{
                "brain": {
                    "harness": "harness-a",
                    "model": "model-1",
                    "options": [
                        { "id": "effort", "label": "Effort", "value": "high", "valueLabel": "High" },
                    ],
                },
                "outcomes": { "succeeded": 5, "failed": 1, "canceled": 0 },
                "time": { "count": 6, "medianMillis": 95000 },
                "usage": { "measured": 6, "tokens": 120000, "meanTokens": 20000, "pools": [], "cost": null }
            }],
            "queueWait": [{ "worker": "local", "wait": { "count": 6, "medianMillis": 250 } }],
            "attemptsPerRun": [{ "attempts": 1, "runs": 5 }, { "attempts": 2, "runs": 1 }],
            "utilization": [{ "worker": "local", "slots": 2, "occupiedMillis": 600000, "share": 0.12 }],
            "needsAttention": {
                "approvals": 1,
                "failures": 1,
                "periods": [{ "start": "2026-12-10", "approvals": 1, "failures": 1 }],
                "approvalWait": { "count": 1, "medianMillis": 5000 },
                "retryWait": null,
                "resolutionWait": { "count": 1, "medianMillis": 9000 },
                "failureWait": { "count": 1, "medianMillis": 9000 }
            },
            "machineStarts": [{ "worker": "cloud-1", "provider": "boxd", "day": "2026-12-10", "count": 3 }]
        }))
        .expect("deserialize RunStatisticsView");

        assert_eq!(run_stats.window, StatisticsWindow::Days7);
        assert_eq!(run_stats.runs.succeeded, 5);
        assert_eq!(
            run_stats.brains[0].brain.model_and_options(),
            "model-1 (High)"
        );
        assert_eq!(run_stats.machine_starts[0].count, 3);
    }
}
