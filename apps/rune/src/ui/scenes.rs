//! Deterministic headless UI scenes (part 1): registry, shared fixtures, boot, overview, board, tasks.

mod attention;
mod desktop;
pub(crate) mod detail;
mod full;
mod permissions;
mod reads;
mod run;
mod setup;

use std::path::PathBuf;

use serde_json::json;
use usine_rune_core::api::types::{
    AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneSource, BoardLaneView, BoardTaskView,
    BoardView, Can, CostView, CycleBudgetAskView, DeskView, FactoryOverview, LabelView,
    LastOutcomeView, LoopStateEntry, LoopView, NeedView, PollStatusView, PreflightCheckView,
    ProjectCan, ProjectView, PullRequestRef, ResumeCommandView, RunCan, RunStateView,
    RunSummaryView, RunningAttemptView, StallReasonView, StalledItemView, TaskPoolUsageView,
    UsageSummary, WorkerDeskView, WorkerSlots,
};
use usine_rune_core::commands::{LogLine, LogStream, ServerPhase, ServerSnapshot};

use self::detail::{
    scene_conversations, scene_loops, scene_loops_drawer, scene_loops_label_edit, scene_loops_list,
    scene_notification_tray, scene_run, scene_run_drawer, scene_run_tools, scene_setup, scene_task,
    scene_task_files, scene_task_palette, scene_task_walkthrough, scene_walkthrough_tables,
};
use self::full::{
    scene_access, scene_agent_detail, scene_agents, scene_history, scene_instance_settings,
    scene_members, scene_overview_stats, scene_plugins, scene_project_access,
    scene_project_settings, scene_tokens, scene_worker_detail, scene_workers,
};
use crate::state::{AppState, Route};

use self::desktop::{
    scene_browser_sign_in, scene_connections, scene_desktop_updates, scene_first_launch,
    scene_version_mismatch, scene_version_mismatch_channel, scene_version_mismatch_next_on_stable,
    scene_version_mismatch_server_older,
};

type SceneEntry = (&'static str, fn(&mut AppState));

static SCENES: &[SceneEntry] = &[
    ("boot", scene_boot),
    ("boot-error", scene_boot_error),
    ("overview", scene_overview),
    ("needs-attention", attention::needs_attention),
    ("need-details", attention::need_details),
    ("overview-approvals", attention::overview_approvals),
    ("overview-approving", attention::approving),
    ("overview-cancelling", attention::cancelling),
    ("overview-retrying", attention::retrying),
    ("overview-dismissing", attention::dismissing),
    ("overview-undoing", attention::undoing),
    ("overview-resetting", attention::resetting),
    ("no-project-access", permissions::no_project_access),
    ("board", scene_board),
    ("board-not-found", reads::board_missing),
    ("board-error", reads::board_failed),
    ("task-not-found", reads::task_missing),
    ("task-refresh-failed", reads::task_refresh_failed),
    ("description-failed", reads::description_failed),
    ("setup-banner", reads::setup_banner),
    ("run-drawer", scene_run_drawer),
    ("notification-tray", scene_notification_tray),
    ("tasks", scene_tasks),
    ("task", scene_task),
    ("task-from-card", reads::task_from_card),
    ("task-palette", scene_task_palette),
    ("task-files", scene_task_files),
    ("task-walkthrough", scene_task_walkthrough),
    ("walkthrough-tables", scene_walkthrough_tables),
    ("run", scene_run),
    ("run-pending", |s| run::waiting(s, "Pending", |_| {})),
    ("run-approval", |s| {
        run::waiting(s, "Waiting", |d| d.run.can.approve = Can::allowed())
    }),
    ("run-queued", |s| run::waiting(s, "Queued", |_| {})),
    ("run-awaiting-ci", |s| run::ended(s, "AwaitingCi")),
    ("run-handed-off", |s| run::ended(s, "HandedOff")),
    ("run-succeeded", |s| run::ended(s, "Succeeded")),
    ("run-failed", |s| run::ended(s, "Failed")),
    ("run-canceled", |s| run::ended(s, "Canceled")),
    ("run-stopping", |s| run::stopping(s, false)),
    ("run-earlier-stop", |s| run::stopping(s, true)),
    ("run-paused", |s| {
        run::waiting(s, "Queued", |d| d.run.loop_paused = true)
    }),
    ("run-creating", |s| run::machine(s, "creating")),
    ("run-preparing", |s| run::machine(s, "preparing")),
    ("run-quota", run::quota),
    ("run-upgrade", run::upgrade),
    ("run-capacity", |s| run::capacity(s, false)),
    ("run-capacity-probe", |s| run::capacity(s, true)),
    ("run-without-intervene", permissions::run_without_intervene),
    ("run-access-denied", permissions::run_access_denied),
    ("run-token-read", |s| run::token(s, "read")),
    ("run-token-write", |s| run::token(s, "write")),
    ("run-trigger", run::trigger),
    ("run-tools", scene_run_tools),
    ("run-long-output", |s| run::long_output(s, false)),
    ("run-long-output-expanded", |s| run::long_output(s, true)),
    ("loops", scene_loops),
    ("loops-drawer", scene_loops_drawer),
    ("loops-label-edit", scene_loops_label_edit),
    ("loops-list", scene_loops_list),
    ("conversations", scene_conversations),
    (
        "conversations-read-only",
        permissions::read_only_conversation,
    ),
    ("setup", scene_setup),
    ("setup-supervisor-ready", |s| setup::supervisor(s, None)),
    ("setup-supervisor-not-ready", |s| {
        setup::supervisor(
            s,
            Some("Sign in to the model provider on the local worker."),
        )
    }),
    ("setup-workflows-withheld", setup::workflows_withheld),
    ("setup-access-problems", setup::access_problems),
    ("setup-no-owner", |s| setup::owners(s, &[], &[])),
    ("setup-organization", |s| {
        setup::owners(
            s,
            &[("Humans-Connexion", "Organization")],
            &["humans-connexion/OSports_Odoo", "Humans-Connexion/web"],
        )
    }),
    ("setup-user", |s| {
        setup::owners(s, &[("andril-huco", "User")], &["andril-huco/odoo"])
    }),
    ("setup-unknown-owner", |s| {
        setup::owners(s, &[("acme", "Unknown")], &["acme/app"])
    }),
    ("setup-missing-owner", |s| {
        setup::owners(s, &[("YOUR_ORG", "Missing")], &["YOUR_ORG/YOUR_REPO"])
    }),
    ("setup-several-owners", |s| {
        setup::owners(
            s,
            &[
                ("Humans-Connexion", "Organization"),
                ("andril-huco", "User"),
            ],
            &["Humans-Connexion/OSports_Odoo", "andril-huco/odoo"],
        )
    }),
    ("overview-stats", scene_overview_stats),
    ("project-settings", scene_project_settings),
    ("agents", scene_agents),
    ("agent-detail", scene_agent_detail),
    ("workers", scene_workers),
    ("worker-detail", scene_worker_detail),
    ("plugins", scene_plugins),
    ("instance-settings", scene_instance_settings),
    ("access", scene_access),
    ("project-access", scene_project_access),
    ("history", scene_history),
    ("members", scene_members),
    ("tokens", scene_tokens),
    ("connections", scene_connections),
    ("browser-sign-in", scene_browser_sign_in),
    ("version-mismatch", scene_version_mismatch),
    ("desktop-updates", scene_desktop_updates),
    ("version-mismatch-channel", scene_version_mismatch_channel),
    (
        "version-mismatch-server-older",
        scene_version_mismatch_server_older,
    ),
    (
        "version-mismatch-next-on-stable",
        scene_version_mismatch_next_on_stable,
    ),
    ("first-launch", scene_first_launch),
];

/// Returns the deterministic headless scenes for `--scene` / `--snap` and tests.
pub fn scenes() -> &'static [SceneEntry] {
    SCENES
}

pub(crate) fn demo_brain() -> AgentBrain {
    AgentBrain {
        harness: "default".to_owned(),
        model: "primary-model".to_owned(),
        effort: "medium".to_owned(),
    }
}

pub(crate) fn ready_server(dir: &str) -> ServerSnapshot {
    ServerSnapshot {
        phase: ServerPhase::Ready,
        instance_dir: PathBuf::from(dir),
        remote_origin: None,
        url: Some("http://127.0.0.1:4190".to_owned()),
        port: Some(4190),
        version: Some("0.9.0".to_owned()),
        pid: Some(42180),
        log_file: Some(PathBuf::from(format!("{dir}/server.log"))),
        error: None,
        restart_attempt: 0,
        member_login: Some("operator".to_owned()),
    }
}

pub(crate) fn sample_run_summary(id: &str, loop_name: &str, state: &str) -> RunSummaryView {
    let allowed_for = |status: &str| {
        if state == status {
            Can::allowed()
        } else {
            Can::denied()
        }
    };
    RunSummaryView {
        id: id.to_owned(),
        item_key: "acme/core#142".to_owned(),
        loop_name: loop_name.to_owned(),
        repository: "acme/core".to_owned(),
        agent: "coding-agent".to_owned(),
        agent_brain: demo_brain(),
        state: RunStateView::from(state),
        ci_wait: None,
        handoff: None,
        upgrade_wait: None,
        provider_retry: None,
        machine_wait: None,
        loop_paused: false,
        opened_at: "2026-12-08T21:10:00Z".to_owned(),
        closed_at: (state != "Running").then(|| "2026-12-08T21:24:00Z".to_owned()),
        attempts: vec![AttemptSummaryView {
            id: format!("att-{id}-1"),
            number: 1,
            worker: "local-worker".to_owned(),
            worker_access: None,
            brain: demo_brain(),
            agent: "coding-agent".to_owned(),
            operator_intervened: false,
            started_at: "2026-12-08T21:10:02Z".to_owned(),
            outcome: run::outcome(state),
            ended_at: (state != "Running").then(|| "2026-12-08T21:24:00Z".to_owned()),
            salvage: None,
            start: None,
            reattached_at: None,
            out_of_memory: None,
        }],
        approval: None,
        approval_reason: None,
        run_again: None,
        pull_request_url: Some("https://github.com/acme/core/pull/188".to_owned()),
        failure_unresolved: state == "Failed",
        can: RunCan {
            approve: allowed_for("Waiting"),
            retry: allowed_for("Failed"),
            retry_with_current_agent: allowed_for("Failed"),
            edit_and_retry: allowed_for("Failed"),
            resolve_failure: allowed_for("Failed"),
            apply_ci_labels: Can::denied(),
            pick_outcome: Can::denied(),
            cancel: allowed_for("Running"),
            run_again: allowed_for("Succeeded"),
            intervene: allowed_for("Running"),
        },
        pickable_outcomes: None,
        incomplete_workflow_run_ids: None,
    }
}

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
        run: seed
            .run_state
            .map(|st| sample_run_summary(&format!("run-{}", seed.num), "core/implement", st)),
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

fn sample_project() -> ProjectView {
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
        board: BoardView {
            lanes,
            carded_item_keys: None,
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

pub(crate) fn seed_ready_base(state: &mut AppState) {
    state.mark_scene_fixture();
    let project = sample_project();
    state.server = ready_server("/Users/operator/usine-factory");
    state.sse_live = true;
    state.refresh.last_updated = Some("21:22:57".to_owned());
    state
        .refresh
        .board_updated
        .insert("core".into(), "21:22:57".into());
    state
        .refresh
        .tasks_updated
        .insert("core".into(), "21:22:57".into());
    state.projects.insert("core".to_owned(), project.clone());
    let mut full_project = project.clone();
    for lane in &mut full_project.board.lanes {
        if let BoardLaneView::ReadOnlyBoardLane { total_items, .. } = lane {
            *total_items = None;
        }
    }
    state.projects_full.insert("core".to_owned(), full_project);
    state.overview = Some(FactoryOverview::Ready {
        identities: Vec::new(),
        projects: vec![project],
        loops: vec![
            LoopView {
                name: "core/implement".to_owned(),
                trigger: "label:ready".to_owned(),
                agent: "coding-agent".to_owned(),
                paused: false,
                can: None,
            },
            LoopView {
                name: "core/review".to_owned(),
                trigger: "label:review".to_owned(),
                agent: "reviewer-agent".to_owned(),
                paused: false,
                can: None,
            },
            LoopView {
                name: "core/nightly-audit".to_owned(),
                trigger: "0 4 * * *".to_owned(),
                agent: "audit-agent".to_owned(),
                paused: true,
                can: None,
            },
        ],
        needs_you: vec![
            NeedView::from_raw(json!({
                "_tag": "ApprovalNeed",
                "id": "need-approval-1",
                "can": { "approve": { "allowed": true } },
                "runId": "run-142",
                "repository": "acme/core",
                "loop": "core/implement",
                "approvalReason": "Loop requires operator approval before opening a pull request.",
                "item": { "number": 142, "title": "Stream SSE delta updates directly into active transcript" }
            })),
            NeedView::from_raw(json!({
                "_tag": "RunFailureNeed",
                "id": "need-failure-1",
                "runId": "run-135",
                "can": { "retry": { "allowed": true } },
                "repository": "acme/core",
                "loop": "core/implement",
                "failure": { "_tag": "CommandFailed", "message": "Integration check exited with status 1 on port bind test." }
            })),
            NeedView::from_raw(json!({
                "_tag": "CycleBudgetNeed",
                "id": "need-budget-1",
                "can": { "resetCycleBudget": { "allowed": true } },
                "repository": "acme/core",
                "loop": "core/review",
                "itemLabel": "acme/core#139",
                "ask": { "id": "ask-budget-9", "limit": 3, "repository": "acme/core", "loop": "core/review" }
            })),
        ],
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    });
    state.sync_attention();
    state.desk = DeskView {
        running: vec![RunningAttemptView {
            run: sample_run_summary("run-142", "core/implement", "Running"),
            attempt: AttemptSummaryView {
                id: "att-142-2".to_owned(),
                number: 2,
                worker: "local-worker".to_owned(),
                worker_access: None,
                brain: demo_brain(),
                agent: "coding-agent".to_owned(),
                operator_intervened: false,
                started_at: "2026-12-08T21:40:00Z".to_owned(),
                outcome: None,
                ended_at: None,
                salvage: None,
                start: None,
                reattached_at: None,
                out_of_memory: None,
            },
            item: Some(BoardItemLink {
                item_key: "acme/core#142".to_owned(),
                kind: "issue".to_owned(),
                number: 142,
                title: "Stream SSE delta updates directly into active transcript".to_owned(),
                url: "https://github.com/acme/core/issues/142".to_owned(),
                state: "issue-open".to_owned(),
                labels: vec!["working".to_owned()],
                conflicting: false,
            }),
            last_activity_at: Some("2026-12-08T21:45:40Z".to_owned()),
            warnings: Vec::new(),
        }],
        not_moving: vec![StalledItemView {
            repository: "acme/core".to_owned(),
            loop_name: "core/review".to_owned(),
            item: BoardItemLink {
                item_key: "acme/core#139".to_owned(),
                kind: "pr".to_owned(),
                number: 139,
                title: "Enforce strict JSON serialization without excess properties".to_owned(),
                url: "https://github.com/acme/core/pull/139".to_owned(),
                state: "pr-open".to_owned(),
                labels: vec!["review".to_owned()],
                conflicting: false,
            },
            reason: StallReasonView::CycleBudgetUsedUp {
                ask: CycleBudgetAskView {
                    id: "ask-budget-9".to_owned(),
                    item_key: "acme/core#139".to_owned(),
                    repository: "acme/core".to_owned(),
                    loop_name: "core/review".to_owned(),
                    limit: 3,
                    counts: Vec::new(),
                    blocks: Vec::new(),
                },
            },
            action: None,
        }],
        last_outcomes: vec![LastOutcomeView {
            run: sample_run_summary("run-129", "core/implement", "Succeeded"),
            item: Some(BoardItemLink {
                item_key: "acme/core#129".to_owned(),
                kind: "issue".to_owned(),
                number: 129,
                title: "Initial Catppuccin Mocha desktop tokens".to_owned(),
                url: "https://github.com/acme/core/issues/129".to_owned(),
                state: "issue-closed".to_owned(),
                labels: vec!["ui".to_owned()],
                conflicting: false,
            }),
            closed_at: "2026-12-08T20:58:00Z".to_owned(),
        }],
        workers: vec![
            WorkerDeskView {
                name: "local-worker".to_owned(),
                slots: WorkerSlots {
                    capacity: 4,
                    leased: 1,
                },
                paused: false,
                upgrade_wait: None,
                preflight: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-08T21:44:00Z".to_owned(),
                }),
                machines: Vec::new(),
                provisioning: None,
            },
            WorkerDeskView {
                name: "build-arm64".to_owned(),
                slots: WorkerSlots {
                    capacity: 2,
                    leased: 0,
                },
                paused: false,
                upgrade_wait: None,
                preflight: Some(PreflightCheckView::Degraded {
                    checked_at: "2026-12-08T21:42:00Z".to_owned(),
                    message: "Disk free space is below 15%.".to_owned(),
                }),
                machines: Vec::new(),
                provisioning: None,
            },
        ],
        polls: vec![PollStatusView {
            repository: "acme/core".to_owned(),
            polled_at: Some("2026-12-08T21:45:55Z".to_owned()),
        }],
    };
    state.agents = vec!["coding-agent".to_owned(), "reviewer-agent".to_owned()];
    state.capabilities = usine_rune_core::api::types::ConfigurationCapabilitiesView {
        harnesses: vec!["default".to_owned()],
        harness_details: vec![usine_rune_core::api::types::HarnessPresentationView {
            id: "default".to_owned(),
            label: "Default".to_owned(),
            mark: Some(usine_rune_core::api::types::BrandMark {
                light: usine_rune_core::api::types::MarkDrawing {
                    view_box: [0.0, 0.0, 16.0, 16.0],
                    paths: vec![usine_rune_core::api::types::MarkPath {
                        d: "M8 1 L9.6 5.6 L14.5 4.5 L11.2 8 L14.5 11.5 L9.6 10.4 L8 15 L6.4 10.4 L1.5 11.5 L4.8 8 L1.5 4.5 L6.4 5.6 Z".to_owned(),
                        fill: usine_rune_core::api::types::MarkFill::Color("#d97757".to_owned()),
                        opacity: 1.0,
                        fill_rule: "nonzero".to_owned(),
                    }],
                },
                dark: usine_rune_core::api::types::MarkDarkVariant::Mode("light".to_owned()),
            }),
            handoff: Some(ResumeCommandView {
                command: "agent-cli --resume {session}".to_owned(),
                home_variable: None,
                gateway: false,
            }),
            own_tools: Some("read-only".to_owned()),
        }],
        supervisor_harnesses: vec!["default".to_owned()],
        efforts: vec![
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
        ],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };
}

fn scene_boot(state: &mut AppState) {
    state.mark_scene_fixture();
    state.server = ServerSnapshot {
        phase: ServerPhase::Starting,
        instance_dir: PathBuf::from("/Users/operator/usine-factory"),
        remote_origin: None,
        url: None,
        port: Some(4190),
        version: Some("0.9.0".to_owned()),
        pid: Some(42180),
        log_file: Some(PathBuf::from("/Users/operator/usine-factory/server.log")),
        error: None,
        restart_attempt: 0,
        member_login: None,
    };
    state.overview = None;
    state.logs = vec![
        LogLine {
            stream: LogStream::System,
            text: "[usine] Bootstrapping local server in /Users/operator/usine-factory".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "Opening SQLite instance database (WAL mode)".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "Loading 1 project and 3 loops from instance storage".to_owned(),
        },
        LogLine {
            stream: LogStream::Stdout,
            text: "HTTP listener binding to 127.0.0.1:4190…".to_owned(),
        },
    ];
}

fn scene_boot_error(state: &mut AppState) {
    scene_boot(state);
    state.server.phase = ServerPhase::Error;
    state.server.error = Some(
        "Server exited with code 1: SQLite database is locked by another running orchestrator process."
            .to_owned(),
    );
    state.logs.push(LogLine {
        stream: LogStream::Stderr,
        text: "Error: SQLITE_BUSY: database is locked (check for another active usine server)"
            .to_owned(),
    });
}

fn scene_overview(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Overview;
}

fn scene_board(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
}

fn scene_tasks(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Tasks {
        project: "core".to_owned(),
    };
}
