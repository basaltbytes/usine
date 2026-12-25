//! Deterministic headless UI scenes (part 1): registry, shared fixtures, boot, overview.

mod app_settings;
mod attention;
pub(crate) mod computers;
mod desktop;
pub(crate) mod detail;
mod full;
mod permissions;
mod reads;
pub(crate) mod review;
mod run;
mod setup;
mod sidebar;
mod status_bar;

use serde_json::json;
use usine_rune_core::api::types::{
    AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneSource, BoardLaneView, BoardTaskView,
    BoardView, Can, CostView, CycleBudgetAskView, DeskView, FactoryOverview, LabelView,
    LastOutcomeView, LoopStateEntry, LoopView, NeedView, PollStatusView, PreflightCheckView,
    ProjectCan, ProjectView, PullRequestRef, ResumeCommandView, RunCan, RunStateView,
    RunSummaryView, RunningAttemptView, StallReasonView, StalledItemView, TaskPoolUsageView,
    UsageSummary, WorkerDeskView, WorkerSlots,
};

use self::detail::{
    scene_conversation_restarted, scene_conversation_turn_failed,
    scene_conversation_waiting_computer, scene_conversations, scene_loops, scene_loops_drawer,
    scene_loops_label_edit, scene_loops_list, scene_notification_tray, scene_run, scene_run_drawer,
    scene_run_tools, scene_setup, scene_task, scene_task_files, scene_task_palette,
    scene_task_walkthrough, scene_walkthrough_tables,
};
use self::full::{
    scene_access, scene_agent_detail, scene_agents, scene_history, scene_instance_settings,
    scene_members, scene_overview_stats, scene_plugins, scene_project_access,
    scene_project_settings, scene_tokens, scene_worker_detail, scene_workers,
};
use crate::state::{AppState, Route};

type SceneEntry = (&'static str, fn(&mut AppState));

static SCENES: &[SceneEntry] = &[
    ("boot", desktop::scene_boot),
    ("boot-error", desktop::scene_boot_error),
    ("overview", scene_overview),
    ("needs-attention", attention::needs_attention),
    ("need-details", attention::need_details),
    ("need-permission", attention::permission_request),
    ("overview-approvals", attention::overview_approvals),
    ("overview-approving", attention::approving),
    ("overview-cancelling", attention::cancelling),
    ("overview-retrying", attention::retrying),
    ("overview-dismissing", attention::dismissing),
    ("overview-undoing", attention::undoing),
    ("overview-resetting", attention::resetting),
    ("no-project-access", permissions::no_project_access),
    ("board", reads::board),
    ("board-empty", reads::board_empty),
    ("board-not-found", reads::board_missing),
    ("board-error", reads::board_failed),
    ("task-not-found", reads::task_missing),
    ("task-refresh-failed", reads::task_refresh_failed),
    ("description-failed", reads::description_failed),
    ("setup-banner", reads::setup_banner),
    ("run-drawer", scene_run_drawer),
    ("run-drawer-loading", reads::run_drawer_loading),
    ("notification-tray", scene_notification_tray),
    ("tasks", reads::tasks),
    ("tasks-empty", reads::tasks_empty),
    ("task", scene_task),
    ("task-from-card", reads::task_from_card),
    ("task-failed", reads::task_failed),
    ("task-loading", reads::task_loading),
    ("task-palette", scene_task_palette),
    ("task-multi-repo", reads::multi_repository_task),
    ("task-truncated", reads::truncated_description),
    ("task-files", scene_task_files),
    ("task-files-line-hover", review::line_hover),
    ("task-files-comment-box", review::comment_box),
    (
        "task-files-comment-destination",
        review::comment_destination,
    ),
    ("task-files-comments-pending", review::comments_pending),
    ("task-files-comments-mixed", review::comments_mixed),
    ("task-files-comments-list", review::comments_list),
    ("task-files-comment-deleted", review::comment_deleted),
    ("task-files-comments-failed", review::comments_failed),
    ("task-files-comments-sent", review::comments_sent),
    ("task-files-note", review::note),
    ("task-files-note-popover", review::popover),
    ("task-files-no-attempts", reads::files_without_attempts),
    ("task-files-no-commits", reads::files_without_commits),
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
    ("run-ansi-output", run::ansi_output),
    ("loops", scene_loops),
    ("loops-drawer", scene_loops_drawer),
    ("loops-menu", detail::scene_loops_menu),
    ("loops-source", detail::scene_loops_source),
    ("loops-label-edit", scene_loops_label_edit),
    ("loops-list", scene_loops_list),
    ("conversations", scene_conversations),
    ("conversations-turn-failed", scene_conversation_turn_failed),
    ("conversations-restarted", scene_conversation_restarted),
    (
        "conversations-waiting-computer",
        scene_conversation_waiting_computer,
    ),
    ("conversations-empty", reads::conversations_empty),
    (
        "conversations-read-only",
        permissions::read_only_conversation,
    ),
    ("conversations-new", sidebar::new_conversation),
    ("sidebar", sidebar::tree),
    ("sidebar-folded", sidebar::folded),
    ("sidebar-arranged", sidebar::arranged),
    ("sidebar-account-menu", sidebar::account_menu),
    ("sidebar-conversation-menu", sidebar::conversation_menu),
    ("sidebar-conversation-hover", sidebar::conversation_hover),
    (
        "sidebar-conversations-filtered",
        sidebar::conversations_filtered,
    ),
    ("inbox-hover", sidebar::inbox_hover),
    ("inbox-menu", sidebar::inbox_menu),
    ("inbox-filtered", sidebar::inbox_filtered),
    ("setup", scene_setup),
    ("setup-supervisor-ready", setup::supervisor_ready),
    ("setup-supervisor-not-ready", setup::supervisor_not_ready),
    ("setup-workflows-withheld", setup::workflows_withheld),
    ("setup-access-problems", setup::access_problems),
    ("setup-no-owner", setup::no_owner),
    ("setup-organization", setup::organization),
    ("setup-user", setup::user),
    ("setup-unknown-owner", setup::unknown_owner),
    ("setup-missing-owner", setup::missing_owner),
    ("setup-several-owners", setup::several_owners),
    ("overview-stats", scene_overview_stats),
    ("project-settings", scene_project_settings),
    ("agents", scene_agents),
    ("agent-detail", scene_agent_detail),
    ("agent-detail-unsaved", full::scene_agent_unsaved),
    ("agent-detail-effort", full::scene_agent_effort),
    ("agent-model-warning", full::scene_agent_model_warning),
    ("editor-9", |s| full::scene_source(s, 9)),
    ("editor-99", |s| full::scene_source(s, 99)),
    ("editor-1000", |s| full::scene_source(s, 1000)),
    ("editor-file-error", full::scene_file_error),
    ("editor-changed-by", full::scene_changed_by),
    ("workers", scene_workers),
    ("worker-detail", scene_worker_detail),
    ("plugins", scene_plugins),
    ("instance-settings", scene_instance_settings),
    ("access", scene_access),
    ("project-access", scene_project_access),
    ("history", scene_history),
    ("members", scene_members),
    ("tokens", scene_tokens),
    ("connections", desktop::scene_connections),
    ("browser-sign-in", desktop::scene_browser_sign_in),
    ("version-mismatch", desktop::scene_version_mismatch),
    ("desktop-updates", desktop::scene_desktop_updates),
    ("app-settings", app_settings::dialog),
    ("app-settings-focus", app_settings::focused),
    ("computer-signed-in", computers::settings_signed_in),
    ("computer-not-installed", computers::settings_not_installed),
    ("computer-not-signed-in", computers::settings_not_signed_in),
    (
        "computer-update-required",
        computers::settings_update_required,
    ),
    ("conversations-runs-on", computers::composer_open),
    ("conversations-computer-offer", computers::offer),
    ("conversations-turn-waiting", computers::waiting),
    ("conversations-usage-limit", computers::usage_limit),
    ("conversations-quit", computers::quit),
    ("app-settings-all", app_settings::all),
    (
        "app-settings-login-off-in-system",
        app_settings::login_off_in_system,
    ),
    ("app-settings-no-tray", app_settings::no_tray),
    ("quit-confirm", app_settings::quit_confirm),
    ("app-settings-themes", app_settings::themes),
    ("status-bar-usage", status_bar::priced),
    ("status-bar-usage-partial", status_bar::partial),
    ("status-bar-usage-tokens", status_bar::tokens_only),
    ("status-bar-usage-hover", status_bar::hovered),
    (
        "version-mismatch-channel",
        desktop::scene_version_mismatch_channel,
    ),
    (
        "version-mismatch-server-older",
        desktop::scene_version_mismatch_server_older,
    ),
    (
        "version-mismatch-next-on-stable",
        desktop::scene_version_mismatch_next_on_stable,
    ),
    ("first-launch", desktop::scene_first_launch),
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

pub(crate) use desktop::ready_server;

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
        run: seed.run_state.map(|st| RunSummaryView {
            item_key: format!("acme/core#{}", seed.num),
            ..sample_run_summary(&format!("run-{}", seed.num), "core/implement", st)
        }),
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
        usage: status_bar::usage(1, 1, false),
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

fn scene_overview(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Overview;
}
