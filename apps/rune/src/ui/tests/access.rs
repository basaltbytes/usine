use rune::{Key, KeyEvent, Runtime, TextEdit};
use tokio::sync::mpsc::UnboundedReceiver;
use usine_rune_core::api::types::{
    Can, FactoryOverview, InstanceCan, Message, PermissionGrant, PermissionScope, RunCan,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::{build_scene_runtime, collect_visible_text};
use crate::commands::ids;
use crate::state::{AppState, Route, RunDrawerTab, RunState};
use crate::ui::tests::{open_page, run};

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("missing {key}"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
}

fn refresh(rt: &mut Runtime<AppState>) {
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn reader(state: &mut AppState) {
    state.session_loaded = true;
    state.session_permissions = vec![PermissionGrant {
        permission: "read".into(),
        scope: PermissionScope::Project {
            project: "core".into(),
        },
    }];
    state.session_can = Some(InstanceCan::default());
}

fn project_posting(state: &mut AppState, permission: Can) {
    state
        .projects
        .get_mut("core")
        .unwrap()
        .can
        .as_mut()
        .unwrap()
        .converse = permission;
}

fn finish_revoked_picker(rt: &mut Runtime<AppState>, rx: &mut UnboundedReceiver<AppCommand>) {
    rt.resolve_file_dialog_files(Some(vec!["private.txt".into()]))
        .unwrap();
    refresh(rt);
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::ReadAttachments { .. }))
    );
}

fn writable_thread(scene: &str) -> (Runtime<AppState>, UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_scene_runtime(scene);
    reader(&mut rt.state);
    rt.state.conversation_status =
        Some(serde_json::from_value(serde_json::json!({"state":"ready"})).unwrap());
    project_posting(&mut rt.state, Can::allowed());
    rt.state.session_can.as_mut().unwrap().converse = Can::allowed();
    refresh(&mut rt);
    (rt, rx)
}

#[test]
fn new_conversation_selects_only_writable_scopes_and_rechecks_an_open_picker() {
    let (mut rt, mut rx) = build_scene_runtime("conversations");
    reader(&mut rt.state);
    rt.state.start_new_conversation_view(false);
    refresh(&mut rt);
    assert!(rt.find("conv-scope-core").is_some());
    assert!(rt.find("conv-scope-instance").is_none());
    assert_eq!(
        rt.state.default_new_conversation_scope().as_deref(),
        Some("core")
    );
    click(&mut rt, "attach-files");
    while rx.try_recv().is_ok() {}

    let mut overview = rt.state.overview.clone().unwrap();
    let FactoryOverview::Ready { projects, .. } = &mut overview else {
        panic!("expected a configured instance");
    };
    projects[0].can.as_mut().unwrap().converse = Can::denied();
    rt.update(|state, tx| state.apply_backend_event(BackendEvent::OverviewLoaded(overview), tx));
    finish_revoked_picker(&mut rt, &mut rx);
    assert!(rt.find("conv-scope-core").is_none());
    assert!(rt.find("conv-new-input").is_none());
    assert!(rt.find("attach-files").is_none());
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "Read only. Posting needs operate access on a project")
    );

    rt.state.session_can.as_mut().unwrap().converse = Can::allowed();
    refresh(&mut rt);
    assert!(rt.find("conv-scope-instance").is_some());
    assert!(rt.find("conv-scope-core").is_none());
    assert!(rt.find("conv-new-input").is_some());
    assert!(rt.find("attach-files").is_some());
    assert_eq!(rt.state.default_new_conversation_scope(), None);
}

#[test]
fn reply_and_steer_recheck_project_access_when_the_picker_closes_even_with_instance_posting() {
    for (scene, input) in [
        ("conversations", "conv-composer-input"),
        ("run-drawer", "run-drawer-steer-input"),
    ] {
        let (mut rt, mut rx) = writable_thread(scene);
        assert!(rt.find(input).is_some(), "{scene}");
        click(&mut rt, "attach-files");
        project_posting(&mut rt.state, Can::denied());
        finish_revoked_picker(&mut rt, &mut rx);
        assert!(
            collect_visible_text(&rt)
                .iter()
                .any(|t| t == "Read only. Posting needs operate access on Core"),
            "{scene}"
        );
        assert!(rt.find(input).is_none());
        assert!(rt.find("attach-files").is_none());
    }
}

#[test]
fn losing_membership_makes_project_and_instance_replies_and_steer_read_only() {
    for (scene, instance, input, scope) in [
        ("conversations", false, "conv-composer-input", "Core"),
        ("conversations", true, "conv-composer-input", "Instance"),
        ("run-drawer", false, "run-drawer-steer-input", "Core"),
    ] {
        let (mut rt, _rx) = writable_thread(scene);
        if instance {
            rt.state
                .active_conversation
                .as_mut()
                .unwrap()
                .conversation
                .scope = serde_json::json!({"_tag": "Instance"});
            refresh(&mut rt);
        }
        assert!(rt.find(input).is_some(), "{scene} {scope}");
        let session = serde_json::from_value(serde_json::json!({
            "member": null,
            "permissions": rt.state.session_permissions,
            "can": rt.state.session_can,
        }))
        .unwrap();
        rt.update(|state, tx| state.apply_backend_event(BackendEvent::SessionLoaded(session), tx));
        refresh(&mut rt);
        assert!(rt.find(input).is_none(), "{scene} {scope}");
        assert!(rt.find("attach-files").is_none());
        assert!(collect_visible_text(&rt).contains(&format!(
            "Read only. Posting needs operate access on {scope}"
        )));
    }
}

#[test]
fn new_conversation_rechecks_the_selected_project_before_sending() {
    let (mut rt, mut rx) = writable_thread("conversations");
    rt.state.start_new_conversation_view(false);
    refresh(&mut rt);
    click(&mut rt, "conv-scope-core");
    rt.state.new_conversation_input = TextEdit::new("Start here");
    refresh(&mut rt);
    while rx.try_recv().is_ok() {}

    project_posting(&mut rt.state, Can::denied());
    click(&mut rt, "conv-new-send");
    assert!(rx.try_recv().is_err());

    project_posting(&mut rt.state, Can::allowed());
    refresh(&mut rt);
    click(&mut rt, "conv-new-send");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CreateConversation { project: Some(project), .. }) if project == "core")
    );
}

#[test]
fn reply_rechecks_project_access_before_sending() {
    let (mut rt, mut rx) = writable_thread("conversations");
    rt.state.composer_input = TextEdit::new("Reply");
    refresh(&mut rt);

    project_posting(&mut rt.state, Can::denied());
    click(&mut rt, "conv-send-btn");
    assert!(rx.try_recv().is_err());

    project_posting(&mut rt.state, Can::allowed());
    refresh(&mut rt);
    click(&mut rt, "conv-send-btn");
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::SendConversationMessage { .. })
    ));
}

#[test]
fn drawer_steer_rechecks_project_access_before_sending() {
    let (mut rt, mut rx) = writable_thread("run-drawer");
    rt.state.run_drawer.as_mut().unwrap().steer_input = TextEdit::new("Steer");
    refresh(&mut rt);

    project_posting(&mut rt.state, Can::denied());
    click(&mut rt, "run-drawer-steer-send");
    assert!(rx.try_recv().is_err());

    project_posting(&mut rt.state, Can::allowed());
    refresh(&mut rt);
    click(&mut rt, "run-drawer-steer-send");
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::CreateConversation {
            anchor: Some(_),
            ..
        })
    ));
}

#[test]
fn an_instance_thread_stays_read_only_with_only_project_posting_access() {
    let (mut rt, _rx) = build_scene_runtime("conversations");
    reader(&mut rt.state);
    rt.state
        .active_conversation
        .as_mut()
        .unwrap()
        .conversation
        .scope = serde_json::json!({"_tag": "Instance"});
    refresh(&mut rt);
    assert!(
        collect_visible_text(&rt)
            .iter()
            .any(|t| t == "Read only. Posting needs operate access on Instance")
    );
    assert!(rt.find("conv-composer-input").is_none());
    assert!(rt.find("attach-files").is_none());

    rt.state.session_can.as_mut().unwrap().converse = Can::allowed();
    refresh(&mut rt);
    assert!(rt.find("conv-composer-input").is_some());
    assert!(rt.find("attach-files").is_some());
}

#[test]
fn new_panel_skips_a_read_only_active_project() {
    let (mut rt, _rx) = build_scene_runtime("conversations");
    reader(&mut rt.state);
    rt.state.route = Route::Board {
        project: "core".into(),
    };
    project_posting(&mut rt.state, Can::denied());
    rt.state.session_can.as_mut().unwrap().converse = Can::allowed();
    rt.state.start_new_conversation_view(true);
    refresh(&mut rt);
    assert_eq!(rt.state.default_new_conversation_scope(), None);
    assert!(rt.find("panel-new-conv-input").is_some());
    rt.state.server.member_login = None;
    refresh(&mut rt);
    assert!(rt.find("panel-new-conv-input").is_none());
    assert!(rt.find("attach-files").is_none());
}

fn run_can(state: &mut AppState) -> &mut RunCan {
    &mut state
        .active_run
        .as_mut()
        .unwrap()
        .detail
        .as_mut()
        .unwrap()
        .run
        .can
}

#[test]
fn live_session_controls_follow_intervene_on_the_run_page_and_drawer() {
    for scene in ["run", "run-drawer"] {
        let (mut rt, _rx) = build_scene_runtime(scene);
        reader(&mut rt.state);
        if let Some(drawer) = &mut rt.state.run_drawer {
            drawer.tab = RunDrawerTab::Transcript;
        }
        run_can(&mut rt.state).intervene = Can::denied();
        refresh(&mut rt);
        assert!(rt.find("session-composer-input").is_none());
        assert!(rt.find("session-composer-interrupt").is_none());
        run_can(&mut rt.state).intervene = Can::allowed();
        refresh(&mut rt);
        assert!(rt.find("session-composer-input").is_some(), "{scene}");
        assert!(rt.find("session-composer-interrupt").is_some(), "{scene}");
    }
}

#[test]
fn live_session_rechecks_intervention_access_before_sending() {
    let (mut rt, mut rx) = build_scene_runtime("run");
    rt.state.active_run.as_mut().unwrap().composer_input = TextEdit::new("Continue");
    refresh(&mut rt);

    run_can(&mut rt.state).intervene = Can::denied();
    click(&mut rt, "session-composer-send");
    assert!(rx.try_recv().is_err());

    run_can(&mut rt.state).intervene = Can::allowed();
    refresh(&mut rt);
    click(&mut rt, "session-composer-send");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::Intervene { .. })));
}

#[test]
fn switching_runs_blocks_a_stale_cancel_confirmation_even_when_cancel_is_allowed() {
    let (mut rt, mut rx) = build_scene_runtime("run-drawer");
    click(&mut rt, "run-drawer-actions-more");
    click(&mut rt, "run-drawer-more-cancel");
    refresh(&mut rt);

    let mut detail = rt.state.active_run.take().unwrap().detail.unwrap();
    detail.run.id = "run-143".into();
    detail.run.can.cancel = Can::allowed();
    run(&mut rt.state, ids::RUN_OPEN.on(detail.run.id.clone()));
    rt.state.active_run = Some(RunState::from_detail(detail));
    click(&mut rt, "run-drawer-more-cancel");
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::RunAction { .. }))
    );
}

#[test]
fn revoking_cancel_blocks_an_armed_confirmation_and_shows_other_actions() {
    let (mut rt, mut rx) = build_scene_runtime("run-drawer");
    click(&mut rt, "run-drawer-actions-more");
    click(&mut rt, "run-drawer-more-cancel");
    refresh(&mut rt);

    let can = run_can(&mut rt.state);
    can.cancel = Can::denied();
    can.approve = Can::allowed();
    click(&mut rt, "run-drawer-more-cancel");
    assert!(rx.try_recv().is_err());
    refresh(&mut rt);
    assert!(rt.find("run-drawer-more-cancel").is_none());
    assert!(rt.find("run-drawer-action-approve").is_some());
}

#[test]
fn empty_run_actions_show_the_first_access_refusal_and_ignore_state_refusals() {
    for scene in ["run", "run-drawer"] {
        let (mut rt, _rx) = build_scene_runtime(scene);
        reader(&mut rt.state);
        let refused = |code: &str, message: &str| {
            Can::refused(Message {
                code: code.into(),
                message: message.into(),
                ..Message::default()
            })
        };
        *run_can(&mut rt.state) = RunCan {
            approve: refused("run.closed", "Already closed."),
            cancel: refused("access.denied", "You need operate access."),
            intervene: refused("access.denied", "Cannot intervene."),
            ..RunCan::default()
        };
        refresh(&mut rt);
        let texts = collect_visible_text(&rt);
        assert!(
            texts.iter().any(|t| t == "You need operate access."),
            "{scene}"
        );
        assert!(
            !texts
                .iter()
                .any(|t| t == "Cannot intervene." || t == "Already closed.")
        );

        run_can(&mut rt.state).cancel = Can::allowed();
        refresh(&mut rt);
        let prefix = if scene == "run" { "run-page" } else { scene };
        click(&mut rt, &format!("{prefix}-actions-more"));
        let texts = collect_visible_text(&rt);
        assert!(texts.iter().any(|t| t == "Cancel run"));
        assert!(!texts.iter().any(|t| t == "Cannot intervene."));

        run_can(&mut rt.state).cancel = Can::denied();
        run_can(&mut rt.state).intervene = Can::denied();
        refresh(&mut rt);
        assert!(
            !collect_visible_text(&rt)
                .iter()
                .any(|t| t == "Already closed.")
        );
    }
}

#[test]
fn losing_overview_access_keeps_unsaved_edits_until_tokens_replace_them() {
    for scene in ["agent-detail", "loops-drawer"] {
        let (mut rt, _rx) = build_scene_runtime(scene);
        rt.state.show_tabs();
        if scene == "loops-drawer" {
            click(&mut rt, "drawer-trig-without-rm-blocked");
        } else {
            rt.state.entity_editor.editing = true;
            rt.state.entity_editor.dirty = true;
        }
        let original_route = rt.state.route.clone();
        rt.state.session_loaded = true;
        rt.state.session_permissions.clear();
        refresh(&mut rt);

        click(&mut rt, "no-access-tokens");
        if scene == "loops-drawer" {
            // The tokens open in a tab of their own.
            assert!(rt.state.loops_ui.has_unsaved_changes());
        } else {
            assert_eq!(rt.state.route, original_route);
            rt.update(|state, tx| {
                assert!(super::on_key(state, &KeyEvent::from(Key::Escape), tx));
            });
            refresh(&mut rt);
            assert!(rt.find("leave-guard-discard-btn").is_none());
            assert!(rt.state.entity_editor.has_unsaved_changes());

            click(&mut rt, "nav-tokens");
            refresh(&mut rt);
            click(&mut rt, "leave-guard-discard-btn");
        }
        assert_eq!(rt.state.route, Route::Tokens);
        assert!(rt.find("tokens-content").is_some());
    }
}

#[test]
fn losing_overview_access_limits_the_shell_to_tokens_and_connections() {
    let (mut rt, _rx) = build_scene_runtime("run-drawer");
    reader(&mut rt.state);
    refresh(&mut rt);
    assert!(rt.find("nav-overview").is_some());
    assert!(rt.find("run-drawer").is_some());
    assert!(rt.state.can_access_route(&Route::Overview));

    rt.state.session_permissions.clear();
    refresh(&mut rt);
    assert!(!rt.state.can_access_route(&Route::Overview));
    assert!(rt.state.can_access_route(&Route::Tokens));
    let texts = collect_visible_text(&rt);
    assert!(texts.iter().any(|t| t == "No project access"));
    assert!(texts.iter().any(|t| t == "Ask an instance admin to grant you a role. You can still manage your tokens or sign out."));
    for hidden in [
        "nav-overview",
        "nav-project-core",
        "section-conversations",
        "sidebar-account",
        "run-drawer",
        "toolbar-palette",
    ] {
        assert!(rt.find(hidden).is_none(), "{hidden}");
    }
    rt.key(super::shortcut('k'));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.palette_open);
    assert!(rt.find("nav-tokens").is_some());
    click(&mut rt, "no-access-tokens");
    assert_eq!(rt.state.route, Route::Tokens);
    assert!(rt.find("tokens-content").is_some());
    click(&mut rt, "sidebar-connections-btn");
    assert!(rt.state.connections_modal_open);
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.connections_modal_open);
}

/// Catches a settings page with two refresh buttons or none, and a button that doesn't read the page
/// again. Only a session without access to Overview has no toolbar.
#[test]
fn a_settings_page_has_one_refresh_button_for_each_session() {
    let grant = |permission: &str, scope| PermissionGrant {
        permission: permission.to_owned(),
        scope,
    };
    let project = || PermissionScope::Project {
        project: "core".to_owned(),
    };
    let admin = vec![grant("admin", PermissionScope::Instance)];
    let reads = vec![grant("read", project())];
    let operates = vec![grant("operate", project())];
    let history = Route::ProjectHistory {
        project: "core".to_owned(),
    };
    let in_toolbar = &["RefreshAll"][..];
    let in_header = &["LoadTokens", "LoadPluginOperations"][..];
    for (scene, route, grants, expected) in [
        ("tokens", Route::Tokens, &admin, in_toolbar),
        ("tokens", Route::Tokens, &reads, in_toolbar),
        ("tokens", Route::Tokens, &operates, in_header),
        ("tokens", Route::Tokens, &vec![], in_header),
        ("plugins", Route::Plugins, &admin, in_toolbar),
        ("plugins", Route::Plugins, &reads, in_toolbar),
        ("history", Route::InstanceHistory, &admin, in_toolbar),
        ("history", history, &reads, in_toolbar),
    ] {
        let (mut rt, mut rx) = build_scene_runtime(scene);
        rt.state.session_loaded = true;
        rt.state.session_permissions.clone_from(grants);
        rt.state.route = route.clone();
        refresh(&mut rt);
        while rx.try_recv().is_ok() {}

        let buttons: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| e.role == "button" && !e.disabled)
            .filter(|e| e.accessible_name.as_deref() == Some("Refresh"))
            .map(|e| e.path)
            .collect();
        let [button] = &buttons[..] else {
            panic!("{route:?} with {grants:?}: {buttons:?}");
        };
        rt.click(button);
        let sent: Vec<_> = std::iter::from_fn(|| rx.try_recv().ok())
            .map(|command| format!("{command:?}"))
            .collect();
        assert_eq!(sent, expected, "{route:?} with {grants:?}");
    }
}

/// Catches a parent in the trail that looks like a link and does nothing, on a page that the
/// member can't open.
#[test]
fn every_link_in_the_trail_opens_a_page() {
    let routes = [
        Route::ProjectRepository {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
        },
        Route::AgentDetail {
            agent: "coding-agent".to_owned(),
        },
    ];
    for (route, expected) in routes.into_iter().zip([1, 0]) {
        let (mut rt, _rx) = build_scene_runtime("overview");
        reader(&mut rt.state);
        open_page(&mut rt.state, route.clone());
        refresh(&mut rt);
        let links: Vec<String> = rt
            .elements()
            .into_iter()
            .filter(|e| e.role == "button" && e.path.contains("breadcrumbs-"))
            .map(|e| e.path)
            .collect();
        assert_eq!(links.len(), expected, "{route:?}: {links:?}");
        for link in links {
            rt.click(&link);
            assert_ne!(rt.state.route, route, "{link}");
        }
    }
}
