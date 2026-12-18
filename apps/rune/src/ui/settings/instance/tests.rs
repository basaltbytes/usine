#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::HashMap;
use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, TextEdit, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    ConfigProjectView, ConfigurationCapabilitiesView, ConfigurationEntityKey,
    ConfigurationEntityView, ConfigurationView, GitHubIdentityView, HarnessPresentationView,
    InstanceSettingsView, ProviderAccepts, ProviderEntryView, ProviderLoginView,
    ProviderStatusView, ProviderTargetView, RepositoryConfigView, SupervisorSettingsView,
    UpgradeOutcomeView, UpgradeView,
};
use usine_rune_core::commands::AppCommand;

use super::{
    release_ref, serialize_settings_value, settings_view, supervisor_harness_options,
    upgrade_compare_url,
};
use crate::state::{AppState, Route};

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

fn make_instance_state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-instance-test"), Some(tx));
    state.route = Route::InstanceSettings;
    state.capabilities = ConfigurationCapabilitiesView {
        harnesses: vec![
            "harness-a".to_owned(),
            "harness-b".to_owned(),
            "harness-worker-only".to_owned(),
        ],
        harness_details: vec![
            HarnessPresentationView {
                id: "harness-a".to_owned(),
                label: "Harness Alpha".to_owned(),
                mark: None,
                handoff: None,
                own_tools: Some("keeps built-in file tools".to_owned()),
            },
            HarnessPresentationView {
                id: "harness-b".to_owned(),
                label: "Harness Beta".to_owned(),
                mark: None,
                handoff: None,
                own_tools: None,
            },
            HarnessPresentationView {
                id: "harness-worker-only".to_owned(),
                label: "Worker Only".to_owned(),
                mark: None,
                handoff: None,
                own_tools: None,
            },
        ],
        supervisor_harnesses: vec!["harness-a".to_owned(), "harness-b".to_owned()],
        efforts: vec!["low".to_owned(), "medium".to_owned(), "high".to_owned()],
        pools: Vec::new(),
        form_kinds: Vec::new(),
        streams: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };
    let entity_val = json!({
        "version": 2,
        "settings": {
            "ci_poll_interval": 45,
            "max_children": 6,
            "web_pages": "all",
            "upgrade_channel": "latest",
            "upgrade_mode": "propose",
            "supervisor": {
                "harness": "harness-a",
                "model": "model-alpha",
                "effort": "high"
            },
            "supervisor_limits": { "memory_mib": 1024 },
            "supervisor_image_pull_timeout_minutes": 15
        },
        "github": { "identity": "app" },
        "auth": { "origins": ["https://usine.example.com"], "trusted_proxies": [] }
    });
    state.entity_editor.kind = "settings".to_owned();
    state.entity_editor.identifier = "instance".to_owned();
    state.entity_editor.form_value = entity_val.clone();
    state.entity_editor.entity = Some(ConfigurationEntityView {
        key: ConfigurationEntityKey::new("settings", "instance"),
        value: entity_val,
        text: "version: 2\n".to_owned(),
        number: 12,
        quarantine: None,
        can: None,
    });
    state.configuration = Some(ConfigurationView {
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            repositories: vec!["acme/assigned".to_owned()],
            ..ConfigProjectView::default()
        }],
        repositories: vec![
            RepositoryConfigView {
                name: "acme/assigned".to_owned(),
                ..RepositoryConfigView::default()
            },
            RepositoryConfigView {
                name: "acme/unassigned".to_owned(),
                tags: vec!["backend".to_owned()],
                ..RepositoryConfigView::default()
            },
        ],
        settings: Some(InstanceSettingsView {
            ci_poll_interval: Some(45),
            poll_interval: None,
            max_children: 6,
            web_pages: "all".to_owned(),
            supervisor_placement: Some("container".to_owned()),
            supervisor: Some(SupervisorSettingsView {
                harness: "harness-a".to_owned(),
                model: "model-alpha".to_owned(),
                effort: "high".to_owned(),
                own_tools: Some("keeps built-in file tools".to_owned()),
                unavailable: None,
            }),
            webhooks: None,
            last_hint_at: Some("2026-12-10T10:00:00Z".to_owned()),
            ..InstanceSettingsView::default()
        }),
        ..ConfigurationView::default()
    });
    state.members_ui.github_identity = Some(GitHubIdentityView::App {
        login: "usine-bot[bot]".to_owned(),
        app: "usine-bot".to_owned(),
    });
    state.providers = Some(ProviderStatusView {
        targets: vec![ProviderTargetView {
            target: "local".to_owned(),
            label: "Local host".to_owned(),
            error: None,
            providers: vec![
                ProviderEntryView {
                    provider: "provider-a".to_owned(),
                    id: "provider-a".to_owned(),
                    label: "Provider Alpha".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: true,
                        login: Some("plan-a".to_owned()),
                    },
                    mark: None,
                    credential: Some("subscription".to_owned()),
                    expires_at: Some("2026-12-20T00:00:00Z".to_owned()),
                    last_refresh: None,
                    refreshable: Some(false),
                    error: None,
                },
                ProviderEntryView {
                    provider: "provider-b".to_owned(),
                    id: "provider-b".to_owned(),
                    label: "Provider Beta".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: true,
                        login: Some("plan-b".to_owned()),
                    },
                    mark: None,
                    credential: None,
                    expires_at: None,
                    last_refresh: None,
                    refreshable: None,
                    error: None,
                },
            ],
        }],
        logins: vec![ProviderLoginView {
            id: "login-paste-1".to_owned(),
            target: "local".to_owned(),
            provider: "plan-b".to_owned(),
            state: json!({
                "status": "authorizing",
                "url": "https://auth.example.invalid/start",
                "code": null
            }),
        }],
    });
    state.upgrade_ui.data = Some(UpgradeView {
        running: "0.7.0".to_owned(),
        channel: "latest".to_owned(),
        mode: "propose".to_owned(),
        supported: true,
        available: Some("0.8.0".to_owned()),
        phase: "idle".to_owned(),
        target: None,
        message: None,
        outcome: Some(UpgradeOutcomeView::RolledBack {
            previous: "0.6.0".to_owned(),
            target: "0.7.0".to_owned(),
            reason: "Health check failed".to_owned(),
            failure_stage: "health-check".to_owned(),
        }),
    });
    (state, rx)
}

fn host_view(state: &AppState, _cx: &mut Cx<AppState>) -> El {
    let mut overlays = Vec::new();
    col()
        .w(1080.0)
        .h(3600.0)
        .child(settings_view(state, &state.theme, &mut overlays))
}

#[test]
fn settings_serializer_is_strict_omits_unset_optionals_and_preserves_text_only_blocks() {
    let base = json!({
        "version": 2,
        "settings": {
            "ci_poll_interval": 60,
            "poll_interval": 60,
            "max_children": 4,
            "allow_usage_credits": false,
            "web_pages": "all",
            "upgrade_channel": "latest",
            "upgrade_mode": "propose",
            "supervisor_event_turns_per_day": 17,
            "max_factory_depth": 5,
            "supervisor_persona": "# Reviews\nAsk the owner before merging.",
            "supervisor_limits": { "memory_mib": 2048 },
            "supervisor_image_pull_timeout_minutes": 10,
            "unknown_excess_key": "must-drop"
        },
        "webhooks": { "mode": "endpoint", "public_url": "https://stale.example/webhooks/github" },
        "github": { "identity": "app" },
        "auth": { "origins": ["https://app.example"], "trusted_proxies": ["127.0.0.1/32"] },
        "operator": "   ",
        "extra_top_key": 123
    });

    let mut inputs = HashMap::new();
    inputs.insert("settings.ci_poll_interval".to_owned(), TextEdit::new("30"));
    inputs.insert(
        "settings.max_attempt_minutes".to_owned(),
        TextEdit::new("45"),
    );
    inputs.insert(
        "settings.max_attempt_tokens".to_owned(),
        TextEdit::new("   "),
    );

    let out = serialize_settings_value(&base, &inputs);
    assert_eq!(out.get("version"), Some(&json!(2)));
    assert!(out.get("extra_top_key").is_none());
    assert!(out.get("operator").is_none());
    assert!(out.get("tracing").is_none());
    assert!(
        out.get("webhooks").is_none(),
        "top-level webhooks must be stripped so PUT /settings/instance never fails 422"
    );
    assert_eq!(out.get("github"), Some(&json!({ "identity": "app" })));
    assert_eq!(
        out.get("auth"),
        Some(
            &json!({ "origins": ["https://app.example"], "trusted_proxies": ["127.0.0.1/32"] })
        )
    );

    let settings = out
        .get("settings")
        .and_then(|v| v.as_object())
        .expect("settings obj");
    assert_eq!(settings.get("ci_poll_interval"), Some(&json!(30)));
    assert!(
        !settings.contains_key("poll_interval"),
        "legacy poll_interval must never be serialized"
    );
    assert_eq!(settings["supervisor_event_turns_per_day"], 17);
    assert_eq!(settings["max_factory_depth"], 5);
    assert_eq!(settings.get("max_children"), Some(&json!(4)));
    assert_eq!(settings.get("max_attempt_minutes"), Some(&json!(45)));
    assert!(!settings.contains_key("max_attempt_tokens"));
    assert!(!settings.contains_key("allow_usage_credits"));
    assert!(!settings.contains_key("supervisor"));
    assert!(!settings.contains_key("unknown_excess_key"));
    assert_eq!(
        settings.get("supervisor_persona"),
        Some(&json!("# Reviews\nAsk the owner before merging."))
    );
    assert_eq!(
        settings.get("supervisor_limits"),
        Some(&json!({ "memory_mib": 2048 }))
    );
    assert_eq!(
        settings.get("supervisor_image_pull_timeout_minutes"),
        Some(&json!(10))
    );

    // Enabled tracing + supervisor emit exact expected fields and omit rejected keys.
    let base_full = json!({
        "version": 2,
        "settings": {
            "ci_poll_interval": 90,
            "max_children": 4,
            "allow_usage_credits": true,
            "supervisor": { "harness": "harness-b", "model": "m1", "effort": "low" }
        },
        "webhooks": { "mode": "endpoint", "public_url": "https://u.example/webhooks/github" },
        "tracing": { "otlp_url": "http://127.0.0.1:4318/v1/traces", "service_name": "usine" }
    });
    let full = serialize_settings_value(&base_full, &HashMap::new());
    assert!(full.get("webhooks").is_none());
    assert_eq!(full["settings"]["ci_poll_interval"], json!(90));
    assert_eq!(
        full.get("tracing"),
        Some(
            &json!({ "otlp_url": "http://127.0.0.1:4318/v1/traces", "service_name": "usine" })
        )
    );
    assert_eq!(
        full["settings"]["supervisor"],
        json!({ "harness": "harness-b", "model": "m1", "effort": "low" })
    );
    assert_eq!(full["settings"]["allow_usage_credits"], json!(true));
}

#[test]
fn supervisor_harness_options_filter_dynamically_from_capabilities() {
    let (state, _rx) = make_instance_state();
    let opts = supervisor_harness_options(&state.capabilities, "harness-a");
    assert_eq!(
        opts,
        vec![
            ("harness-a".to_owned(), "Harness Alpha".to_owned()),
            ("harness-b".to_owned(), "Harness Beta".to_owned()),
        ]
    );
    assert!(release_ref("0.8.0-next.3.gabcdef1").starts_with("abcdef1"));
    assert_eq!(release_ref("0.8.0"), "@usine/server@0.8.0");
    assert_eq!(
        upgrade_compare_url("0.7.0", "0.8.0"),
        "https://github.com/basaltbytes/usine/compare/%40usine%2Fserver%400.7.0...%40usine%2Fserver%400.8.0"
    );
}

#[test]
fn instance_settings_renders_own_tools_unassigned_repos_providers_and_upgrades() {
    let (state, mut rx) = make_instance_state();
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    let texts = collect_texts(&rt);
    assert!(texts.iter().any(|t| t.contains("Harness Alpha")));
    assert!(texts.iter().any(|t| t.contains("Harness Beta")));
    assert!(!texts.iter().any(|t| t.contains("Worker Only")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("keeps built-in file tools"))
    );
    assert!(texts.iter().any(|t| t.contains("acme/unassigned")));
    assert!(!texts.iter().any(|t| t.contains("acme/assigned")));
    assert!(texts.iter().any(|t| t.contains("Provider Alpha")));
    assert!(texts.iter().any(|t| t.contains("Provider Beta")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("cannot refresh automatically"))
    );
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Version 0.8.0 is available."))
    );
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Upgrade to 0.7.0 rolled back to 0.6.0"))
    );
    assert!(rt.find("instance-prov-code-paste-login-paste-1").is_some());

    // Trigger "Upgrade when idle" and verify command payload.
    rt.click("instance-upgrade-idle");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected StartUpgrade") {
        AppCommand::StartUpgrade { timing, version } => {
            assert_eq!(timing, "idle");
            assert_eq!(version, None);
        }
        _ => panic!("expected StartUpgrade"),
    }

    // Open New repository picker and register a repository.
    rt.click("instance-new-repo-toggle");
    rt.frame(1.0 / 60.0);
    assert!(rt.state.config_catalog.creating_repo_picker_open);
    assert!(matches!(
        rx.try_recv()
            .expect("expected LoadConfigurationRepositories"),
        AppCommand::LoadConfigurationRepositories
    ));

    rt.state.config_catalog.available_repos_loading = false;
    rt.state.config_catalog.available_repos =
        vec!["acme/assigned".to_owned(), "acme/new-service".to_owned()];
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    rt.click("instance-repo-candidate-acme_new-service");
    rt.frame(1.0 / 60.0);
    rt.click("instance-repo-register-btn");
    rt.frame(1.0 / 60.0);

    match rx
        .try_recv()
        .expect("expected RegisterConfigurationRepository")
    {
        AppCommand::RegisterConfigurationRepository { repository } => {
            assert_eq!(repository, "acme/new-service");
        }
        _ => panic!("expected RegisterConfigurationRepository"),
    }
}

#[test]
fn instance_settings_provider_actions_cancel_upgrade_and_non_admin_hiding() {
    let (mut state, mut rx) = make_instance_state();
    state.provider_code_input = TextEdit::new("AUTH-CODE-99");
    state
        .api_key_inputs
        .insert("local::provider-a".to_owned(), TextEdit::new("sk-test-key"));
    if let Some(upg) = state.upgrade_ui.data.as_mut() {
        upg.phase = "waiting".to_owned();
    }

    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    rt.click("instance-prov-code-submit-login-paste-1");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected SubmitProviderCode") {
        AppCommand::SubmitProviderCode { id, code } => {
            assert_eq!(id, "login-paste-1");
            assert_eq!(code, "AUTH-CODE-99");
        }
        _ => panic!("expected SubmitProviderCode"),
    }

    rt.click("instance-prov-key-save-local__provider-a");
    rt.frame(1.0 / 60.0);
    match rx.try_recv().expect("expected SaveProviderKey") {
        AppCommand::SaveProviderKey {
            target,
            provider,
            key,
        } => {
            assert_eq!(target, "local");
            assert_eq!(provider, "provider-a");
            assert_eq!(key, "sk-test-key");
        }
        _ => panic!("expected SaveProviderKey"),
    }

    rt.click("instance-upgrade-cancel");
    rt.frame(1.0 / 60.0);
    assert!(matches!(
        rx.try_recv().expect("expected CancelUpgrade"),
        AppCommand::CancelUpgrade
    ));

    // Non-admin member sees read-only config and runtime status, not providers or upgrades.
    rt.state.session_loaded = true;
    rt.state.session_permissions.clear();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("instance-providers-refresh").is_none());
    assert!(rt.find("instance-upgrade-refresh").is_none());
    assert!(rt.find("instance-runtime-status-body").is_some());
}

#[test]
fn disabling_the_supervisor_preserves_edited_instructions_and_event_budget() {
    let (state, mut rx) = make_instance_state();
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    let persona = "# Review\nAsk the owner before merging.";
    rt.click("instance-field-settings.supervisor_persona");
    rt.paste(persona);
    rt.click("instance-field-settings.supervisor_event_turns_per_day");
    rt.paste("25");
    rt.click("instance-supervisor-enabled");
    rt.click("entity-save-settings-instance");
    let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
        panic!("expected settings save");
    };
    let value = replacement.value.unwrap();
    assert!(value["settings"].get("supervisor").is_none());
    assert_eq!(value["settings"]["supervisor_persona"], persona);
    assert_eq!(value["settings"]["supervisor_event_turns_per_day"], 25);

    let cleared = HashMap::from([
        ("settings.supervisor_persona".to_owned(), TextEdit::new("   ")),
        ("settings.supervisor_event_turns_per_day".to_owned(), TextEdit::default()),
    ]);
    let result = serialize_settings_value(&value, &cleared);
    assert!(result["settings"].get("supervisor_persona").is_none());
    assert!(result["settings"].get("supervisor_event_turns_per_day").is_none());
}
