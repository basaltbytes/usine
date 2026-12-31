//! Unit tests for `AppState` boot stillness, attention notification batching, and click routing.

use std::path::PathBuf;

use rune::Tx;
use serde_json::json;
use usine_rune_core::api::types::{
    BoardView, DeskView, FactoryOverview, NeedView, PermissionGrant, PermissionScope, ProjectView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ServerPhase, ServerSnapshot};

use super::toasts_notify::MAX_NOTIFIED_ATTENTION_IDS;
use super::{AppState, Route, scenes};

fn sample_project(id: &str, repository: &str) -> ProjectView {
    ProjectView {
        id: Some(id.to_owned()),
        name: Some(id.to_owned()),
        repository: repository.to_owned(),
        repositories: vec![repository.to_owned()],
        status: "active".to_owned(),
        board: BoardView {
            lanes: Vec::new(),
            failures: Vec::new(),
        },
        runs: None,
        uncarded_runs: None,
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
        "approvalDecision": { "required": true, "basis": "loop", "labels": [] },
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
    state.apply_backend_event(
        BackendEvent::ServerStatusChanged(ready_snap),
        &mut tx_repeat,
    );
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
            vec![
                approval_need("need-1", "run-1", 10),
                budget_need("need-2", 11),
            ],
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
            .body("Always asks")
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
                approval_need(&format!("cap-{idx}"), &format!("run-cap-{idx}"), idx as u64)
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
            contract: None,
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
    assert_eq!(state.plugins.as_ref().map(|p| p.plugins.len()), Some(1));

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
        BackendEvent::PluginOperationsLoaded(Ok(vec![PluginOperationView {
            name: "github.poll".to_owned(),
            plugin: "github".to_owned(),
            label: "Poll now".to_owned(),
            ..PluginOperationView::default()
        }])),
        &mut tx,
    );
    assert_eq!(state.plugin_operations.len(), 1);

    state.pending_operation_confirm = Some(super::OperationCall {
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

#[test]
fn desktop_auth_connection_and_setup_backend_events_update_state_and_open_urls_once() {
    use rune::{Cx, El, Env, Runtime, col};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::{
        AuthInfoView, InstanceTokenView, SetupIdentityOutcome, SetupIdentityRefusedRepo,
    };
    use usine_rune_core::commands::{AppCommand, BrowserAuthState, SetupManifestState};
    use usine_rune_core::config::SavedConnection;
    use usine_rune_core::keychain::KeychainStatus;
    use usine_rune_core::version_gate::VersionGateState;

    fn empty_view(_: &AppState, _cx: &mut Cx<AppState>) -> El {
        col().w(320.0).h(200.0)
    }

    let state = AppState::new(PathBuf::from("/tmp/usine-1634-events"), None);
    let mut rt = Runtime::new(state, empty_view, (320.0, 200.0), Env::new(true, 1.0));
    rt.frame(0.0);

    // 1. ConnectionsUpdated updates connections, active id, keychain status, and clears
    //    `add_remote_error` only when the connections list grows.
    let local_conn = SavedConnection::local(PathBuf::from("/tmp/usine-1634-local"));
    let remote_conn = SavedConnection::remote(
        "https://usine.example.com".to_owned(),
        Some("Prod".to_owned()),
    );
    rt.state.add_remote_error = Some("Invalid origin".to_owned());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConnectionsUpdated {
                connections: vec![local_conn.clone()],
                active_connection_id: Some(local_conn.id.clone()),
                running_connection_id: Some(local_conn.id.clone()),
                keychain_status: KeychainStatus::Available,
            },
            tx,
        );
    });
    assert_eq!(rt.state.connections.len(), 1);
    assert_eq!(
        rt.state.active_connection().map(|c| c.id.as_str()),
        Some(local_conn.id.as_str())
    );
    assert_eq!(rt.state.add_remote_error, None);

    // Re-emitting without growth preserves `add_remote_error`.
    rt.state.add_remote_error = Some("Must be https://".to_owned());
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConnectionsUpdated {
                connections: vec![local_conn.clone()],
                active_connection_id: Some(local_conn.id.clone()),
                running_connection_id: Some(local_conn.id.clone()),
                keychain_status: KeychainStatus::Unavailable("locked".to_owned()),
            },
            tx,
        );
    });
    assert_eq!(
        rt.state.add_remote_error.as_deref(),
        Some("Must be https://")
    );
    assert_eq!(
        rt.state.keychain_status,
        KeychainStatus::Unavailable("locked".to_owned())
    );

    // Growing from 1 -> 2 clears `add_remote_error` and updates active connection.
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::ConnectionsUpdated {
                connections: vec![local_conn.clone(), remote_conn.clone()],
                active_connection_id: Some(remote_conn.id.clone()),
                running_connection_id: Some(remote_conn.id.clone()),
                keychain_status: KeychainStatus::Available,
            },
            tx,
        );
    });
    assert_eq!(rt.state.add_remote_error, None);
    assert_eq!(
        rt.state
            .active_connection()
            .and_then(SavedConnection::origin),
        Some("https://usine.example.com")
    );

    // 2. AuthInfoLoaded updates `auth_info` and `ui_url()`.
    assert_eq!(rt.state.ui_url(), None);
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::AuthInfoLoaded(AuthInfoView {
                github: true,
                ui_url: Some("https://ui.usine.example.com".to_owned()),
            }),
            tx,
        );
    });
    assert_eq!(rt.state.ui_url(), Some("https://ui.usine.example.com"));

    // 3. VersionGateChanged updates gate and sets `tx.instant()` only when blocking.
    let mut tx_checking = Tx::at(1.0);
    rt.state.apply_backend_event(
        BackendEvent::VersionGateChanged(VersionGateState::Checking),
        &mut tx_checking,
    );
    assert!(!tx_checking.requested().instant());
    assert_eq!(rt.state.version_gate, VersionGateState::Checking);

    let mut tx_blocked = Tx::at(1.1);
    rt.state.apply_backend_event(
        BackendEvent::VersionGateChanged(VersionGateState::Mismatched {
            server: "0.15.0".to_owned(),
            client: "0.14.0".to_owned(),
        }),
        &mut tx_blocked,
    );
    assert!(tx_blocked.requested().instant());
    assert!(rt.state.version_gate.blocks_connection());

    // 4. BrowserAuthStateChanged opens `authorize_url` once per Waiting transition,
    //    suppresses duplicate opens, and resets on Idle / Failed.
    let auth_url = "https://usine.example.com/api/auth/app/authorize?request=req-1".to_owned();
    let waiting_auth = BrowserAuthState::Waiting {
        connection_id: remote_conn.id.clone(),
        origin: "https://usine.example.com".to_owned(),
        request_id: "req-1".to_owned(),
        authorize_url: auth_url.clone(),
        enrolling_first_member: false,
        expires_at_ms: 1_900_000_000_000,
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::BrowserAuthStateChanged(waiting_auth.clone()),
            tx,
        );
    });
    assert_eq!(rt.take_url_requests(), vec![auth_url.clone()]);
    assert_eq!(
        rt.state.last_opened_auth_url.as_deref(),
        Some(auth_url.as_str())
    );
    assert_eq!(rt.state.browser_auth, waiting_auth);

    // Repeating Waiting with the same URL does NOT re-open the browser.
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::BrowserAuthStateChanged(waiting_auth.clone()),
            tx,
        );
    });
    assert!(rt.take_url_requests().is_empty());

    // Failed clears `last_opened_auth_url` so a subsequent retry opens the browser again.
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Failed {
                connection_id: remote_conn.id.clone(),
                origin: "https://usine.example.com".to_owned(),
                message: "Denied".to_owned(),
            }),
            tx,
        );
    });
    assert_eq!(rt.state.last_opened_auth_url, None);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::BrowserAuthStateChanged(waiting_auth), tx);
    });
    assert_eq!(rt.take_url_requests(), vec![auth_url]);

    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::BrowserAuthStateChanged(BrowserAuthState::Idle),
            tx,
        );
    });
    assert_eq!(rt.state.last_opened_auth_url, None);

    // 5. CurrentDeviceTokenLoaded stores and clears current device token metadata.
    let device_tok = InstanceTokenView {
        id: "tok-1".to_owned(),
        name: "usine desktop on dev".to_owned(),
        created_at: 1_700_000_000_000,
        last_used_at: Some(1_700_000_001_000),
        kind: "device".to_owned(),
        scopes: Vec::new(),
        operations: None,
        plugin_operations: Vec::new(),
        unknown_operations: None,
        expires_at: None,
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::CurrentDeviceTokenLoaded(Some(device_tok.clone())),
            tx,
        );
    });
    assert_eq!(rt.state.current_device_token, Some(device_tok));

    // 6. SetupManifestStateChanged opens `start_url` once per Waiting transition and clears
    //    `last_opened_setup_url` on non-Waiting transitions.
    let start_url = "http://127.0.0.1:17332/api/setup/manifest/start?token=abc".to_owned();
    let waiting_setup = SetupManifestState::Waiting {
        start_url: start_url.clone(),
        expires_at_ms: 1_900_000_000_000,
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::SetupManifestStateChanged(waiting_setup.clone()),
            tx,
        );
    });
    assert_eq!(rt.take_url_requests(), vec![start_url.clone()]);
    assert_eq!(
        rt.state.last_opened_setup_url.as_deref(),
        Some(start_url.as_str())
    );
    // Duplicate Waiting with same URL does NOT re-open.
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::SetupManifestStateChanged(waiting_setup.clone()),
            tx,
        );
    });
    assert!(rt.take_url_requests().is_empty());

    // Expired clears `last_opened_setup_url` so restarting opens again.
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::SetupManifestStateChanged(SetupManifestState::Expired {
                message: "Expired".to_owned(),
            }),
            tx,
        );
    });
    assert_eq!(rt.state.last_opened_setup_url, None);
    rt.update(|s, tx| {
        s.apply_backend_event(BackendEvent::SetupManifestStateChanged(waiting_setup), tx);
    });
    assert_eq!(rt.take_url_requests(), vec![start_url]);

    // 7. SetupIdentityOutcomeLoaded populates refusals and clears them on Saved.
    let refused = vec![SetupIdentityRefusedRepo {
        repository: "acme/private".to_owned(),
        message: "Missing write access".to_owned(),
    }];
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::SetupIdentityOutcomeLoaded(SetupIdentityOutcome::AccessRefused {
                repositories: refused.clone(),
            }),
            tx,
        );
    });
    assert_eq!(rt.state.setup_identity_refusal, Some(refused.clone()));
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::SetupIdentityOutcomeLoaded(SetupIdentityOutcome::Saved),
            tx,
        );
    });
    assert_eq!(rt.state.setup_identity_refusal, None);

    // 8. `reset_instance_state` clears transient instance fields (including any stale version
    //    mismatch gate from the previous target) WITHOUT wiping connections, active/running IDs,
    //    or keychain_status.
    rt.state.setup_identity_refusal = Some(refused);
    rt.state.reset_instance_state();
    assert_eq!(rt.state.auth_info, None);
    assert_eq!(rt.state.current_device_token, None);
    assert_eq!(rt.state.setup_manifest, SetupManifestState::Idle);
    assert_eq!(rt.state.setup_identity_refusal, None);
    assert_eq!(rt.state.last_opened_setup_url, None);
    assert_eq!(rt.state.connections.len(), 2);
    assert_eq!(
        rt.state.active_connection_id.as_deref(),
        Some(remote_conn.id.as_str())
    );
    assert_eq!(
        rt.state.running_connection_id.as_deref(),
        Some(remote_conn.id.as_str())
    );
    assert_eq!(rt.state.keychain_status, KeychainStatus::Available);
    assert_eq!(rt.state.version_gate, VersionGateState::Compatible);
    assert!(!rt.state.version_gate.blocks_connection());

    // 9. `handle_incoming_url` ignores blanks, buffers before `set_cmd_tx`, and dispatches once attached.
    let mut url_tx = Tx::at(2.0);
    rt.state.handle_incoming_url("   ", &mut url_tx);
    rt.state
        .handle_incoming_url("usine-desktop://auth?request=r1&code=c1", &mut url_tx);
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
    rt.state.set_cmd_tx(cmd_tx);
    assert!(matches!(
        cmd_rx.try_recv(),
        Ok(AppCommand::HandleIncomingUrl(ref u)) if u == "usine-desktop://auth?request=r1&code=c1"
    ));

    rt.state
        .handle_incoming_url("usine-desktop://setup?result=created", &mut url_tx);
    assert!(matches!(
        cmd_rx.try_recv(),
        Ok(AppCommand::HandleIncomingUrl(ref u)) if u == "usine-desktop://setup?result=created"
    ));
    assert!(cmd_rx.try_recv().is_err());
}

#[test]
fn dock_badge_shows_the_overview_need_count_and_clears_when_disconnected_or_signed_out() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-badge-test"), None);
    let mut tx = Tx::at(1.0);
    let mut server = ServerSnapshot::idle(PathBuf::from("/tmp/usine-badge-test"));
    server.phase = ServerPhase::Ready;
    state.apply_backend_event(BackendEvent::ServerStatusChanged(server), &mut tx);
    state.apply_backend_event(BackendEvent::SseConnectionChanged(true), &mut tx);
    state.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx,
    );
    assert_eq!(state.dock_badge_count(), 0);

    state.apply_backend_event(
        BackendEvent::AttentionLoaded {
            needs_you: vec![
                approval_need("need-1", "run-1", 10),
                budget_need("need-2", 11),
            ],
            dismissed_needs: vec![budget_need("need-3", 12)],
        },
        &mut tx,
    );
    assert_eq!(
        state.dock_badge_count(),
        2,
        "dismissed items must not count"
    );

    state.apply_backend_event(BackendEvent::SseConnectionChanged(false), &mut tx);
    assert_eq!(state.dock_badge_count(), 0, "a dropped connection is stale");
    state.apply_backend_event(BackendEvent::SseConnectionChanged(true), &mut tx);
    assert_eq!(state.dock_badge_count(), 2);

    state.apply_backend_event(
        BackendEvent::SignedOut {
            error: None,
            disconnected: true,
        },
        &mut tx,
    );
    assert_eq!(state.dock_badge_count(), 0);
}

/// Catches a badge that keeps its count between the server's stop and the end of live updates, and
/// one that reads already under way at a sign-out bring back.
#[test]
fn dock_badge_stays_clear_while_the_server_is_down_and_after_a_late_read_at_sign_out() {
    let dir = PathBuf::from("/tmp/usine-badge-connection-test");
    let mut state = AppState::new(dir.clone(), None);
    let mut tx = Tx::at(1.0);
    let phase = |phase| {
        let mut server = ServerSnapshot::idle(dir.clone());
        server.phase = phase;
        BackendEvent::ServerStatusChanged(server)
    };
    let connect_and_read = |state: &mut AppState, tx: &mut Tx| {
        state.apply_backend_event(BackendEvent::SseConnectionChanged(true), tx);
        let overview = BackendEvent::OverviewShellLoaded(ready_overview(Vec::new()));
        state.apply_backend_event(overview, tx);
        let attention = BackendEvent::AttentionLoaded {
            needs_you: vec![budget_need("need-1", 10)],
            dismissed_needs: Vec::new(),
        };
        state.apply_backend_event(attention, tx);
    };
    state.apply_backend_event(phase(ServerPhase::Ready), &mut tx);
    connect_and_read(&mut state, &mut tx);
    assert_eq!(state.dock_badge_count(), 1);

    state.apply_backend_event(phase(ServerPhase::Idle), &mut tx);
    assert!(state.sse_live && state.needs_you_total() == 1);
    assert_eq!(state.dock_badge_count(), 0);
    state.apply_backend_event(phase(ServerPhase::Ready), &mut tx);
    assert_eq!(state.dock_badge_count(), 1);

    // A sign-out from a local instance keeps the server and doesn't cancel the reads under way.
    let signed_out = BackendEvent::SignedOut {
        error: None,
        disconnected: true,
    };
    state.apply_backend_event(signed_out, &mut tx);
    connect_and_read(&mut state, &mut tx);
    assert!(state.sse_live && state.needs_you_total() == 1);
    assert_eq!(state.dock_badge_count(), 0);
}

/// Catches a failed approval that names the loop of a run on a plugin's item, but not the item.
#[test]
fn a_failed_approval_names_a_plugins_item() {
    let state = AppState::new(PathBuf::from("/tmp/usine-refusal-item-test"), None);
    let need = NeedView::from_raw(json!({
        "_tag": "ApprovalNeed", "id": "need-3", "runId": "run-3", "loop": "core/triage",
        "item": null,
        "source": { "key": "sentry:79", "label": "CORE-M Error: write conflict" },
    }));
    let title = "Couldn't approve CORE-M Error: write conflict";
    let expected = rune_notify::Notification::new("usine-refused-need-3", title)
        .body("The branch is gone")
        .info("kind", "run")
        .info("run_id", "run-3");
    assert_eq!(
        state.refusal_notification(&need, "The branch is gone"),
        expected
    );
}

/// Catches a failed approval that leaves out the reason or its number, one that also interrupts an
/// operator who sees the toast, one that nobody hears of, and a click that opens nothing.
#[test]
fn a_failed_approval_is_posted_only_out_of_focus_and_its_click_opens_the_entry() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-refusal-test"), None);
    let setup = scenes().iter().find(|(name, _)| *name == "overview");
    setup.expect("scene").1(&mut state);
    let (sender, _sent) = tokio::sync::mpsc::unbounded_channel();
    state.cmd_tx = Some(sender);
    let mut tx = Tx::at(1.0);
    let need = json!({
        "_tag": "ApprovalNeed", "id": "need-3", "runId": "run-3", "repository": "acme/core",
        "loop": "core/implement", "item": { "number": 42, "title": "Ship feature" },
        "can": { "approve": { "allowed": true } },
    });
    let overview = state.overview.as_mut().expect("overview");
    overview.set_attention(vec![NeedView::from_raw(need)], Vec::new());
    state.assume_menu_bar(Some(true));
    let posted = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let system = posted.clone();
    state.post_through(Box::new(move |notification| {
        system.borrow_mut().push(notification.clone());
    }));
    let mut refuse = |state: &mut AppState| {
        assert!(state.approve_need("need-3"));
        let refused = BackendEvent::RunActionFinished {
            run_id: "run-3".to_owned(),
            label: "Approve".to_owned(),
            error: Some("The branch is gone".to_owned()),
        };
        state.apply_backend_event(refused, &mut tx);
        assert!(state.has_error_toast("The branch is gone"));
        posted.take()
    };
    let expected = rune_notify::Notification::new("usine-refused-need-3", "Couldn't approve #42")
        .body("The branch is gone")
        .info("kind", "run")
        .info("run_id", "run-3")
        .info("project", "core")
        .info("repository", "acme/core")
        .info("number", "42");

    let mut focus = Tx::at(1.0);
    state.on_window_focus(true, &mut focus);
    assert_eq!(refuse(&mut state), []);
    state.on_window_focus(false, &mut focus);
    assert_eq!(refuse(&mut state), std::slice::from_ref(&expected));
    // A window that hides can keep its focus.
    state.on_window_focus(true, &mut focus);
    state.on_close_request(&mut focus);
    assert!(state.window_hidden());
    assert_eq!(refuse(&mut state), [expected]);
    // The system shows the window again without the app, as a press on the Dock icon does.
    state.on_window_visibility(false);
    state.on_window_visibility(true);
    state.on_window_focus(true, &mut focus);
    assert_eq!(refuse(&mut state), []);

    state.on_close_request(&mut focus);
    assert!(state.window_hidden());
    let info = [("kind", "run"), ("run_id", "run-3"), ("project", "core")];
    let click = rune_notify::Click {
        id: "usine-refused-need-3".to_owned(),
        info: info.map(|(k, v)| (k.to_owned(), v.to_owned())).into(),
    };
    state.handle_notification_click(click, &mut focus);
    assert!(!state.window_hidden());
    let run = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-3".to_owned(),
    };
    assert_eq!(state.route, run);
}

/// Catches a notification service that holds up the window while it starts, a notification that
/// overtakes an earlier one, and one that is lost because the system refused the one before.
#[test]
fn a_slow_notification_service_gets_every_notification_in_order_without_a_wait() {
    use std::sync::mpsc::channel;
    use std::time::Duration;
    const LIMIT: Duration = Duration::from_secs(10);
    let (start, started) = channel();
    let (service, received) = channel();
    let post = super::toasts_notify::post_in_background(move |notification| {
        started.recv_timeout(LIMIT).expect("start");
        service.send(notification.clone()).expect("test");
        false
    });
    let sent = ["first", "second"].map(|id| rune_notify::Notification::new(id, "Approve"));
    sent.iter().for_each(post);
    assert!(received.try_recv().is_err());
    for expected in sent {
        start.send(()).expect("service");
        assert_eq!(received.recv_timeout(LIMIT), Ok(expected));
    }
}

/// Catches a badge that keeps an old count when the operator turns it off, or back on.
#[test]
fn turning_the_app_badge_off_clears_it_and_turning_it_on_shows_the_current_count() {
    let mut state = AppState::new(PathBuf::from("/tmp/usine-badge-switch-test"), None);
    let mut tx = Tx::at(1.0);
    let mut server = ServerSnapshot::idle(PathBuf::from("/tmp/usine-badge-switch-test"));
    server.phase = ServerPhase::Ready;
    state.apply_backend_event(BackendEvent::ServerStatusChanged(server), &mut tx);
    state.apply_backend_event(BackendEvent::SseConnectionChanged(true), &mut tx);
    let needs = |count: u64| {
        let need = |n| budget_need(&format!("need-{n}"), n);
        BackendEvent::AttentionLoaded {
            needs_you: (1..=count).map(need).collect(),
            dismissed_needs: Vec::new(),
        }
    };
    state.apply_backend_event(
        BackendEvent::OverviewShellLoaded(ready_overview(Vec::new())),
        &mut tx,
    );
    state.apply_backend_event(needs(2), &mut tx);
    assert_eq!(state.dock_badge_count(), 2);

    state.toggle_app_badge();
    assert_eq!(state.dock_badge_count(), 0);
    state.apply_backend_event(needs(3), &mut tx);
    assert_eq!(state.dock_badge_count(), 0);

    state.toggle_app_badge();
    assert_eq!(state.dock_badge_count(), 3);
}

/// Catches a page that asks the server for what the member can't read, and Overview's statistics
/// that go on loading behind it.
#[test]
fn a_page_that_the_member_cant_access_requests_no_data() {
    let (mut rt, mut rx) = crate::ui::tests::build_scene_runtime("overview-stats");
    let state = &mut rt.state;
    state.session_loaded = true;
    state.session_permissions = vec![PermissionGrant {
        permission: "read".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    while rx.try_recv().is_ok() {}

    for blocked in [
        Route::InstanceSettings,
        Route::Agents,
        Route::Workers,
        Route::Plugins,
        Route::PluginDetail {
            name: "source-sync".to_owned(),
        },
        Route::Members,
        Route::ProjectBinding {
            project: "core".to_owned(),
            binding: "b1".to_owned(),
        },
        Route::ProjectHistory {
            project: "other".to_owned(),
        },
    ] {
        assert!(!state.can_access_route(&blocked));
        let leaving_overview = state.route == Route::Overview;
        state.navigate(blocked.clone());
        if leaving_overview {
            assert!(matches!(rx.try_recv(), Ok(AppCommand::CloseRunStatistics)));
        }
        assert!(rx.try_recv().is_err(), "{blocked:?}");
    }
}
