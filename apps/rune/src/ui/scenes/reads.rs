use super::{scene_board, scene_setup, scene_task};
use crate::state::{AppState, Route, TaskTab};
use usine_rune_core::commands::ReadError;

pub(super) fn board_missing(state: &mut AppState) {
    scene_board(state);
    state.refresh.board_updated.clear();
    state.refresh.last_updated = None;
    state.project_error = Some(ReadError::NotFound);
}

pub(super) fn board_failed(state: &mut AppState) {
    scene_board(state);
    state.refresh.board_updated.clear();
    state.refresh.last_updated = None;
    state.project_error = Some(ReadError::Failed(
        "HTTP 500: Project unavailable".to_owned(),
    ));
}

pub(super) fn task_missing(state: &mut AppState) {
    scene_task(state);
    if let Some(active) = &mut state.active_task {
        active.task = None;
        active.load_error = Some(ReadError::NotFound);
    }
}

pub(super) fn task_refresh_failed(state: &mut AppState) {
    scene_task(state);
    if let Some(active) = &mut state.active_task {
        active.load_error = Some(ReadError::Failed(
            "HTTP 503: Service unavailable".to_owned(),
        ));
    }
}

pub(super) fn description_failed(state: &mut AppState) {
    scene_task(state);
    if let Some(active) = &mut state.active_task {
        active.active_tab = Some(TaskTab::Result);
        active
            .description_errors
            .insert(188, "GitHub unavailable".to_owned());
    }
}

pub(super) fn setup_banner(state: &mut AppState) {
    scene_setup(state);
    state.route = Route::Overview;
}

pub(super) fn task_from_card(state: &mut AppState) {
    scene_board(state);
    state.navigate(Route::TaskDetail {
        project: "core".into(),
        repository: "acme/core".into(),
        number: 142,
    });
}
