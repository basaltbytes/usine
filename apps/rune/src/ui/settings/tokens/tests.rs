use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, TextEdit, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    ConfigProjectView, ConfigurationView, InstanceTokenView, PermissionGrant, PermissionScope,
    PluginOperationView, TokenOperationsUpdate,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ServerPhase};

use super::{
    build_create_token_request, build_set_token_scopes_request, parse_expiry_millis,
    parse_operations_list, view,
};
use crate::state::{AppState, Route, TokenOperationsEditMode};
use crate::ui::tests::traced;
use crate::ui::tests_design::is_disabled;

fn collect_texts(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

fn host_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
    let mut overlays = Vec::new();
    col()
        .w(1040.0)
        .h(1400.0)
        .child(view(state, &state.theme, &mut overlays))
}

const LOCKED: &str = "The database is locked";

/// The page of a ready instance with one token, before the first read of the operations.
fn unread_operations_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-unread"), Some(tx));
    state.route = Route::Tokens;
    state.server.phase = ServerPhase::Ready;
    state.tokens_ui.tokens = vec![InstanceTokenView {
        id: "tok-1".to_owned(),
        name: "CI runner".to_owned(),
        created_at: 1_795_000_000_000,
        last_used_at: None,
        kind: "device".to_owned(),
        scopes: Vec::new(),
        operations: None,
        plugin_operations: vec!["source.poll".to_owned()],
        unknown_operations: None,
        expires_at: None,
    }];
    let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    (rt, rx)
}

fn apply(rt: &mut Runtime<AppState>, event: BackendEvent) {
    rt.update(|s, tx| s.apply_backend_event(event, tx));
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

/// Answers a read of the operations: with `source.poll`, or with an error.
fn answer(rt: &mut Runtime<AppState>, result: Result<(), &str>) {
    let operation = PluginOperationView {
        name: "source.poll".to_owned(),
        label: "Poll source now".to_owned(),
        ..PluginOperationView::default()
    };
    let result = result.map(|()| vec![operation]).map_err(str::to_owned);
    apply(rt, BackendEvent::PluginOperationsLoaded(result));
}

fn shows(rt: &Runtime<AppState>, words: &str) -> bool {
    collect_texts(rt).iter().any(|text| text.contains(words))
}

/// The forms that show the error of the read, by the prefix of their keys.
const FORMS: [&str; 2] = ["create", "edit-tok-1"];

/// Presses **Try again** in `form`, and counts the reads of the operations that it starts.
fn reads_after_retry(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    form: &str,
) -> usize {
    while rx.try_recv().is_ok() {}
    rt.click(&format!("{form}-plugin-ops-retry"));
    rt.frame(1.0 / 60.0);
    std::iter::from_fn(|| rx.try_recv().ok())
        .filter(|command| matches!(command, AppCommand::LoadPluginOperations))
        .count()
}

/// Whether **Try again** is disabled, in each of `FORMS`.
fn retries_disabled(rt: &Runtime<AppState>) -> [bool; 2] {
    FORMS.map(|form| is_disabled(rt, &format!("{form}-plugin-ops-retry")))
}

#[test]
fn token_request_and_three_state_scope_updates_serialize_strictly() {
    assert_eq!(parse_expiry_millis("  ").expect("empty"), None);
    assert!(
        parse_expiry_millis("2027-01-01")
            .expect("iso date")
            .is_some()
    );
    assert!(
        parse_expiry_millis("2027-01-01T12:30:00Z")
            .expect("rfc3339")
            .is_some()
    );
    assert!(parse_expiry_millis("not-a-date").is_err());

    assert_eq!(
        parse_operations_list("operator.overview, operator.approve  operator.overview"),
        vec![
            "operator.overview".to_owned(),
            "operator.approve".to_owned()
        ]
    );

    let grant = PermissionGrant {
        permission: "operate".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    };

    let minimal = build_create_token_request("cli", std::slice::from_ref(&grant), "", &[], "")
        .expect("minimal create");
    assert_eq!(
        serde_json::to_value(&minimal).expect("json"),
        json!({
            "name": "cli",
            "scopes": [{
                "permission": "operate",
                "scope": { "_tag": "Project", "project": "core" }
            }]
        })
    );

    // 3-state SetTokenScopesRequest: Keep, Clear, Replace.
    let keep = build_set_token_scopes_request(
        std::slice::from_ref(&grant),
        "operator.overview",
        TokenOperationsEditMode::Keep,
        &[],
        &[],
    );
    assert_eq!(keep.operations, TokenOperationsUpdate::Keep);
    assert!(
        !serde_json::to_string(&keep)
            .expect("keep")
            .contains("operations")
    );

    let clear = build_set_token_scopes_request(
        std::slice::from_ref(&grant),
        "operator.overview",
        TokenOperationsEditMode::Clear,
        &[],
        &[],
    );
    assert_eq!(clear.operations, TokenOperationsUpdate::Clear);
    assert_eq!(
        serde_json::to_value(&clear)
            .expect("clear")
            .get("operations"),
        Some(&serde_json::Value::Null)
    );

    let replace = build_set_token_scopes_request(
        std::slice::from_ref(&grant),
        "operator.approve, operator.retry",
        TokenOperationsEditMode::Replace,
        &[],
        &[],
    );
    assert_eq!(
        replace.operations,
        TokenOperationsUpdate::Replace(vec![
            "operator.approve".to_owned(),
            "operator.retry".to_owned(),
        ])
    );
}

#[test]
fn tokens_view_renders_secret_banner_edits_scopes_and_revokes() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-test"), Some(tx));
    state.route = Route::Tokens;
    state.deterministic_now_ms = Some(1_765_360_800_000);
    state.configuration = Some(ConfigurationView {
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            ..ConfigProjectView::default()
        }],
        ..ConfigurationView::default()
    });
    state.tokens_ui.created_secret = Some("usine_tok_secret_once_999".to_owned());
    state.tokens_ui.tokens = vec![
        InstanceTokenView {
            id: "tok-1".to_owned(),
            name: "workstation".to_owned(),
            created_at: 1_700_000_000_000,
            last_used_at: Some(1_765_000_000_000),
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "read".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            operations: Some(vec!["operator.overview".to_owned()]),
            plugin_operations: Vec::new(),
            unknown_operations: Some(vec!["legacy.op".to_owned()]),
            expires_at: Some(1_900_000_000_000),
        },
        InstanceTokenView {
            id: "sess-1".to_owned(),
            name: "Firefox on macOS".to_owned(),
            created_at: 1_700_000_000_000,
            last_used_at: None,
            kind: "session".to_owned(),
            scopes: Vec::new(),
            operations: None,
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        },
    ];

    let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("usine_tok_secret_once_999"))
    );
    assert!(texts.iter().any(|t| t.contains("Device token")));
    assert!(texts.iter().any(|t| t.contains("Browser session")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Access follows your role bindings"))
    );
    assert!(texts.iter().any(|t| t.contains("Unknown operations")));
    assert!(texts.iter().any(|t| t.contains("legacy.op")));
    assert!(rt.find("token-edit-btn-tok-1").is_some());
    assert!(rt.find("token-edit-btn-sess-1").is_none());

    // Dismiss created secret banner.
    rt.click("tokens-created-secret-dismiss");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.tokens_ui.created_secret, None);

    // Open inline editor for device token, toggle Remove ceiling, and save.
    rt.click("token-edit-btn-tok-1");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.tokens_ui.editing_id.as_deref(), Some("tok-1"));

    rt.click("token-edit-ops-mode-tok-1/segment1");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.tokens_ui.edit_operations_mode,
        TokenOperationsEditMode::Clear
    );

    rt.click("token-edit-save-tok-1");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected UpdateTokenScopes") {
        AppCommand::UpdateTokenScopes { id, request } => {
            assert_eq!(id, "tok-1");
            assert_eq!(request.operations, TokenOperationsUpdate::Clear);
        }
        _ => panic!("expected UpdateTokenScopes"),
    }

    // Two-step revoke browser session.
    rt.click("token-revoke-sess-1-arm");
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.tokens_ui.confirm_revoke.as_deref(), Some("sess-1"));

    rt.click("token-revoke-sess-1-confirm");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected RevokeToken") {
        AppCommand::RevokeToken { id } => assert_eq!(id, "sess-1"),
        _ => panic!("expected RevokeToken"),
    }

    // Create a new token via scope matrix + Create button.
    rt.state.tokens_ui.create_name = TextEdit::new("deploy-bot");
    rt.state.tokens_ui.create_operations = TextEdit::new("operator.approve");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("create-scope-core-operate");
    rt.frame(1.0 / 60.0);
    rt.click("tokens-create-submit");
    rt.frame(1.0 / 60.0);

    match rx.try_recv().expect("expected CreateToken") {
        AppCommand::CreateToken(req) => {
            assert_eq!(req.name, "deploy-bot");
            assert_eq!(req.operations, Some(vec!["operator.approve".to_owned()]));
            assert_eq!(req.expires_at, None);
            assert_eq!(req.scopes.len(), 1);
        }
        _ => panic!("expected CreateToken"),
    }
}

#[test]
fn tokens_non_admin_uses_own_grants_and_renders_403_callout() {
    let (tx, _rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-non-admin"), Some(tx));
    state.route = Route::Tokens;
    state.session_loaded = true;
    state.session_permissions = vec![PermissionGrant {
        permission: "operate".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    state.tokens_ui.error = Some("HTTP 403 Forbidden".to_owned());
    state.tokens_ui.create_expires = TextEdit::new("not-valid-iso");

    let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(rt.find("create-own-grants").is_some());
    assert!(rt.find("create-scope-admin").is_none());
    assert!(rt.find("tokens-forbidden-error").is_some());
    assert!(texts.iter().any(|t| t.contains("Operate · core")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Enter an ISO date (YYYY-MM-DD)"))
    );
}

#[test]
fn tokens_replace_operations_mode_persists_across_blur_and_scope_toggles() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-replace-test"), Some(tx));
    state.route = Route::Tokens;
    state.deterministic_now_ms = Some(1_765_360_800_000);
    state.configuration = Some(ConfigurationView {
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            ..ConfigProjectView::default()
        }],
        ..ConfigurationView::default()
    });
    state.tokens_ui.tokens = vec![InstanceTokenView {
        id: "tok-1".to_owned(),
        name: "CI runner".to_owned(),
        created_at: 1_795_000_000_000,
        last_used_at: None,
        kind: "device".to_owned(),
        scopes: vec![PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        }],
        operations: Some(vec!["operator.approve".to_owned()]),
        plugin_operations: Vec::new(),
        unknown_operations: None,
        expires_at: None,
    }];

    let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    rt.click("token-edit-btn-tok-1");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.tokens_ui.edit_operations_mode,
        TokenOperationsEditMode::Keep
    );

    // Select explicit Replace mode -> stays active even after losing focus and clicking a scope checkbox.
    rt.click("token-edit-ops-mode-tok-1/segment2");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.tokens_ui.edit_operations_mode,
        TokenOperationsEditMode::Replace
    );
    rt.state.tokens_ui.edit_operations.focused = false;
    rt.state.tokens_ui.edit_operations = TextEdit::new("operator.retry, operator.cancel");
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("edit-tok-1-scope-core-read");
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.tokens_ui.edit_operations_mode,
        TokenOperationsEditMode::Replace
    );
    assert!(
        rt.find("token-edit-ops-input-tok-1").is_some(),
        "Replace operations input must stay visible after blur and scope clicks"
    );

    rt.click("token-edit-save-tok-1");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected UpdateTokenScopes") {
        AppCommand::UpdateTokenScopes { id, request } => {
            assert_eq!(id, "tok-1");
            assert_eq!(
                request.operations,
                TokenOperationsUpdate::Replace(vec![
                    "operator.retry".to_owned(),
                    "operator.cancel".to_owned(),
                ])
            );
        }
        _ => panic!("expected UpdateTokenScopes"),
    }
}

/// Catches a failed read of the operations that looks as if no plugin had any, in either form, or
/// that takes away the operations that an earlier read found.
#[test]
fn a_failed_read_of_plugin_operations_shows_its_error_in_both_forms() {
    let (mut rt, _rx) = unread_operations_runtime();
    assert!(rt.find("create-plugin-ops-list").is_none());

    answer(&mut rt, Err(LOCKED));
    assert!(rt.find("create-plugin-ops-error").is_some());
    assert!(shows(&rt, LOCKED));
    rt.click("token-edit-btn-tok-1");
    rt.frame(1.0 / 60.0);
    assert!(rt.find("edit-tok-1-plugin-ops-error").is_some());
    assert!(!shows(&rt, "No loaded plugin declares this operation."));

    answer(&mut rt, Ok(()));
    assert!(!shows(&rt, LOCKED));
    answer(&mut rt, Err(LOCKED));
    for form in FORMS {
        assert!(rt.find(&format!("{form}-plugin-ops-error")).is_some());
        assert!(rt.find(&format!("{form}-plugin-op-source.poll")).is_some());
    }
}

/// Catches a **Try again** that does nothing in one of the forms, that starts several reads or looks
/// ready during one, or that stays disabled after its read failed or was lost with the connection.
#[test]
fn a_failed_read_of_plugin_operations_can_be_tried_again() {
    let (mut rt, mut rx) = unread_operations_runtime();
    answer(&mut rt, Err(LOCKED));
    rt.click("token-edit-btn-tok-1");
    rt.frame(1.0 / 60.0);

    for form in FORMS {
        assert_eq!(retries_disabled(&rt), [false; 2]);
        assert_eq!(reads_after_retry(&mut rt, &mut rx, form), 1, "{form}");
        assert_eq!(retries_disabled(&rt), [true; 2], "after {form}");
        for other in FORMS {
            let again = reads_after_retry(&mut rt, &mut rx, other);
            assert_eq!(again, 0, "one read at a time: {form}, then {other}");
        }
        assert!(shows(&rt, LOCKED));
        answer(&mut rt, Err(LOCKED));
    }
    assert_eq!(reads_after_retry(&mut rt, &mut rx, "create"), 1);

    let mut server = rt.state.server.clone();
    let ((), log) = traced(|| {
        for phase in [ServerPhase::Idle, ServerPhase::Ready] {
            server.phase = phase;
            apply(&mut rt, BackendEvent::ServerStatusChanged(server.clone()));
        }
    });
    assert_eq!(log.matches("LoadPluginOperations").count(), 1, "{log}");
    assert!(!log.contains(LOCKED), "{log}");
    assert_eq!(retries_disabled(&rt), [false; 2]);
    assert_eq!(reads_after_retry(&mut rt, &mut rx, "create"), 1);

    server.instance_dir = PathBuf::from("/tmp/usine-tokens-other-instance");
    apply(&mut rt, BackendEvent::ServerStatusChanged(server));
    assert!(!shows(&rt, LOCKED), "the error of another instance");
    answer(&mut rt, Err(LOCKED));
    assert_eq!(reads_after_retry(&mut rt, &mut rx, "create"), 1);
}

#[test]
fn tokens_plugin_operations_display_create_and_edit_serialize_strictly() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-tokens-plugin-ops"), Some(tx));
    state.route = Route::Tokens;
    state.deterministic_now_ms = Some(1_765_360_800_000);
    state.plugin_operations = vec![
        PluginOperationView {
            name: "source.poll".to_owned(),
            plugin: "source-sync".to_owned(),
            label: "Poll source now".to_owned(),
            permission: "operate".to_owned(),
            scope: "repository".to_owned(),
            confirm: false,
            parameters: serde_json::Map::new(),
        },
        PluginOperationView {
            name: "tracker.sync".to_owned(),
            plugin: "issue-tracker".to_owned(),
            label: "Sync tracker".to_owned(),
            permission: "maintain".to_owned(),
            scope: "instance".to_owned(),
            confirm: true,
            parameters: serde_json::Map::new(),
        },
    ];
    state.tokens_ui.tokens = vec![InstanceTokenView {
        id: "tok-ops".to_owned(),
        name: "automation-bot".to_owned(),
        created_at: 1_795_000_000_000,
        last_used_at: None,
        kind: "device".to_owned(),
        scopes: vec![PermissionGrant {
            permission: "admin".to_owned(),
            scope: PermissionScope::Instance,
        }],
        operations: None,
        plugin_operations: vec!["source.poll".to_owned(), "legacy.unloaded".to_owned()],
        unknown_operations: None,
        expires_at: None,
    }];

    let mut rt = Runtime::new(state, host_view, (1040.0, 1800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    // Token row displays plugin operation badges for loaded & unloaded ops.
    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t == "Poll source now (source.poll)"));
    assert!(texts.iter().any(|t| t == "legacy.unloaded (unloaded)"));

    // Create token with selected plugin operation serializes pluginOperations.
    rt.state.tokens_ui.create_name = TextEdit::new("agent-helper");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("create-plugin-op-source.poll");
    rt.frame(1.0 / 60.0);
    rt.click("tokens-create-submit");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected CreateToken") {
        AppCommand::CreateToken(req) => {
            assert_eq!(req.name, "agent-helper");
            assert_eq!(req.plugin_operations, Some(vec!["source.poll".to_owned()]));
            let wire = serde_json::to_value(&req).expect("serialize");
            assert_eq!(wire["pluginOperations"], json!(["source.poll"]));
        }
        other => panic!("expected CreateToken, got {other:?}"),
    }

    // Open Edit scopes: saving without changing pluginOperations omits pluginOperations (None).
    rt.click("token-edit-btn-tok-ops");
    rt.frame(1.0 / 60.0);
    rt.click("token-edit-save-tok-ops");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected UpdateTokenScopes") {
        AppCommand::UpdateTokenScopes { id, request } => {
            assert_eq!(id, "tok-ops");
            assert_eq!(request.plugin_operations, None);
            let wire = serde_json::to_string(&request).expect("serialize");
            assert!(!wire.contains("pluginOperations"));
        }
        other => panic!("expected UpdateTokenScopes, got {other:?}"),
    }

    // Simulate save completion, toggle a loaded op on and unloaded op off -> sends updated list.
    rt.state.tokens_ui.updating = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("edit-tok-ops-plugin-op-tracker.sync");
    rt.frame(1.0 / 60.0);
    rt.click("edit-tok-ops-plugin-op-legacy.unloaded");
    rt.frame(1.0 / 60.0);
    rt.click("token-edit-save-tok-ops");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected UpdateTokenScopes") {
        AppCommand::UpdateTokenScopes { id, request } => {
            assert_eq!(id, "tok-ops");
            assert_eq!(
                request.plugin_operations,
                Some(vec!["source.poll".to_owned(), "tracker.sync".to_owned()])
            );
            let wire = serde_json::to_value(&request).expect("serialize");
            assert_eq!(
                wire["pluginOperations"],
                json!(["source.poll", "tracker.sync"])
            );
        }
        other => panic!("expected UpdateTokenScopes, got {other:?}"),
    }

    // Uncheck every plugin operation -> serializes explicit empty array to clear stored ops.
    rt.state.tokens_ui.updating = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.click("edit-tok-ops-plugin-op-source.poll");
    rt.frame(1.0 / 60.0);
    rt.click("edit-tok-ops-plugin-op-tracker.sync");
    rt.frame(1.0 / 60.0);
    rt.click("token-edit-save-tok-ops");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected UpdateTokenScopes") {
        AppCommand::UpdateTokenScopes { id, request } => {
            assert_eq!(id, "tok-ops");
            assert_eq!(request.plugin_operations, Some(Vec::new()));
            let wire = serde_json::to_value(&request).expect("serialize");
            assert_eq!(wire["pluginOperations"], json!([]));
        }
        other => panic!("expected UpdateTokenScopes, got {other:?}"),
    }
}
