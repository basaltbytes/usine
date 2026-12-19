use rune::Runtime;
use usine_rune_core::api::types::{Can, InstanceCan, PermissionGrant, PermissionScope};
use usine_rune_core::commands::AppCommand;

use super::{build_scene_runtime, collect_visible_text};
use crate::state::{AppState, Route};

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

    project_posting(&mut rt.state, Can::denied());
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
