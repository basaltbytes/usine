use std::collections::HashMap;
use std::path::PathBuf;

use rune::rune_a11y::Role;
use rune::{Cx, El, Env, Key, KeyEvent, Mods, Runtime, TextEdit, col};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    BrainOptionView, ConfigProjectView, ConfigurationCapabilitiesView, ConfigurationEntityKey,
    ConfigurationEntityView, ConfigurationView, GitHubIdentityView, HarnessPresentationView,
    InstanceSettingsView, ProviderAccepts, ProviderEntryView, ProviderLoginView,
    ProviderStatusView, ProviderTargetView, RepositoryConfigView, SupervisorSettingsView,
    UpgradeEffectView, UpgradeOutcomeView, UpgradeView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ConfigSection, ServerPhase};

use super::{
    release_ref, serialize_settings_value, settings_view, supervisor_harness_options,
    upgrade_compare_url,
};
use crate::state::{AppState, Destination, PendingLeave, Route};
use crate::ui::tests_layout::{accessibility_node, mount_scene};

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

fn assert_named_inputs(rt: &Runtime<AppState>, inputs: &[(Role, &str)]) {
    let tree = rt.accessibility_tree();
    for &(role, label) in inputs {
        assert!(
            tree.nodes
                .iter()
                .any(|(_, node)| node.role() == role && node.label() == Some(label)),
            "missing {role:?} named {label:?}"
        );
    }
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
                options: vec![BrainOptionView::effort("high", "High")],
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
        effect: Some(UpgradeEffectView {
            now: "7 running attempts will be interrupted, then resume.".to_owned(),
            idle: "Waits for 7 running attempts to finish.".to_owned(),
        }),
        attempts: None,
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

/// Catches a page that shows the npm release tag instead of the name of the channel.
#[test]
fn the_page_names_the_channel_of_the_instance() {
    for (tag, name) in [("latest", "Stable"), ("next", "Pre-release")] {
        let (mut state, _rx) = make_instance_state();
        state.upgrade_ui.data.as_mut().expect("upgrade").channel = tag.to_owned();
        let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let texts = collect_texts(&rt);
        let shown = |text: &str| texts.iter().filter(|t| *t == text).count();
        // The choice of the form names both channels, and the upgrade card the one in use.
        let form = shown("Stable").min(shown("Pre-release"));
        assert!(shown(name) > form, "{tag}: {texts:?}");
        assert_eq!(shown(tag), 0, "{tag}");
    }
}

/// Catches a choice that saves the tag of the other channel.
#[test]
fn choosing_a_channel_by_name_saves_its_release_tag() {
    let (state, mut rx) = make_instance_state();
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    for (name, tag) in [
        ("Pre-release", "next"),
        ("Stable", "latest"),
        ("Pre-release", "next"),
    ] {
        let choice = rt.elements().into_iter().find(|el| {
            el.path.contains("instance-upgrade-channel")
                && el.role == "radio"
                && el.label.as_deref() == Some(name)
        });
        rt.click(&choice.expect(name).path);
        rt.frame(1.0 / 60.0);
        let form = &rt.state.entity_editor.form_value;
        assert_eq!(form["settings"]["upgrade_channel"], tag, "{name}");
    }
    rt.click("entity-save-settings-instance");
    let Ok(AppCommand::SaveConfigurationEntity { replacement, .. }) = rx.try_recv() else {
        panic!("expected settings save");
    };
    let saved = replacement.value.expect("value");
    assert_eq!(saved["settings"]["upgrade_channel"], "next");
}

/// Catches a save that writes a default that the operator didn't choose, and one that keeps the key
/// after the operator picked the default again.
#[test]
fn repository_trust_is_saved_only_when_it_is_not_the_default() {
    for (picks, saved_value) in [
        (&[][..], None),
        (&["None"][..], Some("none")),
        (&["None", "Members"][..], None),
    ] {
        let (mut state, mut rx) = make_instance_state();
        state.entity_editor.changed();
        let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let choice = |rt: &Runtime<AppState>, name: &str| {
            rt.elements()
                .into_iter()
                .find(|el| {
                    el.path.contains("instance-repository-trust")
                        && el.role == "radio"
                        && el.label.as_deref() == Some(name)
                })
                .expect("choice")
                .path
        };
        for name in picks {
            let path = choice(&rt, name);
            rt.click(&path);
            rt.frame(1.0 / 60.0);
        }
        rt.click("entity-save-settings-instance");
        let Ok(AppCommand::SaveConfigurationEntity { replacement, .. }) = rx.try_recv() else {
            panic!("expected settings save");
        };
        let saved = replacement.value.expect("value");
        assert_eq!(
            saved["settings"]
                .get("repository_trust")
                .and_then(Value::as_str),
            saved_value,
            "{picks:?}"
        );
    }
}

#[test]
fn settings_save_preserves_unknown_keys_and_omits_unset_and_retired_fields() {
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
            "new_limit": 17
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

    inputs.insert(
        "settings.max_reattach_minutes".to_owned(),
        TextEdit::new("20"),
    );

    let out = serialize_settings_value(&base, &inputs);
    assert_eq!(out.get("version"), Some(&json!(2)));
    assert_eq!(out["extra_top_key"], 123);
    assert!(out.get("operator").is_none());
    assert!(out.get("tracing").is_none());
    assert!(
        out.get("webhooks").is_none(),
        "top-level webhooks must be stripped so PUT /settings/instance never fails 422"
    );
    assert_eq!(out.get("github"), Some(&json!({ "identity": "app" })));
    assert_eq!(
        out.get("auth"),
        Some(&json!({ "origins": ["https://app.example"], "trusted_proxies": ["127.0.0.1/32"] }))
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
    assert_eq!(settings.get("max_reattach_minutes"), Some(&json!(20)));
    assert!(!settings.contains_key("max_attempt_tokens"));
    assert!(!settings.contains_key("allow_usage_credits"));
    assert!(!settings.contains_key("supervisor"));
    assert_eq!(settings["new_limit"], 17);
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
        Some(&json!({ "otlp_url": "http://127.0.0.1:4318/v1/traces", "service_name": "usine" }))
    );
    assert_eq!(
        full["settings"]["supervisor"],
        json!({ "harness": "harness-b", "model": "m1", "effort": "low" })
    );
    assert_eq!(full["settings"]["allow_usage_credits"], json!(true));
}

#[test]
fn clearing_tracing_service_name_keeps_unedited_nested_settings() {
    let base = json!({
        "version": 2,
        "settings": {
            "web_pages": "all", "upgrade_channel": "latest", "upgrade_mode": "propose",
            "supervisor": { "harness": "a", "model": "m", "effort": "low", "tools": ["review"] }
        },
        "tracing": { "otlp_url": "https://trace.example", "service_name": "old", "sample": 0.5 },
        "extension": { "enabled": true }
    });
    let inputs = HashMap::from([("tracing.service_name".into(), TextEdit::new(" "))]);
    let mut expected = base.clone();
    expected["tracing"] = json!({ "otlp_url": "https://trace.example", "sample": 0.5 });
    assert_eq!(serialize_settings_value(&base, &inputs), expected);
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
    assert!(texts.iter().any(|t| t.contains("Does not auto-refresh")));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Version 0.8.0 is available."))
    );
    assert!(
        texts
            .iter()
            .any(|t| t == "Restored 0.6.0. Health check failed")
    );
    assert!(rt.find("instance-prov-code-paste-login-paste-1").is_some());

    // The server's sentence is above the buttons, and "Upgrade now" is the first of them.
    assert!(
        texts
            .iter()
            .any(|t| t == "7 running attempts will be interrupted, then resume.")
    );
    let now = rt.find("instance-upgrade-now").expect("upgrade now");
    let wait = rt.find("instance-upgrade-idle").expect("wait for attempts");
    assert!(now.0 < wait.0);

    // Trigger "Wait for running attempts" and verify command payload.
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

    rt.click("instance-repo-candidates-item-acme_new-service");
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
fn an_instance_that_cannot_manage_upgrades_offers_no_check() {
    let (mut state, _rx) = make_instance_state();
    let upgrade = state.upgrade_ui.data.as_mut().expect("upgrade");
    upgrade.supported = false;
    upgrade.available = None;
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();

    assert!(
        collect_texts(&rt)
            .iter()
            .any(|t| t == "Upgrade this instance from a terminal.")
    );
    assert!(rt.find("instance-upgrade-refresh").is_none());
    rt.click("instance-upgrade-guide");
    assert_eq!(
        rt.take_url_requests(),
        ["https://docs.usine.dev/guides/upgrade-an-instance/"]
    );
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
    rt.state.entity_editor.entity.as_mut().unwrap().value["settings"]["supervisor_persona"] =
        json!("Start with the failed checks.");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        collect_texts(&rt)
            .iter()
            .any(|text| text == "Start with the failed checks.")
    );
    assert!(rt.find("instance-providers-refresh").is_none());
    assert!(rt.find("instance-upgrade-refresh").is_none());
    assert!(rt.find("instance-runtime-status-body").is_some());
}

/// Catches a switch that only the pointer or only one of the two keys moves, one that shows the
/// opposite of its setting, and one that still moves while the settings are saved.
#[test]
fn space_and_enter_move_the_supervisor_switch() {
    let switch = "instance-supervisor-enabled";
    // The window shows the whole page, so Tab scrolls nothing. In a shorter one, Rune's check of the
    // paint that it reuses while scrolling can fail on this page, whatever the switch does.
    let (mut rt, _rx) = mount_scene("instance-settings", (1360.0, 3600.0), |_| {});
    let mut stops = 0;
    while rt.presented_focus_key() != Some(switch) {
        assert!(stops < 100, "Tab doesn't reach the switch");
        rt.key(KeyEvent::from(Key::Tab));
        rt.frame(1.0 / 60.0);
        stops += 1;
    }
    let supervised = |rt: &Runtime<AppState>| {
        let settings = &rt.state.entity_editor.form_value["settings"];
        settings["supervisor"].is_object()
    };
    let has_state = |rt: &Runtime<AppState>, state: &str| {
        let states = &accessibility_node(rt, switch)["states"];
        states.as_array().expect("states").contains(&state.into())
    };
    let before = supervised(&rt);
    assert_eq!(has_state(&rt, "checked"), before);
    for (key, on) in [(Key::Text(" ".to_owned()), !before), (Key::Enter, before)] {
        rt.key(KeyEvent::from(key.clone()));
        rt.frame(1.0 / 60.0);
        assert_eq!(supervised(&rt), on, "{key:?}");
        assert_eq!(has_state(&rt, "checked"), on, "{key:?}");
    }
    assert!(!has_state(&rt, "disabled"));

    rt.update(|state, _| state.entity_editor.saving = true);
    rt.frame(1.0 / 60.0);
    assert!(has_state(&rt, "disabled"));
    let saving = rt.state.entity_editor.form_value.clone();
    for key in [Key::Text(" ".to_owned()), Key::Enter] {
        rt.key(KeyEvent::from(key));
        rt.frame(1.0 / 60.0);
    }
    rt.click(switch);
    assert_eq!(rt.state.entity_editor.form_value, saving);
}

#[test]
fn disabling_the_supervisor_preserves_edited_instructions_and_event_budget() {
    let (state, mut rx) = make_instance_state();
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    assert_named_inputs(
        &rt,
        &[
            (Role::MultilineTextInput, "Supervisor persona"),
            (Role::TextInput, "Supervisor event turns per day"),
        ],
    );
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
        (
            "settings.supervisor_persona".to_owned(),
            TextEdit::new("   "),
        ),
        (
            "settings.supervisor_event_turns_per_day".to_owned(),
            TextEdit::default(),
        ),
    ]);
    let result = serialize_settings_value(&value, &cleared);
    assert!(result["settings"].get("supervisor_persona").is_none());
    assert!(
        result["settings"]
            .get("supervisor_event_turns_per_day")
            .is_none()
    );
}

/// Saves the instance settings and returns the supervisor that the save sends.
fn saved_supervisor(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
) -> Value {
    rt.click("entity-save-settings-instance");
    rt.frame(1.0 / 60.0);
    let AppCommand::SaveConfigurationEntity { replacement, .. } =
        rx.try_recv().expect("expected settings save")
    else {
        panic!("expected settings save");
    };
    replacement.value.expect("settings")["settings"]["supervisor"].clone()
}

/// A supervisor that is disabled and enabled again starts from the defaults, not from the text
/// typed for the one before.
#[test]
fn enabling_the_supervisor_again_drops_its_unsaved_effort() {
    let (state, mut rx) = make_instance_state();
    let mut rt = Runtime::new(state, host_view, (1080.0, 3600.0), Env::new(true, 1.0));
    rt.frame(0.0);
    replace_text(
        &mut rt,
        "instance-field-settings.supervisor.effort",
        "persistent",
    );
    for _ in 0..2 {
        rt.click("instance-supervisor-enabled");
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(
        saved_supervisor(&mut rt, &mut rx),
        json!({ "harness": "harness-a", "model": "" })
    );
}

fn rules_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (mut state, rx) = make_instance_state();
    let config = state.configuration.as_mut().unwrap();
    config.supervisor_event_turns_today = 7;
    config.rules = serde_json::from_value(json!([
        {"name": "review", "scope": {"_tag": "Instance"}, "stream": "github.pr", "paused": false, "active": true},
        {"name": "triage", "scope": {"_tag": "Project", "project": "core"}, "stream": "github.issue", "paused": true, "active": false},
        {"name": "failures", "scope": {"_tag": "Instance"}, "stream": "usine.need", "paused": false, "active": false},
        {"name": "pings", "scope": {"_tag": "Instance"}, "stream": "echo.ping", "paused": false, "active": false,
         "quarantine": {"_tag": "ConfigFileError", "file": "rule:pings", "stage": "plugin", "message": "The plugin of echo.ping isn't loaded."}},
        {"name": "paused-pings", "scope": {"_tag": "Instance"}, "stream": "echo.ping", "paused": true, "active": false,
         "quarantine": {"_tag": "ConfigFileError", "file": "rule:paused-pings", "stage": "plugin", "message": "The plugin of echo.ping isn't loaded."}}
    ])).unwrap();
    state.server.phase = ServerPhase::Ready;
    let mut rt = Runtime::new(
        state,
        crate::ui::view,
        (1360.0, 3600.0),
        Env::new(true, 1.0),
    );
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    (rt, rx)
}

#[test]
fn rule_actions_cannot_replace_unsaved_instance_settings() {
    let (mut rt, mut rx) = rules_runtime();
    rt.click("instance-field-settings.supervisor_persona");
    rt.paste("Check the failing tests first.");
    for key in [
        "new-supervisor-rule",
        "rule-edit-triage",
        "rule-history-triage",
    ] {
        rt.click(key);
        assert!(rt.state.leave_guard.is_none(), "{key}");
        assert_eq!(rt.state.route, Route::InstanceSettings);
    }
    rt.click("instance-tab-general");
    rt.click("entity-save-settings-instance");
    let mut sent = std::iter::from_fn(|| rx.try_recv().ok());
    let save = sent.find_map(|command| match command {
        AppCommand::SaveConfigurationEntity { replacement, .. } => Some(replacement),
        _ => None,
    });
    let replacement = save.expect("settings save");
    assert_eq!(
        replacement.value.unwrap()["settings"]["supervisor_persona"],
        "Check the failing tests first."
    );
}

// Catches a rule that starts no turn shown as paused, which the admin would try to resume.
#[test]
fn a_rule_that_is_not_loaded_shows_it_in_place_of_its_state() {
    let (rt, _rx) = rules_runtime();
    let shown = |state: &str| {
        rt.elements()
            .iter()
            .filter(|el| el.text.as_deref() == Some(state))
            .count()
    };
    assert_eq!(
        ["Not loaded", "Active", "Paused", "Inactive"].map(shown),
        [2, 1, 1, 1]
    );
}

#[test]
fn rule_history_opens_filtered_to_the_selected_rule_on_first_visit() {
    let (mut rt, mut rx) = rules_runtime();
    let texts = collect_texts(&rt);
    for expected in [
        "Supervisor rules",
        "Event turns queued today (UTC) · 7",
        "Active",
        "Paused",
        "Inactive",
        "core · github.issue",
    ] {
        assert!(
            texts.iter().any(|text| text == expected),
            "missing {expected}"
        );
    }
    rt.click("rule-history-triage");
    assert!(
        matches!(rx.try_recv().unwrap(), AppCommand::EnterConfigSection {
        section: ConfigSection::History { project: None, kind: Some(kind), identifier: Some(id) }
    } if kind == "rule" && id == "triage")
    );
}

fn new_rule_draft() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (mut rt, mut rx) = rules_runtime();
    rt.click("new-supervisor-rule");
    assert!(matches!(
        rx.try_recv().unwrap(),
        AppCommand::EnterConfigSection {
            section: ConfigSection::Configuration
        }
    ));
    continue_with_rule_name(&mut rt, &mut rx, "explain");
    (rt, rx)
}

fn replace_text(rt: &mut Runtime<AppState>, key: &str, value: &str) {
    rt.click(key);
    rt.key(KeyEvent {
        key: Key::Command('a'),
        mods: Mods {
            cmd: true,
            ..Mods::default()
        },
    });
    rt.paste(value);
    rt.frame(1.0 / 60.0);
}

fn continue_with_rule_name(
    rt: &mut Runtime<AppState>,
    rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    name: &str,
) {
    use usine_rune_core::commands::ConfigurationEntityProbe;
    replace_text(rt, "create-entity-name-rule", name);
    rt.click("create-entity-continue-rule");
    let AppCommand::ProbeConfigurationEntity { kind, identifier } = rx.try_recv().unwrap() else {
        panic!("expected rule name check");
    };
    assert_eq!(kind, "rule");
    assert_eq!(identifier, name);
    rt.state.apply_backend_event(
        BackendEvent::ConfigurationEntityProbed {
            kind,
            identifier,
            result: Ok(ConfigurationEntityProbe::Available {
                head: 12,
                template: Box::new(usine_rune_core::api::types::ConfigurationDraftView {
                    key: ConfigurationEntityKey::new("rule", name),
                    value: json!({"name":name,"paused":true,"trigger":{"on":"usine.need"},"instruction":"Server template","scope":{"_tag":"Instance"}}),
                    text: "paused: true".into(),
                    problems: vec![],
                }),
            }),
        },
        &mut rune::Tx::at(0.0),
    );
    rt.invalidate();
    rt.frame(1.0 / 60.0);
}

#[test]
fn discard_restores_the_new_rule_template_and_renaming_keeps_edits() {
    let (mut rt, mut rx) = new_rule_draft();
    let template = rt.state.entity_editor.form_value.clone();
    replace_text(&mut rt, "rule-field-instruction", "Discard this edit.");
    assert_eq!(
        rt.state.entity_editor.form_value["instruction"],
        "Discard this edit."
    );
    rt.click("entity-discard-rule-explain");
    assert_eq!(rt.state.entity_editor.form_value, template);

    let instruction = "Summarize the failing checks.";
    replace_text(&mut rt, "rule-field-instruction", instruction);
    rt.click("create-entity-back-rule");
    continue_with_rule_name(&mut rt, &mut rx, "summarize");
    rt.click("entity-save-rule-summarize");
    let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
        panic!("expected renamed rule save");
    };
    let mut expected = template;
    expected["name"] = json!("summarize");
    expected["instruction"] = json!(instruction);
    assert_eq!(replacement.value.unwrap(), expected);
}

#[test]
fn new_rule_saves_paused_with_project_scope_and_typed_filters() {
    let (mut rt, mut rx) = new_rule_draft();
    rt.click("rule-scope/segment1");
    rt.click("rule-field-max_cycles");
    rt.paste("6");
    rt.click("rule-field-selector.repos");
    rt.paste("acme/core, acme/cli");
    rt.click("rule-field-selector.tags");
    rt.paste("backend");
    rt.click("entity-save-rule-explain");
    let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
        panic!("expected rule save");
    };
    assert_eq!(replacement.expected, 12);
    let value = replacement.value.unwrap();
    assert_eq!(value["name"], "explain");
    assert_eq!(value["paused"], true);
    assert_eq!(value["trigger"]["on"], "usine.need");
    assert_eq!(
        value["scope"],
        json!({"_tag": "Project", "project": "core"})
    );
    assert_eq!(value["max_cycles"], 6);
    assert_eq!(
        value["selector"],
        json!({"repos":["acme/core", "acme/cli"], "tags":["backend"]})
    );
    rt.state.apply_backend_event(
        BackendEvent::ConfigurationEntitySaved {
            kind: "rule".to_owned(),
            identifier: "explain".to_owned(),
            save: replacement.save,
            result: Ok(serde_json::from_value(json!({"number": 13})).unwrap()),
        },
        &mut rune::Tx::at(0.0),
    );
    assert_eq!(
        rt.state.route,
        Route::InstanceRule {
            rule: "explain".to_owned()
        }
    );
    assert!(
        std::iter::from_fn(|| rx.try_recv().ok()).any(|command| matches!(
            command, AppCommand::LoadConfigurationEntity { kind, identifier }
                if kind == "rule" && identifier == "explain"
        ))
    );
}

#[test]
fn back_keeps_unsaved_rule_edits_and_stay_allows_saving_the_draft() {
    let (mut rt, mut rx) = rules_runtime();
    rt.click("rule-edit-triage");
    assert!(matches!(
        rx.try_recv().unwrap(),
        AppCommand::EnterConfigSection {
            section: ConfigSection::Configuration
        }
    ));
    assert!(
        matches!(rx.try_recv().unwrap(), AppCommand::LoadConfigurationEntity {
        kind, identifier
    } if kind == "rule" && identifier == "triage")
    );
    let mut value = json!({
        "name":"triage", "scope":{"_tag":"Project","project":"core","region":"eu"}, "paused":true,
        "extra": 7,
        "trigger":{"on":"github.issue","if":"true"}, "instruction":"Review this issue.\nSuggest a label."
    });
    rt.state.apply_backend_event(
        BackendEvent::ConfigurationEntityLoaded {
            kind: "rule".to_owned(),
            identifier: "triage".to_owned(),
            result: Ok(ConfigurationEntityView {
                key: ConfigurationEntityKey::new("rule", "triage"),
                value: value.clone(),
                text: String::new(),
                number: 23,
                quarantine: None,
                can: None,
            }),
        },
        &mut rune::Tx::at(0.0),
    );
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert_named_inputs(
        &rt,
        &[
            (Role::TextInput, "Stream"),
            (Role::TextInput, "CEL condition"),
            (Role::MultilineTextInput, "Instruction"),
            (Role::TextInput, "Maximum turns per item"),
            (Role::TextInput, "Repository names"),
            (Role::TextInput, "Repository tags"),
        ],
    );
    rt.click("rule-paused");
    rt.click("rule-scope/segment0");
    rt.click("rule-back");
    assert_eq!(
        rt.state.leave_guard,
        Some(PendingLeave::To(Destination::Route(
            Route::InstanceSettings
        )))
    );
    assert_eq!(
        rt.state.route,
        Route::InstanceRule {
            rule: "triage".to_owned()
        }
    );
    rt.click("leave-guard-stay-btn");
    rt.click("entity-save-rule-triage");
    let AppCommand::SaveConfigurationEntity { replacement, .. } = rx.try_recv().unwrap() else {
        panic!("expected rule save");
    };
    value["paused"] = json!(false);
    value["scope"] = json!({"_tag": "Instance", "region": "eu"});
    assert_eq!(replacement.expected, 23);
    assert_eq!(replacement.value.unwrap(), value);
}
