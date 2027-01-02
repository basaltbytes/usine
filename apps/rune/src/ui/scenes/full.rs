//! Deterministic headless UI scenes (part 3): full-mode statistics, settings, agents, workers,
//! access control, configuration revision history, members, and API tokens.

mod access;
mod configuration;
mod plugins;
pub(super) mod selects;
mod statistics;

use crate::state::{AppState, EntityEditorState, Route};
use crate::ui::scenes::attention::removed_worker;
use crate::ui::scenes::{model_catalog, seed_ready_base};
pub(crate) use access::{
    scene_access, scene_members, scene_project_access, scene_tokens, scene_tokens_operations_unread,
};
pub(super) use configuration::demo_color_mark;
use configuration::{
    demo_capabilities, demo_configuration, demo_members, demo_plain_mark, demo_workers,
};
pub(crate) use plugins::scene_plugins;
use rune::TextEdit;
use serde_json::{Value, json};
use statistics::demo_statistics_view;
pub(crate) use statistics::scene_overview_stats;
use usine_rune_core::api::types::{
    Can, ConfigFileError, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationRevisionCan, ConfigurationRevisionChange, ConfigurationRevisionSummary,
    ConfigurationRevisionView, ExistingEntityView, FactoryOverview, GitHubIdentityView,
    LabelStateView, Message, PermissionGrant, PermissionScope, ProviderAccepts, ProviderEntryView,
    ProviderLoginView, ProviderStatusView, ProviderTargetView, RepositoryConfigView,
    RepositoryLabelView, RepositoryLaneConfigView, RepositoryLaneSourceView, StatisticsWindow,
    UpgradeEffectView, UpgradeOutcomeView, UpgradeView,
};

/// Deterministic anchor instant (`2026-12-10T18:00:00Z`) used across full-mode scenes.
const SCENE_NOW_MS: i64 = 1_796_925_600_000;

/// The persona of `coding-agent` before and after revision 18 of the `history` scene.
const PERSONA_BEFORE: &str = concat!(
    "Implement changes cleanly and keep diffs focused.\n",
    "\n",
    "## Checks\n",
    "\n",
    "Run the affected tests before you push.\n",
);
const PERSONA_AFTER: &str = concat!(
    "Implement changes cleanly, verify every invariant, and keep diffs focused.\n",
    "\n",
    "## Checks\n",
    "\n",
    "Run the affected tests before you push.\n",
);

fn demo_providers() -> ProviderStatusView {
    ProviderStatusView {
        targets: vec![
            ProviderTargetView {
                target: "local".to_owned(),
                label: "Local orchestrator".to_owned(),
                providers: vec![
                    ProviderEntryView {
                        provider: "primary-provider".to_owned(),
                        id: "primary-provider".to_owned(),
                        label: "Primary Provider".to_owned(),
                        accepts: ProviderAccepts {
                            api_key: true,
                            login: Some("device".to_owned()),
                        },
                        mark: Some(demo_color_mark()),
                        credential: Some("subscription".to_owned()),
                        expires_at: Some("2027-01-10T18:00:00Z".to_owned()),
                        last_refresh: Some("2026-12-10T17:15:00Z".to_owned()),
                        refreshable: Some(true),
                        error: None,
                    },
                    ProviderEntryView {
                        provider: "cloud-provider".to_owned(),
                        id: "cloud-provider".to_owned(),
                        label: "Cloud Provider".to_owned(),
                        accepts: ProviderAccepts {
                            api_key: true,
                            login: Some("device".to_owned()),
                        },
                        mark: Some(demo_plain_mark()),
                        credential: None,
                        expires_at: None,
                        last_refresh: None,
                        refreshable: None,
                        error: None,
                    },
                ],
                error: None,
            },
            ProviderTargetView {
                target: "worker:eu-hetzner-1".to_owned(),
                label: "Worker eu-hetzner-1 (gateway)".to_owned(),
                providers: vec![ProviderEntryView {
                    provider: "primary-provider".to_owned(),
                    id: "primary-provider".to_owned(),
                    label: "Primary Provider".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: true,
                        login: None,
                    },
                    mark: Some(demo_color_mark()),
                    credential: Some("api-key".to_owned()),
                    expires_at: None,
                    last_refresh: None,
                    refreshable: None,
                    error: None,
                }],
                error: None,
            },
        ],
        logins: vec![ProviderLoginView {
            id: "login-demo-1".to_owned(),
            target: "local".to_owned(),
            provider: "cloud-provider".to_owned(),
            state: json!({
                "status": "authorizing",
                "url": "https://auth.example.invalid/device",
                "code": "RUNE-4920"
            }),
        }],
    }
}

fn seed_full_mode_base(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.session_loaded = true;
    state.session_permissions = vec![PermissionGrant {
        permission: "admin".to_owned(),
        scope: PermissionScope::Instance,
    }];
    state.session_operations = None;
    if let Some(FactoryOverview::Ready { web_pages, .. }) = state.overview.as_mut() {
        *web_pages = "all".to_owned();
    }
    state.capabilities = demo_capabilities();
    state.model_catalog = model_catalog();
    state.model_catalog_pending = false;
    state.configuration = Some(demo_configuration());
    state.agents = vec![
        "coding-agent".to_owned(),
        "reviewer-agent".to_owned(),
        "triage-agent".to_owned(),
    ];
    state.members_ui.members = demo_members();
    state.members_ui.github_identity = Some(GitHubIdentityView::App {
        login: "usine-bot[bot]".to_owned(),
        app: "usine-bot".to_owned(),
    });
    state.workers_ui.data = Some(demo_workers());
    state.providers = Some(demo_providers());
}

pub(super) fn load_editor_entity(
    ed: &mut EntityEditorState,
    kind: &str,
    identifier: &str,
    value: Value,
    text: String,
    number: u64,
    editing: bool,
) {
    *ed = EntityEditorState {
        kind: kind.to_owned(),
        identifier: identifier.to_owned(),
        editing,
        form_value: value.clone(),
        source_input: TextEdit::new(text.clone()),
        entity: Some(ConfigurationEntityView {
            key: ConfigurationEntityKey::new(kind, identifier),
            value,
            text,
            number,
            quarantine: None,
            can: None,
        }),
        ..Default::default()
    };
}

/// 2. Project Settings with loaded `project` entity, lanes, repositories, and GitHub labels.
pub(crate) fn scene_project_settings(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::ProjectSettings {
        project: "core".to_owned(),
    };
    let Some(config) = &mut state.configuration else {
        return;
    };
    let repositories = &mut config.projects[0].repositories;
    for (name, present, failed) in [
        ("acme/docs", None, false),
        ("acme/web", Some(false), false),
        ("acme/api", Some(true), true),
        ("acme/mobile", Some(false), true),
    ] {
        let label = LabelStateView {
            name: "ready".to_owned(),
            on_github: present,
            failure: failed.then(|| json!({"message": "Permission denied"})),
            ..Default::default()
        };
        repositories.push(name.to_owned());
        config.repositories.push(RepositoryConfigView {
            name: name.to_owned(),
            lanes: if present == Some(true) {
                Vec::new()
            } else {
                vec![RepositoryLaneConfigView {
                    name: "Ready".to_owned(),
                    sources: vec![RepositoryLaneSourceView::Label {
                        label: label.clone(),
                    }],
                }]
            },
            declared_labels: if failed {
                vec![LabelStateView {
                    name: "Ready".to_owned(),
                    ..label
                }]
            } else {
                Vec::new()
            },
            ..Default::default()
        });
    }
    if let Some(project) = state.projects.get_mut("core") {
        project.repositories.clone_from(repositories);
    }
    let project_val = json!({
        "id": "core",
        "name": "Core",
        "repositories": repositories,
        "lanes": [
            { "name": "Ready", "sources": [{ "label": "ready" }] },
            { "name": "Working", "sources": [{ "label": "working" }] },
            { "name": "Reviewing", "sources": [{ "label": "review" }] },
            { "name": "Closed", "sources": [{ "state": "issue-closed" }] }
        ],
        "release_branches": ["main", "release/*"]
    });
    let project_yaml = "\
id: core
name: Core
repositories:
  - acme/core
  - acme/cli
  - acme/docs
  - acme/web
  - acme/api
  - acme/mobile
lanes:
  - name: Ready
    sources:
      - label: ready
  - name: Working
    sources:
      - label: working
  - name: Reviewing
    sources:
      - label: review
  - name: Closed
    sources:
      - state: issue-closed
release_branches:
  - main
  - release/*
"
    .to_owned();
    load_editor_entity(
        &mut state.entity_editor,
        "project",
        "core",
        project_val,
        project_yaml,
        18,
        true,
    );
    state.config_catalog.available_repos = vec![
        "acme/core".to_owned(),
        "acme/cli".to_owned(),
        "acme/sandbox-tools".to_owned(),
        "acme/docs".to_owned(),
    ];
    state.config_catalog.repo_labels.insert(
        "acme/core".to_owned(),
        vec![
            RepositoryLabelView {
                name: "ready".to_owned(),
                color: "a6e3a1".to_owned(),
                description: Some("Queued for automated implementation".to_owned()),
            },
            RepositoryLabelView {
                name: "working".to_owned(),
                color: "89b4fa".to_owned(),
                description: Some("Active agent run in progress".to_owned()),
            },
            RepositoryLabelView {
                name: "review".to_owned(),
                color: "cba6f7".to_owned(),
                description: Some("Ready for automated code review".to_owned()),
            },
            RepositoryLabelView {
                name: "changes-requested".to_owned(),
                color: "fab387".to_owned(),
                description: Some("Follow-up edits requested on pull request".to_owned()),
            },
        ],
    );
}

/// 3. Agents roster with dynamic harnesses, 3 valid agents, and 1 invalid agent diagnostic.
pub(crate) fn scene_agents(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Agents;
}

/// 4. Agent detail with loaded Markdown persona, referencing loops, and per-agent model outcomes.
pub(crate) fn scene_agent_detail(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::AgentDetail {
        agent: "coding-agent".to_owned(),
    };
    let persona = "\
# Coding Agent

You own end-to-end feature implementation across `acme/core` and `acme/cli`.

## Working Principles
- Keep domain invariants enforced at construction boundaries.
- Add focused regression tests for every state transition and edge case.
- Run workspace lints and targeted unit suites before opening a pull request.
";
    let agent_val = json!({
        "name": "coding-agent",
        "harness": "primary-harness",
        "model": "primary-model-v2",
        "effort": "high",
        "persona": persona,
    });
    let agent_md = format!(
        "---\nharness: primary-harness\nmodel: primary-model-v2\neffort: high\n---\n\n{persona}"
    );
    load_editor_entity(
        &mut state.entity_editor,
        "agent",
        "coding-agent",
        agent_val,
        agent_md,
        18,
        false,
    );
    state.entity_editor.revisions = demo_revisions("agent", "coding-agent");
    state.statistics.agent_window = StatisticsWindow::Days30;
    state
        .statistics
        .data_by_window
        .insert(StatisticsWindow::Days30, demo_statistics_view());
}

pub(crate) fn scene_source(state: &mut AppState, lines: usize) {
    scene_agent_detail(state);
    let ed = &mut state.entity_editor;
    ed.editing = true;
    ed.text_mode = true;
    let mut source = String::from(
        "---\nharness: primary-harness\nmodel: primary-model-v2\n---\n\n# Review checklist",
    );
    for i in 1..=lines - 6 {
        source.push_str(&format!("\n- Review change {i}."));
    }
    ed.source_input = TextEdit::new(&source);
    if let Some(entity) = &mut ed.entity {
        entity.text = source;
    }
}

pub(crate) fn scene_changed_by(state: &mut AppState) {
    scene_project_settings(state);
    state.entity_editor.revisions = vec![ConfigurationRevisionSummary {
        number: 18,
        actor: Some("Alex".into()),
        time: "2026-12-10T17:48:00Z".into(),
        message: None,
        entities: vec![ConfigurationEntityKey::new("project", "core")],
        existing: Vec::new(),
    }];
}

pub(crate) fn scene_file_error(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::Loops {
        project: "core".into(),
    };
    load_editor_entity(
        &mut state.loops_ui.source,
        "loop",
        "core/review",
        Value::Null,
        "---\ntrigger:\n  if: issue.number >\nagent: coding-agent\n---\nReview the issue.".into(),
        18,
        true,
    );
    let ed = &mut state.loops_ui.source;
    ed.text_mode = true;
    if let Some(entity) = &mut ed.entity {
        entity.quarantine = Some(ConfigFileError {
            file: "loops/core/review.md".into(),
            stage: "expression".into(),
            message: "Line 3: expected a value after >.".into(),
            expression: Some("issue.number >".into()),
            ..Default::default()
        });
    }
}

/// Agents roster whose first agent runs models that no worker offers; its page has the sentences.
pub(crate) fn scene_agent_model_warning(state: &mut AppState) {
    scene_agent_detail(state);
    state.route = Route::Agents;
    if let Some(agent) = state
        .configuration
        .as_mut()
        .and_then(|configuration| configuration.agents.first_mut())
    {
        agent.model_warnings = ["primary-model-v2", "primary-model-mini"]
            .map(|model| Message {
                code: "usine.agent_model_not_offered".to_owned(),
                data: json!({
                    "model": model,
                    "harness": agent.harness,
                    "workers": "local, eu-hetzner-1",
                }),
                message: format!(
                    "No connected worker offers {model}. Checked: local, eu-hetzner-1."
                ),
            })
            .to_vec();
    }
}

/// Agent detail with an edited persona, before the change is saved.
pub(crate) fn scene_agent_unsaved(state: &mut AppState) {
    scene_agent_detail(state);
    let ed = &mut state.entity_editor;
    ed.form_value["persona"] = json!("# Coding Agent\n\nShip small, reviewed changes.\n");
    ed.dirty = true;
}

/// Agent detail with an effort that the catalog doesn't list, typed and not saved yet.
pub(crate) fn scene_agent_effort(state: &mut AppState) {
    codex_agent(state, "gpt-6.3-astra", "experimental");
    let ed = &mut state.entity_editor;
    ed.form_inputs
        .insert("agent.effort".to_owned(), TextEdit::new("experimental"));
    ed.dirty = true;
}

/// The page of an agent that runs `model` with Codex, which the shipped catalog knows.
fn codex_agent(state: &mut AppState, model: &str, effort: &str) {
    scene_agent_detail(state);
    let value = &mut state.entity_editor.form_value;
    value["harness"] = json!("codex");
    value["model"] = json!(model);
    value["effort"] = json!(effort);
}

/// Agent detail with every effort of a model of the catalog.
pub(crate) fn scene_agent_efforts(state: &mut AppState) {
    codex_agent(state, "gpt-6.3-astra", "persistent");
}

/// Agent detail without an effort, which leaves it to the harness.
pub(crate) fn scene_agent_default_effort(state: &mut AppState) {
    codex_agent(state, "gpt-6.3-astra", "");
    let value = state.entity_editor.form_value.as_object_mut();
    value.map(|value| value.remove("effort"));
}

/// Agent detail with a model that the catalog doesn't list, which has the efforts of its harness.
pub(crate) fn scene_agent_unlisted_model(state: &mut AppState) {
    codex_agent(state, "gpt-next", "high");
}

fn demo_revisions(kind: &str, identifier: &str) -> Vec<ConfigurationRevisionSummary> {
    [
        (18, Some("Alex"), "2026-12-10T17:48:00Z"),
        (15, Some("grace"), "2026-12-07T09:12:00Z"),
        (9, None, "2026-12-01T14:30:00Z"),
    ]
    .map(|(number, actor, time)| ConfigurationRevisionSummary {
        number,
        actor: actor.map(str::to_owned),
        time: time.to_owned(),
        message: None,
        entities: vec![ConfigurationEntityKey::new(kind, identifier)],
        existing: Vec::new(),
    })
    .to_vec()
}

/// Workers list showing Local, SSH/Hetzner, Cloudflare workers, live slots, preflight statuses, and 2 removed
/// workers, of which one still runs an attempt.
pub(crate) fn scene_workers(state: &mut AppState) {
    seed_full_mode_base(state);
    if let Some(overview) = &mut state.overview {
        let mut needs = overview.needs_you().to_vec();
        needs.push(removed_worker("need-worker-1", "retired-1", 0));
        needs.push(removed_worker("need-worker-2", "old-build-box", 1));
        overview.set_attention(needs, vec![]);
    }
    state.sync_attention();
    state.route = Route::Workers;
}

/// 6. Worker detail showing live machines, provisioning backoff alert, preflight checks, and findings.
pub(crate) fn scene_worker_detail(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::WorkerDetail {
        worker: "eu-hetzner-1".to_owned(),
    };
    let worker_val = json!({
        "name": "eu-hetzner-1",
        "kind": "ssh",
        "max_concurrent_attempts": 6,
        "destination": "usine@worker-eu-1.internal",
        "port": 22,
        "identity_file": "~/.ssh/usine_ed25519",
        "root": "/var/lib/usine",
        "gateway": {
            "domain": "gw.usine.internal",
            "destination": "gateway@gw.usine.internal",
            "admin_port": 8443,
            "admin_token_env": "USINE_GATEWAY_TOKEN",
            "llm_providers": ["primary-provider"]
        },
        "container": {
            "image": "ghcr.io/acme/usine-runner:2026.12",
            "cpus": 4.0,
            "memory_mib": 8192,
            "pids": 1024,
            "shm_size_mib": 512,
            "tmpfs_size_mib": 1024
        },
        "provisioner": {
            "provider": "hetzner",
            "server_type": "cpx41",
            "location": "fsn1",
            "image": "ubuntu-24.04",
            "token_env": "HCLOUD_TOKEN"
        }
    });
    let worker_yaml = "\
name: eu-hetzner-1
kind: ssh
max_concurrent_attempts: 6
destination: usine@worker-eu-1.internal
port: 22
root: /var/lib/usine
"
    .to_owned();
    load_editor_entity(
        &mut state.entity_editor,
        "worker",
        "eu-hetzner-1",
        worker_val,
        worker_yaml,
        18,
        false,
    );
    state.entity_editor.revisions = demo_revisions("worker", "eu-hetzner-1");
    for entry in &mut state.desk.running {
        entry.attempt.worker = "eu-hetzner-1".to_owned();
    }
}

/// 7. Instance Settings with loaded `usine.yaml`, runtime status, unassigned repo, providers, and server upgrade available.
pub(crate) fn scene_instance_settings(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceSettings;
    let settings_val = json!({
        "version": 2,
        "settings": {
            "ci_poll_interval": 45,
            "max_children": 8,
            "max_attempt_minutes": 45,
            "max_attempt_tokens": 400000,
            "max_background_wait_minutes": 15,
            "max_reattach_minutes": 60,
            "output_retention_days": 30,
            "allow_usage_credits": false,
            "web_pages": "all",
            "upgrade_channel": "latest",
            "upgrade_mode": "propose",
            "supervisor": {
                "harness": "primary-harness",
                "model": "primary-model-v2",
                "effort": "medium"
            }
        },
        "operator": "operator",
        "tracing": {
            "otlp_url": "http://127.0.0.1:4318/v1/traces",
            "service_name": "usine-orchestrator"
        }
    });
    let settings_yaml = "\
version: 2
settings:
  ci_poll_interval: 45
  max_children: 8
  max_attempt_minutes: 45
  max_attempt_tokens: 400000
  output_retention_days: 30
  web_pages: all
  upgrade_channel: latest
  upgrade_mode: propose
  supervisor:
    harness: primary-harness
    model: primary-model-v2
    effort: medium
operator: operator
tracing:
  otlp_url: http://127.0.0.1:4318/v1/traces
  service_name: usine-orchestrator
"
    .to_owned();
    load_editor_entity(
        &mut state.entity_editor,
        "settings",
        "instance",
        settings_val,
        settings_yaml,
        18,
        true,
    );
    state.upgrade_ui.data = Some(UpgradeView {
        running: "0.9.0".to_owned(),
        channel: "latest".to_owned(),
        mode: "propose".to_owned(),
        supported: true,
        available: Some("0.10.0".to_owned()),
        phase: "idle".to_owned(),
        target: None,
        message: None,
        outcome: Some(UpgradeOutcomeView::Good {
            previous: "0.8.4".to_owned(),
            target: "0.9.0".to_owned(),
        }),
        effect: Some(UpgradeEffectView {
            now: "7 running attempts will be interrupted, then resume.".to_owned(),
            idle: "Waits for 7 running attempts to finish. No new attempts start until then."
                .to_owned(),
        }),
        attempts: None,
    });
}

/// The same page while an upgrade restarts the server.
pub(crate) fn scene_instance_settings_upgrading(state: &mut AppState) {
    scene_instance_settings(state);
    state.sse_live = false;
    if let Some(upgrade) = &mut state.upgrade_ui.data {
        upgrade.phase = "installing".to_owned();
        upgrade.target = Some("0.10.0".to_owned());
        upgrade.message =
            Some("Upgrading to 0.10.0. Reconnects automatically after the restart.".to_owned());
    }
}

/// The same page on an instance that the app can't upgrade.
pub(crate) fn scene_instance_settings_upgrade_unsupported(state: &mut AppState) {
    scene_instance_settings(state);
    if let Some(upgrade) = &mut state.upgrade_ui.data {
        upgrade.supported = false;
        upgrade.available = None;
        upgrade.outcome = None;
        upgrade.effect = None;
    }
}

fn existing(kind: &str, identifier: &str, project: Option<&str>) -> ExistingEntityView {
    ExistingEntityView {
        key: ConfigurationEntityKey::new(kind, identifier),
        project: project.map(str::to_owned),
    }
}

/// Instance Configuration History showing day-grouped revisions, with the diff of a changed
/// persona open. Revision 14 names entities that no longer exist.
pub(crate) fn scene_history(state: &mut AppState) {
    seed_full_mode_base(state);
    state.route = Route::InstanceHistory;
    state.history_ui.revisions = vec![
        ConfigurationRevisionSummary {
            number: 18,
            actor: Some("operator".to_owned()),
            time: "2026-12-10T17:10:00Z".to_owned(),
            message: Some("Ask coding-agent to verify each invariant".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "coding-agent")],
            existing: vec![existing("agent", "coding-agent", None)],
        },
        ConfigurationRevisionSummary {
            number: 17,
            actor: Some("grace".to_owned()),
            time: "2026-12-10T13:25:00Z".to_owned(),
            message: Some("Add acme/cli repository to Core project".to_owned()),
            entities: vec![ConfigurationEntityKey::new("project", "core")],
            existing: vec![existing("project", "core", Some("core"))],
        },
        ConfigurationRevisionSummary {
            number: 16,
            actor: Some("operator".to_owned()),
            time: "2026-12-09T19:40:00Z".to_owned(),
            message: Some("Enable OTLP tracing export on instance settings".to_owned()),
            entities: vec![ConfigurationEntityKey::new("settings", "instance")],
            existing: vec![existing("settings", "instance", None)],
        },
        ConfigurationRevisionSummary {
            number: 15,
            actor: Some("operator".to_owned()),
            time: "2026-12-06T11:05:00Z".to_owned(),
            message: Some("Provision eu-hetzner-1 SSH worker".to_owned()),
            entities: vec![ConfigurationEntityKey::new("worker", "eu-hetzner-1")],
            existing: vec![existing("worker", "eu-hetzner-1", None)],
        },
        ConfigurationRevisionSummary {
            number: 14,
            actor: Some("grace".to_owned()),
            time: "2026-12-06T09:30:00Z".to_owned(),
            message: Some("Remove the docs agent and its loop".to_owned()),
            entities: vec![
                ConfigurationEntityKey::new("agent", "docs-agent"),
                ConfigurationEntityKey::new("loop", "core/docs"),
            ],
            existing: Vec::new(),
        },
    ];
    let [before, after] =
        [("medium", PERSONA_BEFORE), ("high", PERSONA_AFTER)].map(|(effort, persona)| {
            let frontmatter =
                format!("harness: primary-harness\nmodel: primary-model-v2\neffort: {effort}\n");
            let value = json!({
                "name": "coding-agent",
                "harness": "primary-harness",
                "model": "primary-model-v2",
                "effort": effort,
                "persona": persona,
            });
            (value, format!("---\n{frontmatter}---\n{persona}"))
        });
    state.history_ui.expanded.insert(18);
    state.history_ui.details.insert(
        18,
        ConfigurationRevisionView {
            number: 18,
            actor: Some("operator".to_owned()),
            time: "2026-12-10T17:10:00Z".to_owned(),
            message: Some("Ask coding-agent to verify each invariant".to_owned()),
            entities: vec![ConfigurationEntityKey::new("agent", "coding-agent")],
            changes: vec![ConfigurationRevisionChange {
                key: ConfigurationEntityKey::new("agent", "coding-agent"),
                before: Some(before.0),
                after: Some(after.0),
                position: None,
                before_text: Some(before.1),
                after_text: Some(after.1),
            }],
            can: Some(ConfigurationRevisionCan {
                revert_configuration_revision: Can::allowed(),
            }),
        },
    );
}

/// The same history for a member whose token can't call the revert.
pub(crate) fn scene_history_read_only(state: &mut AppState) {
    scene_history(state);
    if let Some(revision) = state.history_ui.details.get_mut(&18) {
        revision.can = Some(ConfigurationRevisionCan {
            revert_configuration_revision: Can::refused(Message {
                code: "access.denied".to_owned(),
                message: "This token can't call operator.revertConfigurationRevision.".to_owned(),
                ..Message::default()
            }),
        });
    }
}
