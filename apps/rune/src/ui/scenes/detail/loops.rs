mod sources;

use crate::state::{AppState, Route};
use crate::ui::loops::{
    LoopsViewMode, nodes::label_anchor_key, open_label_popover, open_loop_drawer,
};
use crate::ui::scenes::full::demo_color_mark;
use crate::ui::scenes::seed_ready_base;
use serde_json::{Value, json};
use usine_rune_core::api::types::{
    AgentConfigSummary, BrainOptionView, Can, ConfigLaneSourceView, ConfigLaneView,
    ConfigProjectView, ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationView, DeclaredLabelView, FactoryOverview, InstanceSettingsView, LoopCan,
    LoopFileView, PermissionScope, PreflightCheckView, ProjectCreateEntityCan,
    RepositoryConfigView, RoleBindingView, SupervisorSettingsView, WorkerConfigurationView,
    WorkerSlots,
};
use usine_rune_core::flow::{StoredEntity, read_flow_loop, same_label};

pub(crate) use sources::scene_loops_flow_sources;

/// The Loops page of a maintainer, who can change the project but can't delete it.
pub(crate) fn scene_loops(state: &mut AppState) {
    let create = ProjectCreateEntityCan {
        loop_entity: Can::allowed(),
        label: Can::allowed(),
    };
    let project_can = ConfigurationEntityCan {
        replace_configuration_entity: Can::allowed(),
        delete_configuration_entity: Can::denied(),
    };
    let loop_can = ConfigurationEntityCan {
        replace_configuration_entity: Can::allowed(),
        delete_configuration_entity: Can::allowed(),
    };
    seed_loops(state, create, project_can, loop_can);
}

fn seed_loops(
    state: &mut AppState,
    create: ProjectCreateEntityCan,
    project_can: ConfigurationEntityCan,
    loop_can: ConfigurationEntityCan,
) {
    seed_ready_base(state);
    if let Some(FactoryOverview::Ready { projects, .. }) = state.overview.as_mut() {
        for project in projects {
            project.can.get_or_insert_default().create_entity = create.clone();
        }
    }
    for project in state.projects.values_mut() {
        project.can.get_or_insert_default().create_entity = create.clone();
    }
    state.route = Route::Loops {
        project: "core".to_owned(),
    };
    state.capabilities = usine_rune_core::api::types::ConfigurationCapabilitiesView {
        harnesses: vec!["default".to_owned()],
        harness_details: vec![usine_rune_core::api::types::HarnessPresentationView {
            id: "default".to_owned(),
            label: "Default".to_owned(),
            mark: Some(demo_color_mark()),
            handoff: None,
            own_tools: Some("read-only".to_owned()),
        }],
        supervisor_harnesses: vec!["default".to_owned()],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };

    let decl_label = |name: &str, color: &str, desc: &str| DeclaredLabelView {
        extra: Default::default(),
        name: name.to_owned(),
        color: Some(color.to_owned()),
        description: Some(desc.to_owned()),
    };
    let lane = |name: &str, label: &str| ConfigLaneView {
        name: name.to_owned(),
        sources: vec![ConfigLaneSourceView::Label {
            label: label.to_owned(),
        }],
    };

    let implement_prompt = "Read issue #{{ item.number }} ({{ item.title }}), implement the change with targeted tests, and open a pull request describing verification steps.";
    let review_prompt = "Audit pull request #{{ item.number }} against repository guidelines, check edge cases, and report an outcome (`approved` or `needs-changes`).";
    let fix_ci_prompt = "Inspect failing CI checks or review feedback on PR #{{ item.number }}, push the fix, and re-run local checks.";

    state.configuration = Some(ConfigurationView {
        rules: Vec::new(),
        supervisor_event_turns_today: 0,
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            repositories: vec!["acme/core".to_owned()],
            lanes: vec![
                lane("Ready", "ready"),
                lane("Working", "working"),
                lane("Reviewing", "review"),
                lane("Changes requested", "changes-requested"),
                lane("Needs input", "question"),
                lane("Blocked", "blocked"),
            ],
            labels: vec![
                decl_label("ready", "0e8a16", "Ready for an automated coding attempt"),
                decl_label("working", "1d76db", "Attempt currently in progress"),
                decl_label("review", "5319e7", "Ready for automated pull request review"),
                decl_label("changes-requested", "d93f0b", "Follow-up fixes requested"),
                decl_label("ci-failed", "b60205", "Continuous integration failed on PR"),
                decl_label("approved", "0e8a16", "Review passed and ready to merge"),
                decl_label("question", "fbca04", "Waiting on operator clarification"),
                decl_label("blocked", "b60205", "Blocked by an external dependency"),
            ],
            release_branches: Vec::new(),
        }],
        bindings: vec![
            RoleBindingView {
                name: "admin-operator".to_owned(),
                member: 1,
                role: "admin".to_owned(),
                scope: PermissionScope::Instance,
            },
            RoleBindingView {
                name: "core-maintainer".to_owned(),
                member: 2,
                role: "maintainer".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            },
        ],
        loops: vec![
            LoopFileView {
                name: "core/implement".to_owned(),
                file: "loops/core/implement.md".to_owned(),
                stream: "issue".to_owned(),
                condition: Some("item.state == \"OPEN\"".to_owned()),
                label: vec!["ready".to_owned()],
                without: vec!["blocked".to_owned(), "working".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                step: "implement".to_owned(),
                agent: "coding-agent".to_owned(),
                prompt: implement_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/review".to_owned(),
                file: "loops/core/review.md".to_owned(),
                stream: "pr".to_owned(),
                condition: Some("!item.isDraft".to_owned()),
                label: vec!["review".to_owned()],
                without: vec!["blocked".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 2,
                permissions: "read".to_owned(),
                check: Some("usine/review".to_owned()),
                step: "review".to_owned(),
                agent: "reviewer-agent".to_owned(),
                prompt: review_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/fix-ci".to_owned(),
                file: "loops/core/fix-ci.md".to_owned(),
                stream: "pr".to_owned(),
                condition: None,
                label: vec!["changes-requested".to_owned(), "ci-failed".to_owned()],
                without: vec!["blocked".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                step: "fix".to_owned(),
                agent: "coding-agent".to_owned(),
                prompt: fix_ci_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/nightly-audit".to_owned(),
                file: "loops/core/nightly-audit.md".to_owned(),
                stream: "schedule".to_owned(),
                condition: Some("true".to_owned()),
                cron: Some("0 4 * * *".to_owned()),
                time_zone: Some("UTC".to_owned()),
                repositories: vec!["acme/core".to_owned()],
                approval: "required".to_owned(),
                max_cycles: 1,
                permissions: "read".to_owned(),
                step: "audit".to_owned(),
                agent: "audit-agent".to_owned(),
                prompt: "Summarize stale pull requests and open maintenance issues for the morning standup.".to_owned(),
                paused: true,
                ..LoopFileView::default()
            },
        ],
        quarantined_loops: Vec::new(),
        agents: vec![
            AgentConfigSummary {
                name: "coding-agent".to_owned(),
                file: "agents/coding-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                options: vec![BrainOptionView::effort("medium", "Medium")],
                persona: "Implements issues cleanly with unit tests.".to_owned(),
                loops: vec!["core/implement".to_owned(), "core/fix-ci".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            },
            AgentConfigSummary {
                name: "reviewer-agent".to_owned(),
                file: "agents/reviewer-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "review-model".to_owned(),
                options: vec![BrainOptionView::effort("high", "High")],
                persona: "Reviews diffs for correctness and maintainability.".to_owned(),
                loops: vec!["core/review".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            },
            AgentConfigSummary {
                name: "audit-agent".to_owned(),
                file: "agents/audit-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                options: vec![BrainOptionView::effort("low", "Low")],
                persona: "Audits repository health on schedule.".to_owned(),
                loops: vec!["core/nightly-audit".to_owned()],
                workers: None,
                model_warnings: Vec::new(),
            },
        ],
        invalid_agents: Vec::new(),
        workers: vec![
            WorkerConfigurationView {
                name: "local-worker".to_owned(),
                kind: "local".to_owned(),
                max_concurrent_attempts: 4,
                slots: Some(WorkerSlots {
                    capacity: 4,
                    leased: 1,
                }),
                prerequisites: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-08T21:40:00Z".to_owned(),
                }),
                ..WorkerConfigurationView::default()
            },
            WorkerConfigurationView {
                name: "build-arm64".to_owned(),
                kind: "ssh".to_owned(),
                max_concurrent_attempts: 2,
                destination: Some("usine@build-arm64.internal".to_owned()),
                slots: Some(WorkerSlots {
                    capacity: 2,
                    leased: 0,
                }),
                prerequisites: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-08T21:39:00Z".to_owned(),
                }),
                ..WorkerConfigurationView::default()
            },
        ],
        removed_workers: Vec::new(),
        repositories: vec![RepositoryConfigView {
            name: "acme/core".to_owned(),
            loops: vec![
                "core/implement".to_owned(),
                "core/review".to_owned(),
                "core/fix-ci".to_owned(),
                "core/nightly-audit".to_owned(),
            ],
            ..RepositoryConfigView::default()
        }],
        settings: Some(InstanceSettingsView {
            ci_poll_interval: Some(30),
            max_children: 4,
            web_pages: "essential".to_owned(),
            supervisor: Some(SupervisorSettingsView {
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                options: vec![BrainOptionView::effort("medium", "Medium")],
                own_tools: Some("read-only".to_owned()),
                unavailable: None,
            }),
            ..InstanceSettingsView::default()
        }),
    });

    let project_entity = ConfigurationEntityView {
        key: ConfigurationEntityKey::new("project", "core"),
        value: json!({
            "id": "core",
            "name": "Core",
            "repositories": ["acme/core"],
            "lanes": [
                { "name": "Ready", "sources": [{ "label": "ready" }] },
                { "name": "Working", "sources": [{ "label": "working" }] },
                { "name": "Reviewing", "sources": [{ "label": "review" }] },
                { "name": "Changes requested", "sources": [{ "label": "changes-requested" }] },
                { "name": "Needs input", "sources": [{ "label": "question" }] },
                { "name": "Blocked", "sources": [{ "label": "blocked" }] }
            ]
        }),
        text: "id: core\nname: Core\n".to_owned(),
        number: 12,
        quarantine: None,
        can: Some(project_can),
    };

    let loop_entities = vec![
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/implement"),
            value: json!({
                "name": "core/implement",
                "trigger": {
                    "on": "issue",
                    "label": ["ready"],
                    "without": ["blocked", "working"],
                    "if": "item.state == \"OPEN\""
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 3,
                "ci": {
                    "_tag": "Some",
                    "value": { "fixLoop": "core/fix-ci", "timeoutSeconds": 1800 }
                },
                "check": { "_tag": "None" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": ["ready"] },
                        "onGreen": {
                            "add": [],
                            "remove": ["working"],
                            "pullRequest": { "add": ["review"], "remove": [] }
                        },
                        "onQuestion": { "add": ["question"], "remove": ["working"] },
                        "onBlocked": { "add": ["blocked"], "remove": ["working"] }
                    }
                },
                "permissions": "write",
                "priority": { "_tag": "None" },
                "step": "implement",
                "agent": "coding-agent",
                "tools": ["tracker.get_issue"],
                "body": implement_prompt
            }),
            text: format!("---\ntrigger:\n  on: issue\n  label: [ready]\nagent: coding-agent\ntools:\n  - tracker.get_issue\n---\n\n{implement_prompt}\n"),
            number: 12,
            quarantine: None,
            can: Some(loop_can.clone()),
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/review"),
            value: json!({
                "name": "core/review",
                "trigger": {
                    "on": "pr",
                    "label": ["review"],
                    "without": ["blocked"],
                    "if": "!item.isDraft"
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 2,
                "ci": { "_tag": "None" },
                "check": { "_tag": "Some", "value": "usine/review" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": [], "remove": ["review"] },
                        "outcomes": {
                            "approved": {
                                "when": "All changes satisfy repo standards and tests pass.",
                                "add": ["approved"],
                                "remove": []
                            },
                            "needs-changes": {
                                "when": "Review found blocking bugs or missing tests.",
                                "add": ["changes-requested"],
                                "remove": []
                            }
                        },
                        "onQuestion": { "add": ["question"], "remove": [] }
                    }
                },
                "permissions": "read",
                "priority": { "_tag": "None" },
                "step": "review",
                "agent": "reviewer-agent",
                "body": review_prompt
            }),
            text: format!("---\ntrigger:\n  on: pr\n  label: [review]\nagent: reviewer-agent\n---\n\n{review_prompt}\n"),
            number: 12,
            quarantine: None,
            can: Some(loop_can.clone()),
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/fix-ci"),
            value: json!({
                "name": "core/fix-ci",
                "trigger": {
                    "on": "pr",
                    "label": ["changes-requested", "ci-failed"],
                    "without": ["blocked"]
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 3,
                "ci": {
                    "_tag": "Some",
                    "value": { "fixLoop": "core/fix-ci", "timeoutSeconds": 1800 }
                },
                "check": { "_tag": "None" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": [] },
                        "onGreen": {
                            "add": ["review"],
                            "remove": ["changes-requested", "ci-failed", "working"]
                        },
                        "onBlocked": { "add": ["blocked"], "remove": ["working"] }
                    }
                },
                "permissions": "write",
                "priority": { "_tag": "Some", "value": 10 },
                "step": "fix",
                "agent": "coding-agent",
                "body": fix_ci_prompt
            }),
            text: format!("---\ntrigger:\n  on: pr\n  label: [changes-requested, ci-failed]\nagent: coding-agent\n---\n\n{fix_ci_prompt}\n"),
            number: 12,
            quarantine: None,
            can: Some(loop_can.clone()),
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/nightly-audit"),
            value: json!({
                "name": "core/nightly-audit",
                "trigger": {
                    "on": "schedule",
                    "if": "true",
                    "cron": "0 4 * * *",
                    "tz": "UTC"
                },
                "selector": { "_tag": "None" },
                "approval": "required",
                "maxCycles": 1,
                "ci": { "_tag": "None" },
                "check": { "_tag": "None" },
                "labels": { "_tag": "None" },
                "permissions": "read",
                "priority": { "_tag": "None" },
                "step": "audit",
                "agent": "audit-agent",
                "body": "Summarize stale pull requests and open maintenance issues for the morning standup."
            }),
            text: "---\ntrigger:\n  on: schedule\n  if: \"true\"\n  cron: \"0 4 * * *\"\n  tz: UTC\nagent: audit-agent\n---\n\nSummarize stale pull requests and open maintenance issues for the morning standup.\n".to_owned(),
            number: 12,
            quarantine: None,
            can: Some(loop_can.clone()),
        },
    ];

    state.loops_ui.hydrate_from_entities(
        "core",
        12,
        Some(project_entity),
        loop_entities,
        state.configuration.as_ref(),
    );
}

/// The Loops page of a member who can only read the project.
pub(crate) fn scene_loops_read_only(state: &mut AppState) {
    let create = ProjectCreateEntityCan {
        loop_entity: Can::denied(),
        label: Can::denied(),
    };
    let denied = ConfigurationEntityCan::default();
    seed_loops(state, create, denied.clone(), denied);
    if let Some(configuration) = state.configuration.as_mut() {
        for entry in &mut configuration.loops {
            entry.can = Some(LoopCan {
                pause: Can::denied(),
                unpause: Can::denied(),
            });
        }
    }
}

pub(crate) fn scene_loops_drawer_read_only(state: &mut AppState) {
    scene_loops_read_only(state);
    open_loop_drawer(state, "core/implement");
}

pub(crate) fn scene_loops_drawer(state: &mut AppState) {
    scene_loops(state);
    open_loop_drawer(state, "core/implement");
}

pub(crate) fn scene_loops_menu(state: &mut AppState) {
    scene_loops_drawer(state);
    if let Some(FactoryOverview::Ready { web_pages, .. }) = state.overview.as_mut() {
        *web_pages = "all".into();
    }
    state.loops_ui.drawer_overlay = Some(crate::ui::loops::state::DrawerOverlay::Menu);
}

pub(crate) fn scene_loops_source(state: &mut AppState) {
    scene_loops_drawer(state);
    let id = "core/implement";
    let (stored, _) = &state.loops_ui.stored_loops[id];
    crate::ui::scenes::full::load_editor_entity(
        &mut state.loops_ui.source,
        "loop",
        id,
        stored.value.clone(),
        stored.text.clone(),
        stored.number,
        true,
    );
    state.loops_ui.source.text_mode = true;
}

pub(crate) fn scene_loops_label_edit(state: &mut AppState) {
    scene_loops(state);
    let scene = state
        .loops_ui
        .build_scene_data("core", state.configuration.as_ref());
    if let Some(ready) = scene.labels.iter().find(|l| same_label(&l.name, "ready")) {
        open_label_popover(state, Some(ready), label_anchor_key("ready"));
    }
}

pub(crate) fn scene_loops_list(state: &mut AppState) {
    scene_loops(state);
    state.loops_ui.view_mode = LoopsViewMode::List;
}

/// An issue loop, pull request loops, a schedule loop, and an active loop on a plugin's stream.
pub(crate) fn scene_loops_plugin(state: &mut AppState) {
    scene_loops(state);
    add_sentry_loop(state, SentryExample::Active);
}

/// A loop on a plugin's stream that labels the issue that its run opened, and the issue loop that
/// starts on this label. The web app's Flow test draws the same labels and loops.
pub(crate) fn scene_loops_flow_opened_issue(state: &mut AppState) {
    scene_loops(state);
    let label = |name: &str, color: &str| DeclaredLabelView {
        extra: Default::default(),
        name: name.to_owned(),
        color: Some(color.to_owned()),
        description: None,
    };
    let lanes = [
        ("Ready", "ready-for-agent"),
        ("In progress", "agent-in-progress"),
    ];
    if let Some(configuration) = state.configuration.as_mut() {
        configuration.loops.clear();
        for project in &mut configuration.projects {
            project.labels = vec![
                label("ready-for-agent", "1f883d"),
                label("agent-in-progress", "fbca04"),
            ];
            project.lanes = lanes
                .iter()
                .map(|(name, label)| ConfigLaneView {
                    name: (*name).to_owned(),
                    sources: vec![ConfigLaneSourceView::Label {
                        label: (*label).to_owned(),
                    }],
                })
                .collect();
        }
    }
    let project = state.loops_ui.stored_project.clone().map(|mut stored| {
        let lanes =
            lanes.map(|(name, label)| json!({ "name": name, "sources": [{ "label": label }] }));
        stored.value["lanes"] = json!(lanes);
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("project", "core"),
            value: stored.value,
            text: stored.text,
            number: stored.number,
            quarantine: None,
            can: stored.can,
        }
    });
    state.loops_ui.hydrate_from_entities(
        "core",
        12,
        project,
        Vec::new(),
        state.configuration.as_ref(),
    );
    add_start_dev_loop(state);
    add_sentry_loop(state, SentryExample::LabelsOpenedIssue);
}

pub(crate) fn scene_loops_drawer_opened_issue(state: &mut AppState) {
    scene_loops_flow_opened_issue(state);
    open_loop_drawer(state, SENTRY_LOOP);
}

/// A project without labels whose only loop is paused and on a plugin's stream.
pub(crate) fn scene_loops_plugin_only(state: &mut AppState) {
    scene_loops(state);
    add_sentry_loop(state, SentryExample::Paused);
    if let Some(configuration) = state.configuration.as_mut() {
        configuration
            .loops
            .retain(|entry| entry.name == SENTRY_LOOP);
        for project in &mut configuration.projects {
            project.labels.clear();
            project.lanes.clear();
        }
    }
    let ui = &mut state.loops_ui;
    ui.stored_loops.retain(|id, _| id == SENTRY_LOOP);
    ui.stored_labels.clear();
    ui.stored_lanes.clear();
}

const SENTRY_LOOP: &str = "core/triage-errors";

/// Adds an active loop that starts on `ready-for-agent`.
fn add_start_dev_loop(state: &mut AppState) {
    let condition = "item.state == \"OPEN\"";
    let prompt = "Implement issue #{{ item.number }} ({{ item.title }}) and open a pull request.";
    let view = LoopFileView {
        name: "core/start-dev".to_owned(),
        file: "loops/core/start-dev.md".to_owned(),
        stream: "github.issue".to_owned(),
        condition: Some(condition.to_owned()),
        label: vec!["ready-for-agent".to_owned()],
        repositories: vec!["acme/core".to_owned()],
        approval: "none".to_owned(),
        max_cycles: 3,
        permissions: "write".to_owned(),
        step: "implement".to_owned(),
        agent: "coding-agent".to_owned(),
        prompt: prompt.to_owned(),
        ..LoopFileView::default()
    };
    let value = json!({
        "name": view.name,
        "trigger": { "on": view.stream, "label": view.label, "if": condition },
        "selector": { "_tag": "None" },
        "approval": "none",
        "maxCycles": 3,
        "ci": { "_tag": "None" },
        "check": { "_tag": "None" },
        "labels": {
            "_tag": "Some",
            "value": {
                "onStart": { "add": ["agent-in-progress"], "remove": ["ready-for-agent"] }
            }
        },
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": view.step,
        "agent": view.agent,
        "body": prompt
    });
    let text = format!(
        "---
trigger:
  on: github.issue
  label: [ready-for-agent]
  if: {condition}
labels:
  on_start: {{ add: [agent-in-progress], remove: [ready-for-agent] }}
step: implement
agent: coding-agent
---

{prompt}
"
    );
    add_loop(state, view, value, text);
}

/// The loop on a plugin's stream in a scene.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SentryExample {
    /// It runs and changes no labels.
    Active,
    /// It's paused and changes no labels.
    Paused,
    /// It runs and adds `ready-for-agent` to the issue that its run opened.
    LabelsOpenedIssue,
}

/// Adds the loop on a plugin's stream.
fn add_sentry_loop(state: &mut AppState, example: SentryExample) {
    let condition = "item.level == \"error\"";
    let prompt = "Find the cause of {{ item.title }}. If it's a defect in this repository, open an issue for it.";
    let view = LoopFileView {
        name: SENTRY_LOOP.to_owned(),
        file: "loops/core/triage-errors.md".to_owned(),
        stream: "sentry.issue".to_owned(),
        condition: Some(condition.to_owned()),
        repositories: vec!["acme/core".to_owned()],
        approval: "none".to_owned(),
        max_cycles: 3,
        permissions: "write".to_owned(),
        step: "triage".to_owned(),
        agent: "coding-agent".to_owned(),
        prompt: prompt.to_owned(),
        paused: example == SentryExample::Paused,
        ..LoopFileView::default()
    };
    let mut value = json!({
        "name": view.name,
        "repository": { "_tag": "Some", "value": "acme/core" },
        "trigger": { "on": view.stream, "if": condition },
        "selector": { "_tag": "None" },
        "approval": "none",
        "maxCycles": 3,
        "ci": { "_tag": "None" },
        "check": { "_tag": "None" },
        "labels": { "_tag": "None" },
        "permissions": "write",
        "priority": { "_tag": "None" },
        "step": view.step,
        "agent": view.agent,
        "body": prompt
    });
    let mut effects = String::new();
    if example == SentryExample::LabelsOpenedIssue {
        let real = "The error is a defect in this repository, and you opened an issue for it.";
        let noise = "Nothing in this repository needs to change.";
        value["outcomes"] = json!({ "real": { "when": real }, "noise": { "when": noise } });
        value["effects"] = json!([{
            "use": "github.labels",
            "on": ["outcome.real"],
            "with": { "target": "opened_issue", "add": ["ready-for-agent"] }
        }]);
        effects = format!(
            "outcomes:
  real: {{ when: \"{real}\" }}
  noise: {{ when: \"{noise}\" }}
effects:
  - use: github.labels
    on: [outcome.real]
    with: {{ target: opened_issue, add: [ready-for-agent] }}
"
        );
    }
    let text = format!(
        "---
repository: acme/core
trigger:
  on: sentry.issue
  if: {condition}
{effects}step: triage
agent: coding-agent
---

{prompt}
"
    );
    add_loop(state, view, value, text);
}

/// Adds a loop to the configuration and to the project's last read.
fn add_loop(state: &mut AppState, view: LoopFileView, value: Value, text: String) {
    let id = view.name.clone();
    if let Some(configuration) = state.configuration.as_mut() {
        configuration.loops.push(view);
    }
    if let Ok(flow) = read_flow_loop(&id, &value) {
        let stored = StoredEntity {
            can: Some(ConfigurationEntityCan {
                replace_configuration_entity: Can::allowed(),
                delete_configuration_entity: Can::allowed(),
            }),
            value,
            text,
            number: 12,
        };
        state.loops_ui.stored_loops.insert(id, (stored, flow));
    }
}
