use super::seed_full_mode_base;
use crate::state::{AppState, PluginOperationsRead, Route};
use serde_json::json;
use usine_rune_core::api::types::{
    GrantRevocationView, InstanceTokenView, PermissionGrant, PermissionRequestView,
    PermissionScope, PluginOperationView, RequestActorView, StandingGrantView,
};

/// 8. Instance Access showing role bindings and allowed supervisor calls.
pub(crate) fn scene_access(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceAccess;
    state.access_ui.actions = vec![
        PermissionRequestView {
            id: "req-901".to_owned(),
            conversation: "conv-1".to_owned(),
            turn: "turn-4".to_owned(),
            tool_call: Some("call-1".to_owned()),
            operation: "operator.retry".to_owned(),
            summary: "Retry failed run run-135 on acme/core".to_owned(),
            arguments: json!({ "runId": "run-135" }),
            target: "acme/core#135".to_owned(),
            project: Some("core".to_owned()),
            permission: "operate".to_owned(),
            grantable: true,
            requested_at: "2026-12-10T16:40:00Z".to_owned(),
            state: json!({
                "_tag": "Ran",
                "allowance": {
                    "_tag": "AllowedOnce",
                    "by": { "id": 1001, "login": "operator" },
                    "at": "2026-12-10T16:40:30Z"
                },
                "endedAt": "2026-12-10T16:40:32Z",
                "result": "Queued retry attempt #2"
            }),
            reported_in: Some("turn-4".to_owned()),
            answerable: false,
        },
        PermissionRequestView {
            id: "req-902".to_owned(),
            conversation: "conv-2".to_owned(),
            turn: "turn-7".to_owned(),
            tool_call: Some("call-3".to_owned()),
            operation: "operator.approve".to_owned(),
            summary: "Approve pull request opening on acme/core#142".to_owned(),
            arguments: json!({ "runId": "run-142" }),
            target: "acme/core#142".to_owned(),
            project: Some("core".to_owned()),
            permission: "operate".to_owned(),
            grantable: true,
            requested_at: "2026-12-10T17:12:00Z".to_owned(),
            state: json!({
                "_tag": "Ran",
                "allowance": {
                    "_tag": "CoveredByGrant",
                    "by": { "id": 1002, "login": "grace" },
                    "at": "2026-12-10T17:12:01Z",
                    "grant": "grant-core-approve"
                },
                "endedAt": "2026-12-10T17:12:03Z",
                "result": "Approved run-142"
            }),
            reported_in: Some("turn-7".to_owned()),
            answerable: false,
        },
    ];
}

/// 9. Project Access showing project role bindings and active/revoked standing supervisor grants.
pub(crate) fn scene_project_access(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::ProjectAccess {
        project: "core".to_owned(),
    };
    state.access_ui.grants = vec![
        StandingGrantView {
            id: "grant-core-approve".to_owned(),
            operation: "operator.approve".to_owned(),
            summary: "Approve queued runs in Core".to_owned(),
            project: "core".to_owned(),
            member: RequestActorView {
                id: "1002".to_owned(),
                login: "grace".to_owned(),
            },
            request: "req-880".to_owned(),
            created_at: "2026-12-07T09:30:00Z".to_owned(),
            last_used_at: Some("2026-12-10T17:12:01Z".to_owned()),
            revoked: None,
            applies: true,
            revocable: true,
        },
        StandingGrantView {
            id: "grant-core-retry".to_owned(),
            operation: "operator.retry".to_owned(),
            summary: "Retry failed runs on flaky integration tests".to_owned(),
            project: "core".to_owned(),
            member: RequestActorView {
                id: "1003".to_owned(),
                login: "sam".to_owned(),
            },
            request: "req-865".to_owned(),
            created_at: "2026-12-03T14:20:00Z".to_owned(),
            last_used_at: Some("2026-12-08T11:05:00Z".to_owned()),
            revoked: Some(GrantRevocationView {
                by: "operator".to_owned(),
                at: "2026-12-09T18:00:00Z".to_owned(),
            }),
            applies: false,
            revocable: false,
        },
    ];
}

/// 11. Instance Members showing GitHub App identity, 3 members, and clickable role-binding pills.
pub(crate) fn scene_members(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Members;
}

/// 12. API Tokens showing one-time created secret banner, scope matrix, active device token, and browser session.
pub(crate) fn scene_tokens(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Tokens;
    state.tokens_ui.created_secret =
        Some("usine_pat_demo_9f2c8b41e7a03d65f1b2c4e8a9017d33".to_owned());
    state.tokens_ui.create_scopes = vec![PermissionGrant {
        permission: "operate".to_owned(),
        scope: PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    state.tokens_ui.tokens = vec![
        InstanceTokenView {
            id: "tok-ci-runner".to_owned(),
            name: "CI release helper".to_owned(),
            created_at: 1_795_000_000_000,
            last_used_at: Some(1_796_922_000_000),
            kind: "device".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "operate".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            }],
            operations: Some(vec![
                "operator.approve".to_owned(),
                "operator.retry".to_owned(),
            ]),
            plugin_operations: vec!["source.poll".to_owned()],
            unknown_operations: None,
            expires_at: Some(1_802_000_000_000),
        },
        InstanceTokenView {
            id: "sess-desktop-1".to_owned(),
            name: "Browser session (macOS)".to_owned(),
            created_at: 1_796_400_000_000,
            last_used_at: Some(1_796_925_000_000),
            kind: "session".to_owned(),
            scopes: vec![PermissionGrant {
                permission: "admin".to_owned(),
                scope: PermissionScope::Instance,
            }],
            operations: None,
            plugin_operations: Vec::new(),
            unknown_operations: None,
            expires_at: None,
        },
    ];
    state.plugin_operations = vec![
        PluginOperationView {
            name: "source.poll".to_owned(),
            plugin: "source-sync".to_owned(),
            label: "Check again now".to_owned(),
            permission: "operate".to_owned(),
            scope: "repository".to_owned(),
            confirm: false,
            parameters: serde_json::Map::new(),
        },
        PluginOperationView {
            name: "tracker.sync".to_owned(),
            plugin: "issue-tracker".to_owned(),
            label: "Resync tracker".to_owned(),
            permission: "maintain".to_owned(),
            scope: "instance".to_owned(),
            confirm: true,
            parameters: serde_json::Map::new(),
        },
    ];
}

/// The tokens page after a failed read of the operations of the plugins.
pub(crate) fn scene_tokens_operations_unread(state: &mut AppState) {
    scene_tokens(state);
    state.tokens_ui.created_secret = None;
    state.plugin_operations.clear();
    state.plugin_operations_read = PluginOperationsRead::Failed(
        "HTTP 500 (store.failed): The instance database didn't answer. Try again in a moment."
            .to_owned(),
    );
}
