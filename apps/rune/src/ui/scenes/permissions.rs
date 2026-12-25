use usine_rune_core::api::types::{
    BoardLaneView, BoardTaskCan, Can, InstanceCan, MergeCan, Message, PermissionGrant,
    PermissionScope, PullRequestMergeCheckView,
};

use super::desktop::scene_overview;
use super::{reads, scene_conversations, scene_run, scene_run_drawer, scene_task};
use crate::state::{AppState, MergeCheck};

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

fn access_denied(permission: &str, operation: &str) -> Can {
    Can::refused(Message {
        code: "access.denied".into(),
        message: format!("You need the {permission} permission on core to call {operation}."),
        ..Message::default()
    })
}

/// Gives the board cards the `can.move` that the server sends a reader.
fn refuse_moves(state: &mut AppState) {
    for projects in [&mut state.projects, &mut state.projects_full] {
        let lanes = projects.get_mut("core").map(|p| &mut p.board.lanes);
        for lane in lanes.into_iter().flatten() {
            let (BoardLaneView::WritableBoardLane { items, .. }
            | BoardLaneView::ReadOnlyBoardLane { items, .. }) = lane;
            for card in items {
                card.can = Some(BoardTaskCan {
                    move_lane: access_denied("operate", "operator.moveProjectItem"),
                });
            }
        }
    }
}

/// The board of a reader, with the menu of a card open.
pub(super) fn board_menu(state: &mut AppState) {
    reads::board(state);
    reader(state);
    refuse_moves(state);
    state.board_ui.open_menu_item = Some("acme/core#142".into());
}

/// The page of a task with an open pull request that a reader can't merge.
pub(super) fn task(state: &mut AppState) {
    scene_task(state);
    reader(state);
    refuse_moves(state);
    if let Some(active) = state.active_task.as_mut() {
        let check = PullRequestMergeCheckView {
            pull_request: 188,
            head: None,
            method: None,
            can: MergeCan {
                merge: access_denied("maintain", "operator.mergePullRequest"),
            },
        };
        active.merge_checks.insert(188, MergeCheck::Checked(check));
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
        detail.run.can.cancel = access_denied("operate", "operator.cancel");
    }
}

pub(super) fn no_project_access(state: &mut AppState) {
    scene_overview(state);
    state.session_loaded = true;
    state.session_permissions.clear();
}
