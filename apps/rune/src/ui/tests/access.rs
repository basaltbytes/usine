use rune::Runtime;
use usine_rune_core::api::types::{
    Can, FactoryOverview, InstanceCan, Message, PermissionGrant, PermissionScope, RunCan,
};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::{build_scene_runtime, collect_visible_text};
use crate::state::{AppState, Route, RunDrawerTab};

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
    rt.resolve_file_dialog_files(Some(vec!["private.txt".into()]))
        .unwrap();
    refresh(&mut rt);
    assert!(
        !std::iter::from_fn(|| rx.try_recv().ok())
            .any(|cmd| matches!(cmd, AppCommand::ReadAttachments { .. }))
    );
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
fn project_threads_and_steer_require_project_access_even_with_instance_posting() {
    for (scene, input) in [
        ("conversations", "conv-composer-input"),
        ("run-drawer", "run-drawer-steer-input"),
    ] {
        let (mut rt, _rx) = build_scene_runtime(scene);
        reader(&mut rt.state);
        rt.state.conversation_status =
            Some(serde_json::from_value(serde_json::json!({"state":"ready"})).unwrap());
        rt.state.session_can.as_mut().unwrap().converse = Can::allowed();
        project_posting(&mut rt.state, Can::denied());
        refresh(&mut rt);
        assert!(
            collect_visible_text(&rt)
                .iter()
                .any(|t| t == "Read only. Posting needs operate access on Core"),
            "{scene}"
        );
        assert!(rt.find(input).is_none());
        assert!(rt.find("attach-files").is_none());

        project_posting(&mut rt.state, Can::allowed());
        refresh(&mut rt);
        assert!(rt.find(input).is_some(), "{scene}");
        assert!(rt.find("attach-files").is_some());
    }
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
        "nav-conversations",
        "nav-sign-out",
        "run-drawer",
        "toolbar-palette",
    ] {
        assert!(rt.find(hidden).is_none(), "{hidden}");
    }
    assert!(rt.find("nav-tokens").is_some());
    click(&mut rt, "no-access-tokens");
    assert_eq!(rt.state.route, Route::Tokens);
    assert!(rt.find("tokens-content").is_some());
    click(&mut rt, "sidebar-connections-btn");
    assert!(rt.state.connections_modal_open);
}
