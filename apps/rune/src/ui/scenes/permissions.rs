use usine_rune_core::api::types::{Can, InstanceCan, Message, PermissionGrant, PermissionScope};

use super::desktop::scene_overview;
use super::{scene_conversations, scene_run, scene_run_drawer};
use crate::state::AppState;

fn reader(state: &mut AppState) {
    state.session_loaded = true;
    state.session_can = Some(InstanceCan::default());
    state.session_permissions = vec![PermissionGrant {
        permission: "read".into(),
        scope: PermissionScope::Project {
            project: "core".into(),
        },
    }];
    if let Some(can) = state
        .projects
        .get_mut("core")
        .and_then(|project| project.can.as_mut())
    {
        can.converse = Can::denied();
    }
}

pub(super) fn read_only_conversation(state: &mut AppState) {
    scene_conversations(state);
    reader(state);
}

pub(super) fn run_without_intervene(state: &mut AppState) {
    scene_run(state);
    reader(state);
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.run.can.intervene = Can::denied();
    }
}

pub(super) fn run_access_denied(state: &mut AppState) {
    scene_run_drawer(state);
    reader(state);
    if let Some(detail) = state
        .active_run
        .as_mut()
        .and_then(|run| run.detail.as_mut())
    {
        detail.run.can.intervene = Can::denied();
        detail.run.can.cancel = Can::refused(Message {
            code: "access.denied".into(),
            message: "You need the operate permission on core to call operator.cancel.".into(),
            ..Message::default()
        });
    }
}

pub(super) fn no_project_access(state: &mut AppState) {
    scene_overview(state);
    state.session_loaded = true;
    state.session_permissions.clear();
}
