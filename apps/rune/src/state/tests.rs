//! Unit tests for `AppState` boot stillness, attention notification batching, and click routing.

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::path::PathBuf;

use rune::Tx;
use serde_json::json;
use usine_rune_core::api::types::{
    BoardView, DeskView, FactoryOverview, NeedView, ProjectView,
};
use usine_rune_core::commands::{BackendEvent, ServerPhase, ServerSnapshot};

use super::toasts_notify::MAX_NOTIFIED_ATTENTION_IDS;
use super::{AppState, Route};

fn sample_project(id: &str, repository: &str) -> ProjectView {
    ProjectView {
        id: Some(id.to_owned()),
        name: Some(id.to_owned()),
        repository: repository.to_owned(),
        repositories: vec![repository.to_owned()],
        status: "active".to_owned(),
        board: BoardView {
            lanes: Vec::new(),
            carded_item_keys: None,
            failures: Vec::new(),
        },
        runs: None,
        labels: None,
        preflight_findings: Vec::new(),
        can: None,
    }
}

fn ready_overview(needs: Vec<NeedView>) -> FactoryOverview {
    FactoryOverview::Ready {
        identities: Vec::new(),
        projects: vec![sample_project("core", "acme/core")],
        loops: Vec::new(),
        needs_you: needs,
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    }
}

fn approval_need(id: &str, run_id: &str, number: u64) -> NeedView {
    NeedView::from_raw(json!({
        "_tag": "ApprovalNeed",
        "id": id,
        "runId": run_id,
        "repository": "acme/core",
        "loop": "core/implement",
        "approvalReason": "Needs operator approval",
        "item": { "number": number, "title": "Ship feature" }
    }))
}

fn budget_need(id: &str, number: u64) -> NeedView {
    NeedView::from_raw(json!({
        "_tag": "CycleBudgetNeed",
        "id": id,
        "repository": "acme/core",
        "loop": "core/review",
        "itemLabel": format!("acme/core#{number}"),
        "ask": { "id": format!("ask-{id}"), "limit": 3, "repository": "acme/core", "loop": "core/review" }
    }))
}

#[test]
fn first_second_stillness_sets_tx_instant_only_on_initial_boot_hydration() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-stillness"), None);

    // 1. ServerPhase transitions Starting -> Ready: instant!
    let mut tx = Tx::at(0.1);
    let mut ready_snap = ServerSnapshot::idle(PathBuf::from("/tmp/usine-stillness"));
    ready_snap.phase = ServerPhase::Ready;
    state.apply_backend_event(
        BackendEvent::ServerStatusChanged(ready_snap.clone()),
        &mut tx,
    );
    assert!(
        tx.requested().instant(),
        "transition to ServerPhase::Ready must request tx.instant()"
    );

    // Repeated Ready snapshot does NOT snap.
    let mut tx_repeat = Tx::at(0.2);
    state.apply_backend_event(BackendEvent::ServerStatusChanged(ready_snap), &mut tx_repeat);
    assert!(
        !tx_repeat.requested().instant(),
        "steady-state ServerPhase::Ready update must not force tx.instant()"
    );

    // 2. Initial OverviewLoaded (None -> Some): instant!
    let mut tx_ov1 = Tx::at(0.3);
    state.apply_backend_event(
        BackendEvent::OverviewLoaded(ready_overview(Vec::new())),
        &mut tx_ov1,
    );
    assert!(
        tx_ov1.requested().instant(),
        "first OverviewLoaded must request tx.instant()"
    );

    // Subsequent OverviewLoaded refresh does NOT snap.
    let mut tx_ov2 = Tx::at(5.0);
    state.apply_backend_event(
        BackendEvent::OverviewLoaded(ready_overview(Vec::new())),
        &mut tx_ov2,
    );
    assert!(
        !tx_ov2.requested().instant(),
        "subsequent OverviewLoaded refresh must not request tx.instant()"
    );

    // 3. Initial DeskLoaded -> instant; second DeskLoaded -> not instant.
    let mut tx_desk1 = Tx::at(0.4);
    state.apply_backend_event(BackendEvent::DeskLoaded(DeskView::default()), &mut tx_desk1);
    assert!(tx_desk1.requested().instant());
    let mut tx_desk2 = Tx::at(5.1);
    state.apply_backend_event(BackendEvent::DeskLoaded(DeskView::default()), &mut tx_desk2);
    assert!(!tx_desk2.requested().instant());

    // 4. OverviewShellLoaded & ProjectLoaded on a fresh state -> instant; repeats -> not instant.
    let mut fresh = AppState::new(PathBuf::from("/tmp/usine-stillness-2"), None);
    let mut tx_proj1 = Tx::at(0.1);
    fresh.apply_backend_event(
        BackendEvent::ProjectLoaded(sample_project("core", "acme/core")),
        &mut tx_proj1,
    );
    assert!(tx_proj1.requested().instant());

    let mut tx_shell1 = Tx::at(0.2);
    fresh.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx_shell1,
    );
    assert!(tx_shell1.requested().instant());

    let mut tx_shell2 = Tx::at(2.0);
    fresh.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx_shell2,
    );
    assert!(!tx_shell2.requested().instant());

    let mut tx_proj2 = Tx::at(2.1);
    fresh.apply_backend_event(
        BackendEvent::ProjectLoaded(sample_project("core", "acme/core")),
        &mut tx_proj2,
    );
    assert!(!tx_proj2.requested().instant());
}

#[test]
fn attention_notifications_seed_without_spam_deduplicate_batch_and_cap_memory() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-notify-test"), None);
    let mut tx = Tx::at(1.0);

    // Shell load omits attention and must NOT mark attention_seeded.
    state.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx,
    );
    assert!(!state.attention_seeded);

    // First AttentionLoaded seeds existing needs without emitting any notifications.
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(
            vec![approval_need("need-1", "run-1", 10), budget_need("need-2", 11)],
            Vec::new(),
        );
    }
    let first_batch = state.collect_new_attention_notifications();
    assert!(
        first_batch.is_empty(),
        "initial seed must emit zero notifications"
    );
    assert!(state.attention_seeded);
    assert!(state.notified_attention_ids.contains("need-1"));
    assert!(state.notified_attention_ids.contains("need-2"));

    // Repeating the exact same needs produces zero notifications.
    assert!(state.collect_new_attention_notifications().is_empty());

    // Adding 2 new items (1 run-backed ApprovalNeed, 1 task-backed CycleBudgetNeed) emits 2 notifications.
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(
            vec![
                approval_need("need-1", "run-1", 10),
                approval_need("need-3", "run-3", 42),
                budget_need("need-4", 99),
            ],
            Vec::new(),
        );
    }
    let second_batch = state.collect_new_attention_notifications();
    assert_eq!(second_batch.len(), 2);
    assert_eq!(
        second_batch[0],
        rune_notify::Notification::new("need-3", "Approval required for core/implement")
            .body("Needs operator approval")
            .info("kind", "run")
            .info("run_id", "run-3")
            .info("project", "core")
            .info("repository", "acme/core")
            .info("number", "42")
    );
    assert_eq!(
        second_batch[1],
        rune_notify::Notification::new("need-4", "Cycle budget reached on acme/core#99")
            .body("Loop core/review hit its cycle limit (3). Reset the budget to continue.")
            .info("kind", "task")
            .info("project", "core")
            .info("repository", "acme/core")
            .info("number", "99")
    );

    // A reconnect burst of 5 new needs collapses into one summary notification.
    let burst: Vec<NeedView> = (1..=5)
        .map(|i| approval_need(&format!("burst-{i}"), &format!("run-b-{i}"), 200 + i))
        .collect();
    if let Some(ov) = state.overview.as_mut() {
        ov.set_attention(burst, Vec::new());
    }
    let summary_batch = state.collect_new_attention_notifications();
    assert_eq!(summary_batch.len(), 1);
    assert_eq!(
        summary_batch[0],
        rune_notify::Notification::new("usine-attention-summary", "5 items need attention")
            .body("Approval required for core/implement and 4 more")
            .info("kind", "summary")
    );
    // All 5 burst IDs are now recorded, so refreshing again produces zero notifications.
    assert!(state.collect_new_attention_notifications().is_empty());

    // Memory stays bounded at MAX_NOTIFIED_ATTENTION_IDS (512).
    for round in 0..60 {
        let chunk: Vec<NeedView> = (0..10)
            .map(|j| {
                let idx = round * 10 + j;
                approval_need(
                    &format!("cap-{idx}"),
                    &format!("run-cap-{idx}"),
                    idx as u64,
                )
            })
            .collect();
        if let Some(ov) = state.overview.as_mut() {
            ov.set_attention(chunk, Vec::new());
        }
        let _ = state.collect_new_attention_notifications();
        assert!(
            state.notified_attention_ids.len() <= MAX_NOTIFIED_ATTENTION_IDS,
            "notified_attention_ids must stay bounded <= {MAX_NOTIFIED_ATTENTION_IDS}, got {}",
            state.notified_attention_ids.len()
        );
    }
}

#[test]
fn notification_click_routes_to_run_task_or_overview_with_instant_tx() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-click-test"), None);
    let mut boot_tx = Tx::at(0.5);
    state.apply_backend_event(
        BackendEvent::OverviewLoaded(ready_overview(Vec::new())),
        &mut boot_tx,
    );

    // 1. Run click -> Route::RunDetail
    let mut tx_run = Tx::at(10.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "need-3".to_owned(),
            info: vec![
                ("kind".to_owned(), "run".to_owned()),
                ("project".to_owned(), "core".to_owned()),
                ("run_id".to_owned(), "run-142".to_owned()),
            ],
        },
        &mut tx_run,
    );
    assert!(tx_run.requested().instant());
    assert_eq!(
        state.route,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-142".to_owned(),
        }
    );

    // 2. Task click without explicit repository resolves repository from project_by_id
    let mut tx_task = Tx::at(11.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "need-4".to_owned(),
            info: vec![
                ("kind".to_owned(), "task".to_owned()),
                ("project".to_owned(), "core".to_owned()),
                ("number".to_owned(), "139".to_owned()),
            ],
        },
        &mut tx_task,
    );
    assert!(tx_task.requested().instant());
    assert_eq!(
        state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 139,
        }
    );

    // 3. Summary click -> Route::Overview
    let mut tx_summary = Tx::at(12.0);
    state.handle_notification_click(
        rune_notify::Click {
            id: "usine-attention-summary".to_owned(),
            info: vec![("kind".to_owned(), "summary".to_owned())],
        },
        &mut tx_summary,
    );
    assert!(tx_summary.requested().instant());
    assert_eq!(state.route, Route::Overview);
}

#[test]
fn contract_backend_events_update_versions_plugins_operations_and_reset_clears_them() {
    use usine_rune_core::api::types::{
        ApiVersions, PluginOperationView, PluginPreflightView, PluginView, PluginsView,
    };

    let mut state = AppState::new(PathBuf::from("/tmp/usine-contract-events"), None);
    let mut tx = Tx::at(1.0);

    state.plugins_loading = true;
    state.plugin_preflight_busy.insert("github".to_owned());

    state.apply_backend_event(
        BackendEvent::VersionsLoaded(ApiVersions {
            release: "0.10.0".to_owned(),
            api: "2".to_owned(),
            major: Some(2),
            revision: Some(5),
            minimum_client_revision: Some(4),
        }),
        &mut tx,
    );
    assert_eq!(
        state.server_versions.as_ref().map(|v| v.release.as_str()),
        Some("0.10.0")
    );

    state.apply_backend_event(
        BackendEvent::PluginsLoaded(Ok(PluginsView {
            plugins: vec![PluginView {
                name: "github".to_owned(),
                bundled: true,
                running: true,
                ..PluginView::default()
            }],
            ..PluginsView::default()
        })),
        &mut tx,
    );
    assert!(!state.plugins_loading);
    assert!(state.plugins_error.is_none());
    assert_eq!(
        state.plugins.as_ref().map(|p| p.plugins.len()),
        Some(1)
    );

    state.apply_backend_event(
        BackendEvent::PluginPreflightLoaded {
            name: "github".to_owned(),
            result: Ok(Some(PluginPreflightView {
                plugin: "github".to_owned(),
                outcome: "passed".to_owned(),
                findings: Vec::new(),
                at: "2026-12-10T18:00:00Z".to_owned(),
            })),
        },
        &mut tx,
    );
    assert!(!state.plugin_preflight_busy.contains("github"));
    assert_eq!(
        state
            .plugins
            .as_ref()
            .and_then(|p| p.plugins.first())
            .and_then(|p| p.preflight.as_ref())
            .map(|pf| pf.outcome.as_str()),
        Some("passed")
    );

    state.apply_backend_event(
        BackendEvent::PluginOperationsLoaded(vec![PluginOperationView {
            name: "github.poll".to_owned(),
            plugin: "github".to_owned(),
            label: "Poll now".to_owned(),
            ..PluginOperationView::default()
        }]),
        &mut tx,
    );
    assert_eq!(state.plugin_operations.len(), 1);

    state.pending_operation_confirm = Some(super::PendingOperationConfirm {
        label: "Poll now".to_owned(),
        operation: "github.poll".to_owned(),
        parameters: serde_json::Map::new(),
        repository: None,
    });

    state.reset_instance_state();
    assert!(state.server_versions.is_none());
    assert!(state.plugins.is_none());
    assert!(!state.plugins_loading);
    assert!(state.plugins_error.is_none());
    assert!(state.plugin_preflight_busy.is_empty());
    assert!(state.plugin_operations.is_empty());
    assert!(state.pending_operation_confirm.is_none());
}
