//! The commands that open pages, and the targets that they read.

use usine_rune_core::api::types::{
    Can, ConfigurationEntityCan, ConfigurationEntityKey, ConfigurationEntityView,
    ExistingEntityView, PermissionScope, RunAgainResult, RunStateView,
};
use usine_rune_core::commands::RunActionKind;

use super::*;
use crate::commands::{history_target, ids, page_call};
use crate::ui::shell::tabs::tab_key;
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
        // A run and a repository of no known project go by the repository in its place.
        Route::RunDetail {
            project: Some(repository()),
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
        Route::ProjectRepository {
            project: repository(),
            repository: repository(),
        },
        Route::ProjectAccess { project: project() },
        Route::ProjectBinding {
            project: project(),
            binding: "team/ada".to_owned(),
        },
        // The name of a binding or a rule can hold any text.
        Route::ProjectBinding {
            project: project(),
            binding: "/ops/admin".to_owned(),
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
        Route::InstanceRule {
            rule: "CI//CD/".to_owned(),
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
        Route::InstanceBinding {
            binding: "/ops/admin".to_owned(),
        },
        Route::InstanceBinding {
            binding: "ops%2Fadmin%25".to_owned(),
        },
        Route::InstanceHistory,
        Route::Tokens,
        Route::AppSettings,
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
    let of_rule = history_target(None, "rule", "CI//CD/").to_string();
    for (call, page, kind, identifier) in [
        (of_loop, project, "loop", "core/implement"),
        (&of_plugin, Route::InstanceHistory, "plugin", "@acme/sync"),
        (&of_rule, Route::InstanceHistory, "rule", "CI//CD/"),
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

/// Catches a binding that its row and its **View history** can't open, because its name starts with
/// the slash that separates the parts of a target.
#[test]
fn a_binding_with_a_leading_slash_opens_from_access_with_its_history() {
    let (mut rt, mut sent) = open("access", Value::Null);
    let configuration = rt.state.configuration.as_mut().expect("configuration");
    let mut bindings = configuration.bindings.iter_mut();
    let binding = bindings.find(|b| matches!(b.scope, PermissionScope::Instance));
    binding.expect("binding of the instance").name = "/ops/admin".to_owned();
    rt.invalidate();
    frame(&mut rt);
    sent_commands(&mut sent);

    rt.click("access-binding-row-_ops_admin");
    frame(&mut rt);
    let page = Route::InstanceBinding {
        binding: "/ops/admin".to_owned(),
    };
    assert_eq!(rt.state.route, page);
    assert!(sent_commands(&mut sent).iter().any(|cmd| matches!(
        cmd,
        AppCommand::LoadConfigurationEntity { identifier, .. } if identifier == "/ops/admin"
    )));

    let loaded = BackendEvent::ConfigurationEntityLoaded {
        kind: "binding".to_owned(),
        identifier: "/ops/admin".to_owned(),
        result: Ok(ConfigurationEntityView {
            key: ConfigurationEntityKey::new("binding", "/ops/admin"),
            value: json!({
                "name": "/ops/admin", "member": 1001, "role": "admin",
                "scope": { "_tag": "Instance" },
            }),
            text: String::new(),
            number: 1,
            quarantine: None,
            can: None,
        }),
    };
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    rt.click("entity-view-history-binding-_ops_admin");
    frame(&mut rt);
    assert_eq!(rt.state.route, Route::InstanceHistory);
    let history = &rt.state.history_ui;
    assert_eq!(history.kind_filter.as_deref(), Some("binding"));
    assert_eq!(history.identifier_filter.text, "/ops/admin");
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
    let loaded = |project_entity| BackendEvent::FlowProjectLoaded {
        project: "core".to_owned(),
        error: None,
        head_number: 1,
        project_entity,
        loop_entities: vec![implement()],
    };
    rt.update(|state, tx| state.apply_backend_event(loaded(None), tx));
    frame(&mut rt);
    let drawer = |rt: &Runtime<AppState>| rt.state.loops_ui.drawer_loop.clone();
    assert_eq!(drawer(&rt).as_deref(), Some("core/implement"));
    assert!(rt.find("flow-loop-drawer").is_some());
    // Nothing can be edited until the server says that the member can change the project.
    for field in ["drawer-edit-agent-btn", "drawer-condition-input"] {
        assert!(rt.find(field).is_none(), "{field}");
    }
    let project = ConfigurationEntityView {
        key: ConfigurationEntityKey::new("project", "core"),
        value: json!({ "id": "core" }),
        text: String::new(),
        number: 1,
        quarantine: None,
        can: Some(ConfigurationEntityCan {
            replace_configuration_entity: Can::allowed(),
            delete_configuration_entity: Can::denied(),
        }),
    };
    rt.update(|state, tx| state.apply_backend_event(loaded(Some(project)), tx));
    frame(&mut rt);
    for field in ["drawer-edit-agent-btn", "drawer-condition-input"] {
        assert!(rt.find(field).is_some(), "{field}");
    }

    let (mut rt, _sent) = open("loops", Value::Null);
    // The second time, the drawer is open already, and stays open.
    for _ in 0..2 {
        run(&mut rt.state, "loop.open:core/implement");
        assert_eq!(rt.state.route, loops);
        assert_eq!(drawer(&rt).as_deref(), Some("core/implement"));
    }
}

/// Catches a link that opens nothing for a loop that is quarantined or waits for a restart: no read
/// of the project's loops has it.
#[test]
fn a_link_to_a_loop_that_isnt_loaded_opens_its_source() {
    let (mut rt, mut sent) = open("agents", Value::Null);
    run(&mut rt.state, "loop.open:core/pending");
    sent_commands(&mut sent);
    let loaded = BackendEvent::FlowProjectLoaded {
        project: "core".to_owned(),
        error: None,
        head_number: 2,
        project_entity: None,
        loop_entities: vec![implement()],
    };
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    assert!(rt.find("flow-loop-drawer").is_none());
    assert!(rt.find("loop-source-back").is_some());
    assert_eq!(rt.state.loops_ui.source.identifier, "core/pending");
    assert!(sent_commands(&mut sent).iter().any(|command| matches!(
        command,
        AppCommand::LoadConfigurationEntity { kind, identifier }
            if kind == "loop" && identifier == "core/pending"
    )));
}

/// Catches the source of a loop that stays on screen, in its tab, over the drawer of the loop that
/// the next link opens.
#[test]
fn a_link_to_a_loop_closes_the_source_of_the_one_before() {
    let (mut rt, _sent) = open("history", Value::Null);
    let revision = &mut rt.state.history_ui.revisions[0];
    revision.entities = ["core/pending", "core/implement"]
        .map(|name| ConfigurationEntityKey::new("loop", name))
        .into();
    let existing = revision.entities.iter().map(|key| ExistingEntityView {
        key: key.clone(),
        project: Some("core".to_owned()),
    });
    revision.existing = existing.collect();
    rt.state.show_tabs();
    rt.invalidate();
    frame(&mut rt);
    let history = rt.state.workspace.selected();

    let follow = |rt: &mut Runtime<AppState>, name: &str| {
        let label = format!("Open loop: {name}");
        let mut links = rt.elements().into_iter();
        let link = links.find(|el| el.label.as_ref() == Some(&label));
        click(rt, &link.expect("a link").path);
        let loaded = BackendEvent::FlowProjectLoaded {
            project: "core".to_owned(),
            error: None,
            head_number: 2,
            project_entity: None,
            loop_entities: vec![implement()],
        };
        rt.update(|state, tx| state.apply_backend_event(loaded, tx));
        frame(rt);
    };
    follow(&mut rt, "core/pending");
    assert!(rt.find("loop-source-back").is_some());

    click(&mut rt, &tab_key(history));
    follow(&mut rt, "core/implement");
    assert!(rt.find("loop-source-back").is_none());
    assert!(rt.find("flow-loop-drawer").is_some());
    let drawer = rt.state.loops_ui.drawer_loop.as_deref();
    assert_eq!(drawer, Some("core/implement"));
}

/// Catches a page that the confirmation holds back and then forgets, with its form.
#[test]
fn a_page_held_back_by_unsaved_changes_opens_after_discard() {
    let (mut rt, mut sent) = open("agent-detail", Value::Null);
    let before = rt.state.route.clone();
    click(&mut rt, "agent-persona-textarea-coding-agent");
    rt.paste("Answer in one line. ");
    frame(&mut rt);
    let edited = rt.state.entity_editor.form_value.clone();
    assert!(rt.state.entity_editor.dirty);
    sent_commands(&mut sent);

    rt.update(|state, tx| {
        state.run_command("binding.new:grace", tx);
    });
    frame(&mut rt);
    assert_eq!(rt.state.route, before);
    assert_eq!(rt.state.entity_editor.form_value, edited);
    assert!(sent_commands(&mut sent).is_empty());

    click(&mut rt, "leave-guard-discard-btn");
    assert!(!rt.state.entity_editor.dirty);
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

/// Runs the palette's first row for `title`.
fn pick_in_palette(rt: &mut Runtime<AppState>, title: &str) {
    press(rt, shortcut('k'));
    rt.state.palette_query = TextEdit::new(title);
    rt.state.palette_query.focused = true;
    rt.invalidate();
    frame(rt);
    press(rt, KeyEvent::from(Key::Enter));
}

fn run_page(project: &str, run: &str) -> Route {
    Route::RunDetail {
        project: Some(project.to_owned()),
        run_id: run.to_owned(),
    }
}

/// Core's board, with a run of Billing in the sidebar.
fn board_beside_a_run_of_billing() -> (Runtime<AppState>, Sent) {
    let (mut rt, mut sent) = open("sidebar", Value::Null);
    run(&mut rt.state, "nav.board:core");
    frame(&mut rt);
    sent_commands(&mut sent);
    (rt, sent)
}

fn click(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    frame(rt);
}

/// Catches a run that opens in the project on screen while its details load, and one that opens in
/// no project because a link without one opened its drawer first.
#[test]
fn the_page_of_a_loading_run_opens_in_the_project_of_its_drawer() {
    let (mut rt, _sent) = board_beside_a_run_of_billing();
    run(&mut rt.state, "run.open:billing/run-31");
    rt.invalidate();
    frame(&mut rt);
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("billing", "run-31"));

    let (mut rt, _sent) = board_beside_a_run_of_billing();
    run(&mut rt.state, "run.open:/run-31");
    rt.invalidate();
    frame(&mut rt);
    run(&mut rt.state, "run.open:billing/run-31");
    rt.invalidate();
    frame(&mut rt);
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("billing", "run-31"));
}

/// Answers the **Run again** that the app sent for `run_id` with a new run, `run-new`.
fn claim(rt: &mut Runtime<AppState>, sent: &mut Sent, run_id: &str) {
    let mut sent = sent_commands(sent).into_iter();
    let (item_key, project) = sent
        .find_map(|cmd| match cmd {
            AppCommand::RunAction {
                run_id: run,
                action: RunActionKind::RunAgain { project, .. },
            } if run == run_id => Some((None, project)),
            AppCommand::RunAgainUnchanged {
                run_id: run,
                item_key,
                project,
                ..
            } if run == run_id => Some((item_key, project)),
            _ => None,
        })
        .expect("Run again");
    let claimed = BackendEvent::RunAgainFinished {
        run_id: run_id.to_owned(),
        item_key,
        project,
        open_on_claim: true,
        result: Ok(RunAgainResult::Claimed {
            run_id: "run-new".to_owned(),
            event_id: "event-new".to_owned(),
        }),
    };
    rt.update(|state, tx| state.apply_backend_event(claimed, tx));
    frame(rt);
}

/// Catches a new run that opens in the project on screen, because the drawer of the run that it
/// repeats closed before the reply.
#[test]
fn run_again_keeps_its_project_after_the_drawer_closes() {
    let (mut rt, mut sent) = board_beside_a_run_of_billing();
    run(&mut rt.state, "run.open:billing/run-31");
    rt.invalidate();
    frame(&mut rt);
    let mut detail = crate::ui::scenes::detail::sample_run_detail();
    detail.run.id = "run-31".to_owned();
    detail.run.repository = "acme/payments".to_owned();
    detail.run.state = RunStateView::from("Succeeded");
    detail.run.can.run_again = Can::allowed();
    detail.run.pull_request_url = None;
    let loaded = BackendEvent::RunLoaded {
        detail,
        append_tail: false,
        prepend_earlier: false,
        earlier_attempt_id: None,
    };
    rt.update(|state, tx| state.apply_backend_event(loaded, tx));
    frame(&mut rt);
    click(&mut rt, "run-drawer-action-run-again");
    click(&mut rt, "run-drawer-close");
    assert!(rt.state.run_drawer.is_none());
    claim(&mut rt, &mut sent, "run-31");
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("billing", "run-new"));
}

/// Catches a new run that takes the place of another run, whose drawer opened before the reply.
#[test]
fn a_new_run_leaves_the_drawer_of_another_run_open() {
    let (mut rt, mut sent) = board_beside_a_run_of_billing();
    click(&mut rt, "card-menu-btn-acme/core#139");
    click(&mut rt, "run-again");
    run(&mut rt.state, "run.open:billing/run-31");
    rt.invalidate();
    frame(&mut rt);
    claim(&mut rt, &mut sent, "run-139");
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("billing", "run-31"));
}

/// Catches a new run that stays closed, because the drawer of the run that it repeats opened before
/// the reply.
#[test]
fn a_new_run_replaces_the_drawer_of_the_run_that_it_repeats() {
    let (mut rt, mut sent) = board_beside_a_run_of_billing();
    click(&mut rt, "card-menu-btn-acme/core#139");
    click(&mut rt, "run-again");
    run(&mut rt.state, ids::RUN_OPEN.on("core/run-139"));
    rt.invalidate();
    frame(&mut rt);
    claim(&mut rt, &mut sent, "run-139");
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("core", "run-new"));
}

/// Catches a new run that stays closed, because the drawer of another run was open already when a
/// card beside it ran its run again.
#[test]
fn a_new_run_replaces_the_drawer_that_was_open_beside_its_card() {
    let (mut rt, mut sent) = board_beside_a_run_of_billing();
    // Wide enough for a card beside the drawer.
    rt.set_viewport((2240.0, 1400.0), 1.0);
    // A row of the sidebar opens the page of its run, which would hide the board.
    run(&mut rt.state, "run.open:billing/run-31");
    rt.invalidate();
    frame(&mut rt);
    click(&mut rt, "card-menu-btn-acme/core#139");
    click(&mut rt, "run-again");
    let drawer = rt.state.run_drawer.as_ref();
    assert_eq!(drawer.map(|drawer| drawer.run_id.as_str()), Some("run-31"));
    claim(&mut rt, &mut sent, "run-139");
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("core", "run-new"));
}

/// Catches a new run that takes the project of the drawer, when a card runs the same run again
/// before the drawer has its details.
#[test]
fn run_again_on_a_card_ignores_the_project_of_the_drawer() {
    let (mut rt, mut sent) = open("sidebar", Value::Null);
    // Wide enough for a card beside the drawer.
    rt.set_viewport((2240.0, 1400.0), 1.0);
    run(&mut rt.state, "nav.board:core");
    run(&mut rt.state, ids::RUN_OPEN.on("billing/run-139"));
    rt.invalidate();
    frame(&mut rt);
    sent_commands(&mut sent);
    click(&mut rt, "card-menu-btn-acme/core#139");
    click(&mut rt, "run-again");
    claim(&mut rt, &mut sent, "run-139");
    pick_in_palette(&mut rt, "Open run page");
    assert_eq!(rt.state.route, run_page("core", "run-new"));
}

/// Catches a palette that loses the panel's conversation, because it closes the panel.
#[test]
fn the_palette_opens_the_conversations_page_on_the_thread_that_it_covers() {
    let (mut rt, _sent) = open("sidebar", Value::Null);
    run(&mut rt.state, "supervisor.open:conv-2");
    rt.invalidate();
    frame(&mut rt);
    pick_in_palette(&mut rt, "Open conversations page");
    assert_eq!(rt.state.route, Route::Conversations);
    let opened = rt.state.conversation_ui.selected_conversation_id.as_deref();
    assert_eq!(opened, Some("conv-2"));
}

/// Catches a control whose pages swapped at once and now fade.
#[test]
fn a_link_that_swaps_the_pages_at_once_leaves_no_page_behind() {
    let (mut rt, _sent) = open("plugins", Value::Null);
    rt.click("plugin-configure-source-sync");
    rt.frame(1.0 / 60.0);
    assert!(matches!(rt.state.route, Route::PluginDetail { .. }));
    let mut elements = rt.elements().into_iter();
    assert!(!elements.any(|e| e.exiting && e.path.contains("plugins-list-content")));
}
