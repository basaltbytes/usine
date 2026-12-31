//! The sample project of the scenes, with its board.

use usine_rune_core::api::types::{
    BoardItemLink, BoardLaneSource, BoardLaneView, BoardTaskView, BoardView, Can, CostView,
    LabelView, LoopStateEntry, ProjectCan, ProjectView, PullRequestRef, RunStateView,
    RunSummaryView, TaskPoolUsageView, UsageSummary,
};

use super::sample_run_summary;

struct TaskCardSeed<'a> {
    num: u64,
    title: &'a str,
    labels: &'a [&'a str],
    pr_num: Option<u64>,
    run_state: Option<&'a str>,
    loop_states: &'a [(&'a str, &'a str)],
    needs_you: bool,
    duration_ms: u64,
    tokens: u64,
    cost_usd: f64,
}

fn build_task_card(seed: TaskCardSeed<'_>) -> BoardTaskView {
    let labels: Vec<String> = seed.labels.iter().map(|s| (*s).to_owned()).collect();
    let loop_states: Vec<LoopStateEntry> = seed
        .loop_states
        .iter()
        .map(|(name, st)| LoopStateEntry {
            loop_name: (*name).to_owned(),
            state: RunStateView::from(*st),
        })
        .collect();
    let run_count = if seed.run_state.is_some() {
        (loop_states.len() as u64).max(2)
    } else {
        0
    };
    BoardTaskView {
        item_key: format!("acme/core#{}", seed.num),
        kind: "issue".to_owned(),
        number: seed.num,
        title: seed.title.to_owned(),
        url: format!("https://github.com/acme/core/issues/{}", seed.num),
        state: "issue-open".to_owned(),
        repository: "acme/core".to_owned(),
        labels: labels.clone(),
        items: vec![BoardItemLink {
            item_key: format!("acme/core#{}", seed.num),
            kind: "issue".to_owned(),
            number: seed.num,
            title: seed.title.to_owned(),
            url: format!("https://github.com/acme/core/issues/{}", seed.num),
            state: "issue-open".to_owned(),
            labels,
            conflicting: false,
        }],
        pull_request: seed.pr_num.map(|n| PullRequestRef {
            number: n,
            url: format!("https://github.com/acme/core/pull/{n}"),
            state: "pr-open".to_owned(),
        }),
        run_count,
        attempt_count: run_count,
        run_context: Vec::new(),
        loop_states,
        run: seed.run_state.map(|st| RunSummaryView {
            item_key: format!("acme/core#{}", seed.num),
            ..sample_run_summary(&format!("run-{}", seed.num), "core/implement", st)
        }),
        openings: Vec::new(),
        needs_you: seed.needs_you,
        conflicting: false,
        loops: vec!["core/implement".to_owned()],
        usage: UsageSummary {
            duration_millis: seed.duration_ms,
            running_since: Vec::new(),
            unmeasured: 0,
            tokens: seed.tokens,
            pools: if seed.tokens > 0 {
                vec![TaskPoolUsageView {
                    pool: "default".to_owned(),
                    label: "Primary pool".to_owned(),
                    tokens: seed.tokens,
                    cost: (seed.cost_usd > 0.0).then_some(CostView {
                        usd: seed.cost_usd,
                        estimate: false,
                    }),
                    unpriced: false,
                }]
            } else {
                Vec::new()
            },
            cost: (seed.cost_usd > 0.0).then_some(CostView {
                usd: seed.cost_usd,
                estimate: false,
            }),
        },
        can: None,
    }
}

/// Builds the card of an issue whose only run is `opening`, the run that opened it.
pub(super) fn opened_task_card(num: u64, title: &str, opening: &RunSummaryView) -> BoardTaskView {
    BoardTaskView {
        run: Some(opening.clone()),
        run_count: 1,
        attempt_count: 1,
        loops: Vec::new(),
        ..build_task_card(TaskCardSeed {
            num,
            title,
            labels: &["ready"],
            pr_num: None,
            run_state: None,
            loop_states: &[(opening.loop_name.as_str(), opening.state.as_str())],
            needs_you: false,
            duration_ms: 300_000,
            tokens: 1_500,
            cost_usd: 0.75,
        })
    }
}

pub(super) fn sample_project() -> ProjectView {
    let lanes = vec![
        BoardLaneView::WritableBoardLane {
            id: "ready".to_owned(),
            name: "Ready".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "ready".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["ready".to_owned()],
            items: vec![
                build_task_card(TaskCardSeed {
                    num: 148,
                    title: "Add incremental SQLite checkpoint telemetry",
                    labels: &["ready", "storage"],
                    pr_num: None,
                    run_state: None,
                    loop_states: &[],
                    needs_you: false,
                    duration_ms: 0,
                    tokens: 0,
                    cost_usd: 0.0,
                }),
                build_task_card(TaskCardSeed {
                    num: 151,
                    title: "Preserve scroll position when switching attempt tabs",
                    labels: &["ready", "ui"],
                    pr_num: None,
                    run_state: None,
                    loop_states: &[],
                    needs_you: false,
                    duration_ms: 0,
                    tokens: 0,
                    cost_usd: 0.0,
                }),
            ],
            total_items: Some(2),
        },
        BoardLaneView::WritableBoardLane {
            id: "working".to_owned(),
            name: "Working".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "working".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["working".to_owned()],
            items: vec![build_task_card(TaskCardSeed {
                num: 142,
                title: "Stream SSE delta updates directly into active transcript",
                labels: &["working", "runtime"],
                pr_num: Some(188),
                run_state: Some("Running"),
                loop_states: &[
                    ("core/implement", "Running"),
                    ("core/review", "Succeeded"),
                    ("core/rebase", "Succeeded"),
                ],
                needs_you: false,
                duration_ms: 184_000,
                tokens: 42_800,
                cost_usd: 0.38,
            })],
            total_items: Some(1),
        },
        BoardLaneView::WritableBoardLane {
            id: "reviewing".to_owned(),
            name: "Reviewing".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "review".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["review".to_owned()],
            items: vec![build_task_card(TaskCardSeed {
                num: 139,
                title: "Enforce strict JSON serialization without excess properties",
                labels: &["review", "api"],
                pr_num: Some(184),
                run_state: Some("Succeeded"),
                loop_states: &[
                    ("core/implement", "Succeeded"),
                    ("core/review", "Succeeded"),
                ],
                needs_you: false,
                duration_ms: 245_000,
                tokens: 61_200,
                cost_usd: 0.54,
            })],
            total_items: Some(1),
        },
        BoardLaneView::WritableBoardLane {
            id: "changes-requested".to_owned(),
            name: "Changes requested".to_owned(),
            sources: vec![BoardLaneSource::Label {
                label: "changes-requested".to_owned(),
            }],
            origin: "authored".to_owned(),
            labels: vec!["changes-requested".to_owned()],
            items: vec![build_task_card(TaskCardSeed {
                num: 135,
                title: "Recover cleanly when local port 4190 is already bound",
                labels: &["changes-requested", "reliability"],
                pr_num: Some(179),
                run_state: Some("Failed"),
                loop_states: &[("core/implement", "Failed")],
                needs_you: true,
                duration_ms: 96_000,
                tokens: 19_500,
                cost_usd: 0.17,
            })],
            total_items: Some(1),
        },
        BoardLaneView::ReadOnlyBoardLane {
            id: "closed".to_owned(),
            name: "Closed".to_owned(),
            sources: vec![BoardLaneSource::State {
                state: "issue-closed".to_owned(),
            }],
            origin: "authored".to_owned(),
            items: vec![build_task_card(TaskCardSeed {
                num: 129,
                title: "Initial Catppuccin Mocha desktop tokens",
                labels: &["ui"],
                pr_num: Some(170),
                run_state: Some("Succeeded"),
                loop_states: &[("core/implement", "Succeeded")],
                needs_you: false,
                duration_ms: 142_000,
                tokens: 28_100,
                cost_usd: 0.24,
            })],
            total_items: Some(12),
        },
    ];

    let label = |name: &str, color: &str| LabelView {
        name: name.to_owned(),
        color: Some(color.to_owned()),
        description: None,
    };

    ProjectView {
        id: Some("core".to_owned()),
        name: Some("Core".to_owned()),
        repositories: vec!["acme/core".to_owned()],
        repository: "acme/core".to_owned(),
        status: "active".to_owned(),
        runs: None,
        uncarded_runs: None,
        board: BoardView {
            lanes,
            failures: Vec::new(),
        },
        labels: Some(vec![
            label("ready", "a6e3a1"),
            label("working", "89b4fa"),
            label("review", "cba6f7"),
            label("changes-requested", "fab387"),
            label("runtime", "74c7ec"),
            label("reliability", "f38ba8"),
        ]),
        preflight_findings: Vec::new(),
        can: Some(ProjectCan {
            converse: Can::allowed(),
            ..ProjectCan::default()
        }),
    }
}
