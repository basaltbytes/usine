use super::seed_full_mode_base;
use crate::state::{AppState, Route, StatisticsBreakdownTab};
use usine_rune_core::api::types::{
    AgentBrain, AgentModelsView, AgentStatisticsView, AttemptCountView, BrainOptionView,
    BrainStatisticsView, CostSummaryView, DurationSummaryView, LoopRunTimeView, LoopShareView,
    LoopStatisticsView, MachineStartsView, ModelOutcomeView, NeedsAttentionPeriodView,
    NeedsAttentionView, OutcomeCountsView, PoolTokensView, RunStatisticsView, StatisticsView,
    StatisticsWindow, TaskCostView, TaskDoneView, TaskPeriodView, TaskTimeView, TaskTokensView,
    ThroughputPeriodView, UsageSummaryView, WorkerQueueWaitView, WorkerUtilizationView,
};

pub(super) fn demo_statistics_view() -> StatisticsView {
    StatisticsView {
        window: StatisticsWindow::Days30,
        from: "2026-11-11T00:00:00.000Z".to_owned(),
        to: "2026-12-10T18:00:00.000Z".to_owned(),
        bucket: "day".to_owned(),
        loops: vec![
            "core/implement".to_owned(),
            "core/review".to_owned(),
            "core/triage".to_owned(),
        ],
        tasks: vec![
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 118,
                merged_at: "2026-12-04T11:20:00.000Z".to_owned(),
                duration_millis: 410_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 120,
                merged_at: "2026-12-04T16:45:00.000Z".to_owned(),
                duration_millis: 520_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 122,
                merged_at: "2026-12-05T10:15:00.000Z".to_owned(),
                duration_millis: 315_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 41,
                merged_at: "2026-12-05T15:30:00.000Z".to_owned(),
                duration_millis: 690_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 125,
                merged_at: "2026-12-06T09:50:00.000Z".to_owned(),
                duration_millis: 280_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 127,
                merged_at: "2026-12-06T18:10:00.000Z".to_owned(),
                duration_millis: 465_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 129,
                merged_at: "2026-12-07T12:00:00.000Z".to_owned(),
                duration_millis: 360_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 44,
                merged_at: "2026-12-07T17:40:00.000Z".to_owned(),
                duration_millis: 810_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 132,
                merged_at: "2026-12-08T10:25:00.000Z".to_owned(),
                duration_millis: 340_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 134,
                merged_at: "2026-12-08T16:05:00.000Z".to_owned(),
                duration_millis: 495_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 136,
                merged_at: "2026-12-09T11:15:00.000Z".to_owned(),
                duration_millis: 265_000,
            },
            TaskDoneView {
                repository: "acme/cli".to_owned(),
                number: 47,
                merged_at: "2026-12-09T14:55:00.000Z".to_owned(),
                duration_millis: 590_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 138,
                merged_at: "2026-12-10T10:30:00.000Z".to_owned(),
                duration_millis: 385_000,
            },
            TaskDoneView {
                repository: "acme/core".to_owned(),
                number: 140,
                merged_at: "2026-12-10T15:20:00.000Z".to_owned(),
                duration_millis: 440_000,
            },
        ],
        median_millis: Some(425_000),
        periods: vec![
            TaskPeriodView {
                start: "2026-12-04".to_owned(),
                tasks: 2,
                median_millis: Some(465_000),
                first_time_right: 1,
                operator_actions: 1,
            },
            TaskPeriodView {
                start: "2026-12-05".to_owned(),
                tasks: 2,
                median_millis: Some(502_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-06".to_owned(),
                tasks: 2,
                median_millis: Some(372_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-07".to_owned(),
                tasks: 2,
                median_millis: Some(585_000),
                first_time_right: 1,
                operator_actions: 1,
            },
            TaskPeriodView {
                start: "2026-12-08".to_owned(),
                tasks: 2,
                median_millis: Some(417_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-09".to_owned(),
                tasks: 2,
                median_millis: Some(427_500),
                first_time_right: 2,
                operator_actions: 0,
            },
            TaskPeriodView {
                start: "2026-12-10".to_owned(),
                tasks: 2,
                median_millis: Some(412_500),
                first_time_right: 2,
                operator_actions: 0,
            },
        ],
        first_time_right: 12,
        memory_kills: 1,
        memory_kill_attempts: 1,
        repeated_memory_kill_attempts: 0,
        operator_actions: 2,
        time: Some(TaskTimeView {
            tasks: 14,
            loops: vec![
                LoopShareView {
                    loop_name: "core/implement".to_owned(),
                    share: 0.56,
                },
                LoopShareView {
                    loop_name: "core/review".to_owned(),
                    share: 0.21,
                },
                LoopShareView {
                    loop_name: "core/triage".to_owned(),
                    share: 0.08,
                },
            ],
            waiting: 0.15,
            runs: vec![
                LoopRunTimeView {
                    loop_name: "core/implement".to_owned(),
                    runs: 14,
                    median_millis: 242_000,
                },
                LoopRunTimeView {
                    loop_name: "core/review".to_owned(),
                    runs: 14,
                    median_millis: 91_000,
                },
                LoopRunTimeView {
                    loop_name: "core/triage".to_owned(),
                    runs: 9,
                    median_millis: 34_000,
                },
            ],
        }),
        tokens: Some(TaskTokensView {
            tasks: 14,
            median_tokens: 68_400,
            loops: vec![
                LoopShareView {
                    loop_name: "core/implement".to_owned(),
                    share: 0.67,
                },
                LoopShareView {
                    loop_name: "core/review".to_owned(),
                    share: 0.25,
                },
                LoopShareView {
                    loop_name: "core/triage".to_owned(),
                    share: 0.08,
                },
            ],
            cost: Some(TaskCostView {
                tasks: 14,
                median_usd: 0.58,
                estimate: false,
            }),
        }),
        untimed: None,
        unmetered: 0,
        agents: vec![
            AgentModelsView {
                agent: "coding-agent".to_owned(),
                tasks: 14,
                opened: 14,
                models: vec![
                    ModelOutcomeView {
                        harness: "primary-harness".to_owned(),
                        model: "primary-model-v2".to_owned(),
                        tasks: 10,
                        mixed: 1,
                        first_time_right: 9,
                        median_rounds: 1.0,
                        median_millis: 395_000,
                        metered: 10,
                        median_tokens: 64_200.into(),
                        cost: Some(TaskCostView {
                            tasks: 10,
                            median_usd: 0.54,
                            estimate: false,
                        }),
                    },
                    ModelOutcomeView {
                        harness: "fast-harness".to_owned(),
                        model: "fast-model-v1".to_owned(),
                        tasks: 4,
                        mixed: 0,
                        first_time_right: 3,
                        median_rounds: 1.5,
                        median_millis: 480_000,
                        metered: 4,
                        median_tokens: 79_500.into(),
                        cost: Some(TaskCostView {
                            tasks: 4,
                            median_usd: 0.31,
                            estimate: true,
                        }),
                    },
                ],
            },
            AgentModelsView {
                agent: "reviewer-agent".to_owned(),
                tasks: 14,
                opened: 0,
                models: vec![ModelOutcomeView {
                    harness: "primary-harness".to_owned(),
                    model: "primary-model-v2".to_owned(),
                    tasks: 14,
                    mixed: 0,
                    first_time_right: 12,
                    median_rounds: 1.0,
                    median_millis: 425_000,
                    metered: 14,
                    median_tokens: 68_400.into(),
                    cost: Some(TaskCostView {
                        tasks: 14,
                        median_usd: 0.58,
                        estimate: false,
                    }),
                }],
            },
        ],
    }
}

fn demo_run_statistics_view() -> RunStatisticsView {
    RunStatisticsView {
        window: StatisticsWindow::Days30,
        from: "2026-11-11T00:00:00.000Z".to_owned(),
        to: "2026-12-10T18:00:00.000Z".to_owned(),
        bucket: "day".to_owned(),
        runs: OutcomeCountsView {
            succeeded: 37,
            failed: 4,
            canceled: 1,
        },
        run_time: Some(DurationSummaryView {
            count: 42,
            median_millis: 186_000,
        }),
        attempt_time: Some(DurationSummaryView {
            count: 47,
            median_millis: 152_000,
        }),
        unmeasured_attempts: 0,
        throughput: vec![
            ThroughputPeriodView {
                start: "2026-12-06".to_owned(),
                succeeded: 6,
                failed: 1,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-07".to_owned(),
                succeeded: 7,
                failed: 1,
                canceled: 1,
            },
            ThroughputPeriodView {
                start: "2026-12-08".to_owned(),
                succeeded: 8,
                failed: 1,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-09".to_owned(),
                succeeded: 9,
                failed: 0,
                canceled: 0,
            },
            ThroughputPeriodView {
                start: "2026-12-10".to_owned(),
                succeeded: 7,
                failed: 1,
                canceled: 0,
            },
        ],
        loops: vec![
            LoopStatisticsView {
                loop_name: "core/implement".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 18,
                    median_millis: 242_000,
                }),
                usage: UsageSummaryView {
                    measured: 18,
                    tokens: 1_240_000,
                    mean_tokens: Some(68_888),
                    pools: vec![PoolTokensView {
                        pool: "primary-pool".to_owned(),
                        label: "Primary pool".to_owned(),
                        tokens: 1_240_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 10.42,
                        mean_usd: 0.58,
                        estimate: false,
                        priced: 18,
                    }),
                },
            },
            LoopStatisticsView {
                loop_name: "core/review".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 15,
                    median_millis: 91_000,
                }),
                usage: UsageSummaryView {
                    measured: 15,
                    tokens: 342_000,
                    mean_tokens: Some(22_800),
                    pools: vec![PoolTokensView {
                        pool: "primary-pool".to_owned(),
                        label: "Primary pool".to_owned(),
                        tokens: 342_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 2.85,
                        mean_usd: 0.19,
                        estimate: false,
                        priced: 15,
                    }),
                },
            },
            LoopStatisticsView {
                loop_name: "core/triage".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 0,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 9,
                    median_millis: 34_000,
                }),
                usage: UsageSummaryView {
                    measured: 9,
                    tokens: 84_000,
                    mean_tokens: Some(9_333),
                    pools: vec![PoolTokensView {
                        pool: "fast-pool".to_owned(),
                        label: "Fast pool".to_owned(),
                        tokens: 84_000,
                    }],
                    cost: Some(CostSummaryView {
                        usd: 0.48,
                        mean_usd: 0.05,
                        estimate: true,
                        priced: 9,
                    }),
                },
            },
        ],
        agents: vec![
            AgentStatisticsView {
                agent: "coding-agent".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 18,
                    median_millis: 242_000,
                }),
                usage: UsageSummaryView {
                    measured: 18,
                    tokens: 1_240_000,
                    mean_tokens: Some(68_888),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 10.42,
                        mean_usd: 0.58,
                        estimate: false,
                        priced: 18,
                    }),
                },
            },
            AgentStatisticsView {
                agent: "reviewer-agent".to_owned(),
                outcomes: OutcomeCountsView {
                    succeeded: 14,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 15,
                    median_millis: 91_000,
                }),
                usage: UsageSummaryView {
                    measured: 15,
                    tokens: 342_000,
                    mean_tokens: Some(22_800),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 2.85,
                        mean_usd: 0.19,
                        estimate: false,
                        priced: 15,
                    }),
                },
            },
        ],
        brains: vec![
            BrainStatisticsView {
                brain: AgentBrain {
                    harness: "primary-harness".to_owned(),
                    model: "primary-model-v2".to_owned(),
                    options: vec![BrainOptionView::effort("high", "High")],
                },
                outcomes: OutcomeCountsView {
                    succeeded: 28,
                    failed: 3,
                    canceled: 1,
                },
                time: Some(DurationSummaryView {
                    count: 32,
                    median_millis: 175_000,
                }),
                usage: UsageSummaryView {
                    measured: 32,
                    tokens: 1_450_000,
                    mean_tokens: Some(45_312),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 12.10,
                        mean_usd: 0.38,
                        estimate: false,
                        priced: 32,
                    }),
                },
            },
            BrainStatisticsView {
                brain: AgentBrain {
                    harness: "fast-harness".to_owned(),
                    model: "fast-model-v1".to_owned(),
                    options: vec![BrainOptionView::effort("low", "Low")],
                },
                outcomes: OutcomeCountsView {
                    succeeded: 9,
                    failed: 1,
                    canceled: 0,
                },
                time: Some(DurationSummaryView {
                    count: 10,
                    median_millis: 48_000,
                }),
                usage: UsageSummaryView {
                    measured: 10,
                    tokens: 216_000,
                    mean_tokens: Some(21_600),
                    pools: Vec::new(),
                    cost: Some(CostSummaryView {
                        usd: 1.65,
                        mean_usd: 0.16,
                        estimate: true,
                        priced: 10,
                    }),
                },
            },
        ],
        queue_wait: vec![
            WorkerQueueWaitView {
                worker: "local-worker".to_owned(),
                wait: DurationSummaryView {
                    count: 28,
                    median_millis: 1_200,
                },
            },
            WorkerQueueWaitView {
                worker: "eu-hetzner-1".to_owned(),
                wait: DurationSummaryView {
                    count: 14,
                    median_millis: 18_400,
                },
            },
        ],
        attempts_per_run: vec![
            AttemptCountView {
                attempts: 1,
                runs: 37,
            },
            AttemptCountView {
                attempts: 2,
                runs: 4,
            },
            AttemptCountView {
                attempts: 3,
                runs: 1,
            },
        ],
        utilization: vec![
            WorkerUtilizationView {
                worker: "local-worker".to_owned(),
                slots: 4,
                occupied_millis: 18_400_000,
                share: 0.31,
            },
            WorkerUtilizationView {
                worker: "eu-hetzner-1".to_owned(),
                slots: 6,
                occupied_millis: 11_200_000,
                share: 0.19,
            },
        ],
        needs_attention: NeedsAttentionView {
            approvals: 3,
            failures: 4,
            periods: vec![
                NeedsAttentionPeriodView {
                    start: "2026-12-08".to_owned(),
                    approvals: 1,
                    failures: 1,
                },
                NeedsAttentionPeriodView {
                    start: "2026-12-09".to_owned(),
                    approvals: 1,
                    failures: 1,
                },
                NeedsAttentionPeriodView {
                    start: "2026-12-10".to_owned(),
                    approvals: 1,
                    failures: 2,
                },
            ],
            approval_wait: Some(DurationSummaryView {
                count: 3,
                median_millis: 240_000,
            }),
            retry_wait: Some(DurationSummaryView {
                count: 2,
                median_millis: 180_000,
            }),
            resolution_wait: Some(DurationSummaryView {
                count: 2,
                median_millis: 410_000,
            }),
            failure_wait: Some(DurationSummaryView {
                count: 4,
                median_millis: 320_000,
            }),
        },
        machine_starts: vec![
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-08".to_owned(),
                count: 5,
            },
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-09".to_owned(),
                count: 6,
            },
            MachineStartsView {
                worker: "eu-hetzner-1".to_owned(),
                provider: "hetzner".to_owned(),
                day: "2026-12-10".to_owned(),
                count: 4,
            },
        ],
    }
}

/// 1. Full-mode Overview with populated Task Statistics, charts, model outcomes, and Run Details open.
pub(crate) fn scene_overview_stats(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Overview;
    state.statistics.window = StatisticsWindow::Days30;
    state
        .statistics
        .data_by_window
        .insert(StatisticsWindow::Days30, demo_statistics_view());
    state.statistics.details_open = true;
    state.statistics.breakdown_tab = StatisticsBreakdownTab::Loop;
    state
        .statistics
        .runs_data_by_window
        .insert(StatisticsWindow::Days30, demo_run_statistics_view());
}
