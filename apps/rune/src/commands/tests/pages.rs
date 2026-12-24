//! The commands that open pages, and the targets that they read.

use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};

use super::*;
use crate::commands::{history_target, ids, page_call};
use crate::ui::tests::run;

fn pages() -> Vec<Route> {
    let project = || "core".to_owned();
    let repository = || "acme/core".to_owned();
    vec![
        Route::Overview,
        Route::Board { project: project() },
        Route::Tasks { project: project() },
        Route::TaskDetail {
            project: project(),
            repository: repository(),
            number: 142,
        },
        Route::RunDetail {
            project: Some(project()),
            run_id: "run-142".to_owned(),
        },
        Route::RunDetail {
            project: None,
            run_id: "run-142".to_owned(),
        },
        Route::Loops { project: project() },
        Route::Conversations,
        Route::NewProject,
        Route::ProjectSettings { project: project() },
        Route::ProjectRepository {
            project: project(),
            repository: repository(),
        },
        Route::ProjectAccess { project: project() },
        Route::ProjectBinding {
            project: project(),
            binding: "team/ada".to_owned(),
        },
        Route::ProjectHistory { project: project() },
        Route::Agents,
        Route::AgentDetail {
            agent: "coder".to_owned(),
        },
        Route::Workers,
        Route::WorkerDetail {
            worker: "local".to_owned(),
        },
        Route::Plugins,
        Route::PluginDetail {
            name: "@acme/sync".to_owned(),
        },
        Route::Members,
        Route::InstanceSettings,
        Route::NewInstanceRule,
        Route::InstanceRule {
            rule: "triage".to_owned(),
        },
        Route::InstanceRepository {
            repository: repository(),
        },
        Route::InstanceAccess,
        Route::InstanceBinding {
            binding: "ada".to_owned(),
        },
        Route::InstanceBinding {
            binding: "team/ada".to_owned(),
        },
        Route::InstanceHistory,
        Route::Tokens,
    ]
}

/// Catches a page whose command opens another page, or loses its project.
#[test]
fn the_command_of_a_page_opens_that_page() {
    let (mut rt, _sent) = open("agents", Value::Null);
    for page in pages() {
        // Another page of another project, so that nothing can come from the page on screen.
        rt.state.route = Route::Tasks {
            project: "other".to_owned(),
        };
        let call = page_call(&page).to_string();
        run(&mut rt.state, call.as_str());
        assert_eq!(rt.state.route, page, "{call}");
    }
    let (mut rt, _sent) = open("setup-banner", Value::Null);
    assert_ne!(rt.state.route, Route::Setup);
    run(&mut rt.state, page_call(&Route::Setup));
    assert_eq!(rt.state.route, Route::Setup);
}

/// Catches an identifier that is cut at a slash or an `@`, and a history of the wrong project.
#[test]
fn a_history_opens_in_its_project_with_the_whole_identifier() {
    let (mut rt, _sent) = open("agents", Value::Null);
    let of_loop = "history.open:loop/core/implement@core";
    assert_eq!(
        history_target(Some("core"), "loop", "core/implement").to_string(),
        of_loop
    );
    let project = Route::ProjectHistory {
        project: "core".to_owned(),
    };
    let of_plugin = history_target(None, "plugin", "@acme/sync").to_string();
    for (call, page, kind, identifier) in [
        (of_loop, project, "loop", "core/implement"),
        (&of_plugin, Route::InstanceHistory, "plugin", "@acme/sync"),
    ] {
        run(&mut rt.state, call);
        assert_eq!(rt.state.route, page);
        let history = &rt.state.history_ui;
        assert_eq!(history.project.as_deref(), page.active_project());
        assert_eq!(history.kind_filter.as_deref(), Some(kind));
        assert_eq!(history.identifier_filter.text, identifier);
    }
}

fn implement() -> ConfigurationEntityView {
    let none = json!({ "_tag": "None" });
    let value = json!({
        "name": "core/implement",
        "trigger": { "on": "schedule", "if": "true", "cron": "0 4 * * *", "tz": "UTC" },
        "selector": none, "approval": "none", "maxCycles": 1, "ci": none, "check": none,
        "labels": none, "permissions": "read", "priority": none, "step": "audit",
        "agent": "coding-agent", "body": "Implement the issue.",
    });
    ConfigurationEntityView {
        key: ConfigurationEntityKey::new("loop", "core/implement"),
        value,
        text: String::new(),
        number: 1,
        quarantine: None,
        can: None,
    }
}

/// Catches a request for a loop's drawer that is dropped while the page loads its loops.
#[test]
fn a_link_to_a_loop_opens_its_drawer_before_and_after_the_loops_load() {
    let loops = Route::Loops {
        project: "core".to_owned(),
    };
    let (mut rt, _sent) = open("agents", Value::Null);
    run(&mut rt.state, "loop.open:core/implement");
    rt.invalidate();
    frame(&mut rt);
    assert_eq!(rt.state.route, loops);
    assert!(!rt.state.loops_ui.entities_hydrated);
    let loaded = BackendEvent::FlowProjectLoaded {
        project: "core".to_owned(),
        error: None,
        head_number: 1,
        project_entity: None,
        loop_entities: vec![implement()],
    };
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    let drawer = |rt: &Runtime<AppState>| rt.state.loops_ui.drawer_loop.clone();
    assert_eq!(drawer(&rt).as_deref(), Some("core/implement"));
    assert!(rt.find("drawer-edit-agent-btn").is_some());

    let (mut rt, _sent) = open("loops", Value::Null);
    // The second time, the drawer is open already, and stays open.
    for _ in 0..2 {
        run(&mut rt.state, "loop.open:core/implement");
        assert_eq!(rt.state.route, loops);
        assert_eq!(drawer(&rt).as_deref(), Some("core/implement"));
    }
}

/// Catches a page that the confirmation holds back and then forgets, with its drawer or its form.
#[test]
fn a_page_held_back_by_unsaved_changes_opens_after_discard() {
    let held = |scene, open_page: fn(&mut Runtime<AppState>)| {
        let (mut rt, _sent) = open(scene, Value::Null);
        let before = rt.state.route.clone();
        rt.state.entity_editor.dirty = true;
        rt.invalidate();
        frame(&mut rt);
        open_page(&mut rt);
        frame(&mut rt);
        assert_eq!(rt.state.route, before);
        rt.click("entity-leave-guard-discard-btn");
        frame(&mut rt);
        assert!(!rt.state.entity_editor.dirty);
        rt
    };
    let rt = held("board", |rt| rt.click("board-card-acme/core#142"));
    let task = Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number: 142,
    };
    assert_eq!(rt.state.route, task);

    let rt = held("agent-detail", |rt| {
        rt.click("agent-ref-loop-coding-agent-0");
    });
    assert!(matches!(rt.state.route, Route::Loops { .. }));
    let drawer = rt.state.loops_ui.drawer_loop.as_deref();
    assert_eq!(drawer, Some("core/implement"));

    let rt = held("members", |rt| rt.click("member-add-binding-1002"));
    assert_eq!(rt.state.route, Route::InstanceAccess);
    let form = &rt.state.entity_editor;
    assert_eq!(form.create_kind.as_deref(), Some("binding"));
    assert_eq!(form.create_member_prefill.as_deref(), Some("grace"));
}

/// Catches a run that opens in the project on screen instead of its own, and one that its command
/// can't find because the target names only the run.
#[test]
fn a_run_page_opens_in_the_project_that_its_command_names() {
    let (mut rt, _sent) = open("board", Value::Null);
    for (target, project) in [("run-7", "core"), ("sdk/run-7", "sdk")] {
        rt.state.route = Route::Board {
            project: "core".to_owned(),
        };
        run(&mut rt.state, ids::RUN_OPEN_PAGE.on(target));
        let page = Route::RunDetail {
            project: Some(project.to_owned()),
            run_id: "run-7".to_owned(),
        };
        assert_eq!(rt.state.route, page);
    }
}
