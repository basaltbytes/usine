//! Deterministic headless UI scenes (part 1): registry, shared fixtures, boot, overview.

mod app_settings;
mod attention;
mod board;
pub(crate) mod computers;
mod controls;
mod desktop;
pub(crate) mod detail;
mod factory;
mod full;
mod menus;
pub(crate) mod message;
mod opened;
mod permissions;
pub(crate) mod plugins;
mod reads;
pub(crate) mod review;
mod row_menus;
mod run;
mod setup;
mod sidebar;
mod status_bar;
mod tabs;

use serde_json::json;
use usine_rune_core::api::types::{
    AgentBrain, AttemptSummaryView, BoardItemLink, BoardLaneView, BrainOptionView, Can,
    CurrentCallView, CycleBudgetAskView, DeskView, FactoryOverview, LastOutcomeView, LoopView,
    PollStatusView, PreflightCheckView, ResumeCommandView, RunningAttemptView, StallReasonView,
    StalledItemView, WorkerDeskView, WorkerSlots,
};

use self::detail::{
    scene_conversation_context_high, scene_conversation_context_low, scene_conversation_restarted,
    scene_conversation_turn_failed, scene_conversation_waiting_computer, scene_conversations,
    scene_loops, scene_loops_drawer, scene_loops_label_edit, scene_loops_list,
    scene_notification_tray, scene_run, scene_run_drawer, scene_run_tools, scene_setup, scene_task,
    scene_task_files, scene_task_palette, scene_task_walkthrough, scene_walkthrough_tables,
};
use self::factory::Moment;
use self::full::{
    scene_access, scene_agent_detail, scene_agents, scene_history, scene_instance_settings,
    scene_instance_settings_upgrading, scene_members, scene_overview_stats, scene_plugins,
    scene_project_access, scene_project_settings, scene_tokens, scene_worker_detail, scene_workers,
};
use crate::state::AppState;

type SceneEntry = (&'static str, fn(&mut AppState));

/// The fixed time of the scenes about the runs of 8 December: `2026-12-08T21:46:00Z`.
const RUNS_NOW_MS: i64 = 1_796_766_360_000;

static SCENES: &[SceneEntry] = &[
    ("boot", desktop::scene_boot),
    ("boot-error", desktop::scene_boot_error),
    ("boot-reconnecting", desktop::scene_boot_reconnecting),
    ("controls", controls::page),
    ("overview", attention::overview),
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
    ("need-kinds", attention::need_kinds),
    ("cycle-budgets", attention::cycle_budgets),
    ("need-approvals", attention::need_approvals),
    (
        "overview-approval-plugin-item",
        attention::approval_plugin_item,
    ),
    (
        "overview-running-plugin-item",
        attention::running_plugin_item,
    ),
    ("discard-leftovers", attention::discard_leftovers),
    ("no-project-access", permissions::no_project_access),
    ("board", reads::board),
    ("board-empty", reads::board_empty),
    ("board-opened-by-run", opened::board),
    ("board-menu-runs", menus::board_runs),
    ("board-menu-lanes", menus::board_lanes),
    ("board-menu-read-only", permissions::board_menu),
    ("board-row-menu", row_menus::board_card),
    ("board-uncarded-menu", row_menus::board_uncarded),
    ("board-not-found", reads::board_missing),
    ("board-error", reads::board_failed),
    ("task-not-found", reads::task_missing),
    ("task-refresh-failed", reads::task_refresh_failed),
    ("task-merge-check-failed", reads::merge_check_failed),
    ("task-merge-refused-run", reads::merge_refused_by_run),
    ("task-merge-refused", reads::merge_refused_by_method),
    ("task-read-only", permissions::task),
    ("description-failed", reads::description_failed),
    ("setup-banner", reads::setup_banner),
    ("run-drawer", scene_run_drawer),
    ("run-drawer-loading", reads::run_drawer_loading),
    ("notification-tray", scene_notification_tray),
    ("tasks", reads::tasks),
    ("tasks-empty", reads::tasks_empty),
    ("tasks-opened-by-run", opened::tasks),
    ("tasks-row-menu", row_menus::tasks),
    ("task", scene_task),
    ("task-menu-lanes", menus::task_lanes),
    ("task-menu-run", menus::task_run),
    ("task-row-menu", row_menus::task_history),
    ("task-from-card", reads::task_from_card),
    ("task-failed", reads::task_failed),
    ("task-loading", reads::task_loading),
    ("task-results-loading", detail::scene_task_results_loading),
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
    ("task-walkthrough-picker", menus::task_walkthroughs),
    ("walkthrough-tables", scene_walkthrough_tables),
    ("run", scene_run),
    ("run-pending", |s| run::waiting(s, "Pending", |_| {})),
    ("run-approval", |s| {
        run::waiting(s, "Waiting", |d| d.run.can.approve = Can::allowed())
    }),
    ("run-header-running", |s| factory::page(s, Moment::Running)),
    ("run-header-second-attempt", |s| {
        factory::page(s, Moment::SecondAttempt)
    }),
    ("run-header-approval", |s| {
        factory::page(s, Moment::Approval)
    }),
    ("run-header-ci", |s| factory::page(s, Moment::AwaitingCi)),
    ("run-header-reconnecting", |s| {
        factory::page(s, Moment::Reconnecting)
    }),
    ("run-header-failed", |s| factory::page(s, Moment::Failed)),
    ("run-header-succeeded", |s| {
        factory::page(s, Moment::Succeeded)
    }),
    ("run-header-canceled", |s| {
        factory::page(s, Moment::Canceled)
    }),
    ("run-header-scheduled", |s| {
        factory::page(s, Moment::Scheduled)
    }),
    ("run-header-review", |s| factory::page(s, Moment::Review)),
    ("run-header-long", |s| factory::long(s, Moment::Failed)),
    ("run-header-menu", factory::menu),
    ("run-header-menu-confirm", factory::confirm),
    ("run-header-card", factory::card),
    ("run-drawer-header-running", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Running))
    }),
    ("run-drawer-header-second-attempt", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::SecondAttempt))
    }),
    ("run-drawer-header-approval", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Approval))
    }),
    ("run-drawer-header-ci", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::AwaitingCi))
    }),
    ("run-drawer-header-reconnecting", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Reconnecting))
    }),
    ("run-drawer-header-failed", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Failed))
    }),
    ("run-drawer-header-succeeded", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Succeeded))
    }),
    ("run-drawer-header-canceled", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Canceled))
    }),
    ("run-drawer-header-scheduled", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Scheduled))
    }),
    ("run-drawer-header-review", |s| {
        factory::drawer(s, |s| factory::page(s, Moment::Review))
    }),
    ("run-drawer-header-long", |s| {
        factory::drawer(s, |s| factory::long(s, Moment::Failed))
    }),
    ("run-drawer-header-menu", |s| {
        factory::drawer(s, factory::menu)
    }),
    ("run-drawer-header-menu-confirm", |s| {
        factory::drawer(s, factory::confirm)
    }),
    ("sidebar-running-runs", factory::runs),
    ("sidebar-running-attention", factory::attention),
    ("sidebar-running-projects", factory::projects),
    ("sidebar-running-card", factory::hover),
    ("sidebar-running-card-approval", factory::approval),
    ("sidebar-running-card-failed", factory::failed),
    ("sidebar-running-card-budget", factory::budget),
    ("sidebar-running-card-scheduled", factory::no_harness),
    ("run-menu", menus::run_actions),
    ("run-queued", |s| run::waiting(s, "Queued", |_| {})),
    ("run-awaiting-ci", |s| run::ended(s, "AwaitingCi")),
    ("run-handed-off", run::handed_off),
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
    ("run-reattaching", run::reattaching),
    ("run-upgrade", run::upgrade),
    ("run-reconnecting", run::reconnecting),
    ("run-resumed", run::resumed),
    ("run-capacity", |s| run::capacity(s, false)),
    ("run-capacity-probe", |s| run::capacity(s, true)),
    ("run-without-intervene", permissions::run_without_intervene),
    ("run-access-denied", permissions::run_access_denied),
    ("run-token-read", |s| run::token(s, "read")),
    ("run-token-write", |s| run::token(s, "write")),
    ("run-message-working", |s| {
        message::show(s, message::Session::Working, "")
    }),
    ("run-message-typing", |s| {
        message::show(
            s,
            message::Session::Working,
            "Also check a run that waits for CI.",
        )
    }),
    ("run-message-sent", message::sent),
    ("run-message-pausing", |s| {
        message::show(s, message::Session::Pausing, "")
    }),
    ("run-message-paused", |s| {
        message::show(s, message::Session::Paused, "")
    }),
    ("run-message-paused-typing", |s| {
        message::show(
            s,
            message::Session::Paused,
            "Skip the snapshot tests and finish the review.",
        )
    }),
    ("run-message-answered", |s| {
        message::show(s, message::Session::Answered, "")
    }),
    ("run-message-finished", message::finished),
    ("run-message-drawer", |s| {
        message::in_drawer(s, message::Session::Working)
    }),
    ("run-message-drawer-paused", |s| {
        message::in_drawer(s, message::Session::Paused)
    }),
    ("run-resume-running", |s| run::resume_details(s, false)),
    ("run-resume-ended", |s| run::resume_details(s, true)),
    ("run-trigger", run::trigger),
    ("run-tools", scene_run_tools),
    ("run-long-output", |s| run::long_output(s, false)),
    ("run-long-output-expanded", |s| run::long_output(s, true)),
    ("run-ansi-output", run::ansi_output),
    ("loops", scene_loops),
    ("loops-drawer", scene_loops_drawer),
    ("loops-read-only", detail::scene_loops_read_only),
    (
        "loops-drawer-read-only",
        detail::scene_loops_drawer_read_only,
    ),
    ("loops-menu", detail::scene_loops_menu),
    ("loops-source", detail::scene_loops_source),
    ("loops-label-edit", scene_loops_label_edit),
    ("loops-list", scene_loops_list),
    ("loops-plugin", detail::scene_loops_plugin),
    (
        "loops-flow-opened-issue",
        detail::scene_loops_flow_opened_issue,
    ),
    ("loops-flow-sources", detail::scene_loops_flow_sources),
    (
        "loops-drawer-opened-issue",
        detail::scene_loops_drawer_opened_issue,
    ),
    ("loops-plugin-only", detail::scene_loops_plugin_only),
    ("conversations", scene_conversations),
    ("conversations-chip-menu", row_menus::chip),
    ("conversations-context-low", scene_conversation_context_low),
    (
        "conversations-context-high",
        scene_conversation_context_high,
    ),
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
    ("sidebar-mixed-runs", sidebar::mixed_runs),
    ("sidebar-projects-folded", sidebar::projects_folded),
    ("sidebar-six-projects", sidebar::six_projects),
    ("sidebar-instance-folded", sidebar::instance_folded),
    ("sidebar-run-without-project", sidebar::run_without_project),
    ("sidebar-arranged", sidebar::arranged),
    ("sidebar-account-menu", sidebar::account_menu),
    ("sidebar-conversation-menu", sidebar::conversation_menu),
    ("sidebar-page-menu", row_menus::sidebar_page),
    ("sidebar-project-menu", row_menus::sidebar_project),
    ("sidebar-agents-menu", row_menus::sidebar_agents),
    ("sidebar-run-menu", row_menus::sidebar_run),
    ("sidebar-conversation-hover", sidebar::conversation_hover),
    (
        "sidebar-conversations-filtered",
        sidebar::conversations_filtered,
    ),
    ("tabs", tabs::tabs),
    ("tabs-one", tabs::one),
    ("tabs-hover", tabs::hover),
    ("tabs-many", tabs::many),
    ("tabs-list", tabs::list),
    ("tabs-temporary", tabs::temporary),
    ("tabs-pinned", tabs::pinned),
    ("tabs-recent", tabs::recent),
    ("tabs-menu", tabs::menu),
    ("tabs-unsaved", tabs::unsaved),
    ("tabs-breadcrumbs", tabs::breadcrumbs),
    ("breadcrumb-menu", row_menus::breadcrumb),
    ("tabs-breadcrumbs-narrow", tabs::breadcrumbs_narrow),
    ("inbox-hover", sidebar::inbox_hover),
    ("inbox-menu", sidebar::inbox_menu),
    ("inbox-filtered", sidebar::inbox_filtered),
    ("setup", scene_setup),
    ("setup-supervisor-ready", setup::supervisor_ready),
    ("setup-supervisor-not-ready", setup::supervisor_not_ready),
    ("setup-workflows-withheld", setup::workflows_withheld),
    ("setup-personal-unavailable", setup::personal_unavailable),
    ("setup-access-problems", setup::access_problems),
    ("setup-no-owner", setup::no_owner),
    ("setup-organization", setup::organization),
    ("setup-user", setup::user),
    ("setup-unknown-owner", setup::unknown_owner),
    ("setup-missing-owner", setup::missing_owner),
    ("setup-several-owners", setup::several_owners),
    ("overview-stats", scene_overview_stats),
    ("overview-running-menu", row_menus::overview_running),
    ("overview-recent-menu", row_menus::overview_recent),
    ("cancel-run", row_menus::cancel_run),
    ("project-settings", scene_project_settings),
    (
        "project-settings-add-label",
        full::selects::project_add_label,
    ),
    ("agents", scene_agents),
    ("agent-detail", scene_agent_detail),
    ("agent-detail-unsaved", full::scene_agent_unsaved),
    ("agent-detail-effort", full::scene_agent_effort),
    ("agent-detail-efforts", full::scene_agent_efforts),
    ("agent-detail-models", full::selects::agent_models),
    (
        "agent-detail-default-effort",
        full::scene_agent_default_effort,
    ),
    (
        "agent-detail-unlisted-model",
        full::scene_agent_unlisted_model,
    ),
    ("agent-model-warning", full::scene_agent_model_warning),
    ("editor-9", |s| full::scene_source(s, 9)),
    ("editor-99", |s| full::scene_source(s, 99)),
    ("editor-1000", |s| full::scene_source(s, 1000)),
    ("editor-file-error", full::scene_file_error),
    ("editor-changed-by", full::scene_changed_by),
    ("workers", scene_workers),
    ("worker-detail", scene_worker_detail),
    ("worker-run-menu", row_menus::worker),
    ("plugins", scene_plugins),
    ("instance-settings", scene_instance_settings),
    ("instance-settings-tab-hover", full::selects::tab_hover),
    ("instance-settings-tab-focus", full::selects::tab_focus),
    (
        "instance-settings-upgrading",
        scene_instance_settings_upgrading,
    ),
    (
        "instance-settings-upgrade-unsupported",
        full::scene_instance_settings_upgrade_unsupported,
    ),
    ("access", scene_access),
    ("project-access", scene_project_access),
    ("history", scene_history),
    ("history-read-only", full::scene_history_read_only),
    ("members", scene_members),
    ("tokens", scene_tokens),
    (
        "tokens-operations-unread",
        full::scene_tokens_operations_unread,
    ),
    ("connections", desktop::scene_connections),
    ("browser-sign-in", desktop::scene_browser_sign_in),
    ("version-mismatch", desktop::scene_version_mismatch),
    ("desktop-updates", desktop::scene_desktop_updates),
    (
        "desktop-updates-pre-release",
        desktop::scene_desktop_updates_pre_release,
    ),
    ("update-held-badge", desktop::scene_update_held_badge),
    (
        "settings-updates-held",
        desktop::scene_settings_updates_held,
    ),
    ("app-settings", app_settings::page),
    ("app-settings-focus", app_settings::focused),
    ("app-settings-experimental", app_settings::experimental),
    ("computer-signed-in", computers::settings_signed_in),
    ("computer-not-installed", computers::settings_not_installed),
    ("computer-not-signed-in", computers::settings_not_signed_in),
    (
        "computer-update-required",
        computers::settings_update_required,
    ),
    ("conversations-runs-on", computers::composer_open),
    ("conversations-effort", computers::effort_open),
    ("conversations-model", computers::model_open),
    ("conversations-checking-agents", computers::checking_agents),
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
    ("quit-waits", app_settings::quit_waits),
    ("quit-waits-no-step", app_settings::quit_waits_no_step),
    ("app-settings-themes", app_settings::themes),
    ("app-settings-sign-in", app_settings::before_sign_in),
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
    ("version-gate-upgrade", desktop::scene_version_gate_upgrade),
    (
        "version-gate-upgrade-confirm",
        desktop::scene_version_gate_upgrade_confirm,
    ),
    (
        "version-gate-upgrading",
        desktop::scene_version_gate_upgrading,
    ),
    (
        "version-gate-no-sign-in",
        desktop::scene_version_gate_no_sign_in,
    ),
    ("first-launch", desktop::scene_first_launch),
    ("status-bar-script", plugins::status_bar),
    ("status-bar-script-hover", plugins::status_bar_hover),
    ("status-bar-script-error", plugins::status_bar_error),
    ("status-bar-script-many", plugins::status_bar_many),
    (
        "status-bar-long-instance",
        plugins::status_bar_long_instance,
    ),
    ("overview-plugin-card", plugins::card),
    ("overview-plugin-card-hover", plugins::card_hover),
    ("overview-plugin-card-error", plugins::card_error),
    ("overview-plugin-card-loading", plugins::card_loading),
    ("overview-script-request", plugins::card_request),
    ("sidebar-plugin-section", plugins::section),
    ("sidebar-plugin-section-folded", plugins::section_folded),
    ("agent-plugin-section", plugins::agent_section),
    ("agent-plugin-section-error", plugins::agent_section_error),
    ("worker-plugin-section", plugins::worker_section),
    ("plugin-page", plugins::page),
    ("plugin-page-loading", plugins::page_loading),
    ("plugin-page-error", plugins::page_error),
    ("plugin-page-missing", plugins::page_missing),
    ("plugin-page-palette", plugins::page_palette),
    ("plugin-nodes", plugins::nodes),
    ("desktop-plugins", plugins::dialog),
    ("desktop-plugins-detail", plugins::dialog_detail),
    ("desktop-plugins-detail-error", plugins::dialog_detail_error),
    (
        "desktop-plugins-detail-requests",
        plugins::dialog_detail_requests,
    ),
    (
        "desktop-plugins-detail-used-key",
        plugins::dialog_detail_used_key,
    ),
    ("desktop-plugins-empty", plugins::dialog_empty),
    ("new-desktop-plugin", plugins::new_plugin),
    ("new-desktop-plugin-exists", plugins::new_plugin_exists),
    ("account-menu-plugins", plugins::account_menu),
];

/// The catalog that ships with the server, and `primary-harness`, whose models it doesn't list.
pub(crate) fn model_catalog() -> usine_rune_core::api::types::ModelCatalog {
    let read = |text| serde_json::from_str::<serde_json::Value>(text);
    let mut catalog = read(include_str!(
        "../../../../packages/core/src/agent/model-catalog.json"
    ))
    .unwrap_or_default();
    catalog["primary-harness"] = serde_json::json!({
        "options": catalog["claude"]["options"],
        "models": [],
    });
    serde_json::from_value(catalog).unwrap_or_default()
}

/// Returns the deterministic headless scenes for `--scene` / `--snap` and tests.
pub fn scenes() -> &'static [SceneEntry] {
    SCENES
}

pub(crate) fn demo_brain() -> AgentBrain {
    AgentBrain {
        harness: "default".to_owned(),
        model: "primary-model".to_owned(),
        options: vec![BrainOptionView::effort("medium", "Medium")],
    }
}

#[cfg(test)]
pub(crate) use attention::removed_worker;
pub(crate) use desktop::ready_server;
pub(crate) use run::sample_run_summary;

pub(crate) fn seed_ready_base(state: &mut AppState) {
    state.mark_scene_fixture();
    let project = board::sample_project();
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
        needs_you: attention::sample_needs(),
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
                reattached_line: None,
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
            source: None,
            last_activity_at: Some("2026-12-08T21:45:40Z".to_owned()),
            current_call: Some(CurrentCallView {
                tool: "read".to_owned(),
                input: json!({ "path": "apps/rune/src/state/run/actions.rs" }),
            }),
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
            action: Some(attention::reset_budget()),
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
                command: "agent-cli --resume".to_owned(),
                home_variable: None,
                gateway: false,
            }),
            own_tools: Some("read-only".to_owned()),
        }],
        supervisor_harnesses: vec!["default".to_owned()],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };
}
