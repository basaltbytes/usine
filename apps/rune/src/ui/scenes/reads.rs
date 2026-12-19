use super::{scene_conversations, scene_run_drawer, scene_setup, scene_task, seed_ready_base};
use crate::state::{AppState, Route, TaskTab};
use usine_rune_core::commands::ReadError;

pub(super) fn board(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
}

pub(super) fn tasks(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Tasks {
        project: "core".to_owned(),
    };
}

pub(super) fn board_missing(state: &mut AppState) {
    board(state);
    state.refresh.board_updated.clear();
    state.refresh.last_updated = None;
    state.project_error = Some(ReadError::NotFound);
}

pub(super) fn board_failed(state: &mut AppState) {
    board(state);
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
    board(state);
    state.navigate(Route::TaskDetail {
        project: "core".into(),
        repository: "acme/core".into(),
        number: 142,
    });
}

pub(super) fn board_empty(state: &mut AppState) {
    board(state);
    if let Some(project) = state.projects.get_mut("core") {
        project.board.lanes.clear();
        project.runs = Some(Vec::new());
    }
}

pub(super) fn tasks_empty(state: &mut AppState) {
    tasks(state);
    if let Some(project) = state.projects_full.get_mut("core") {
        project.board.lanes.clear();
        project.runs = Some(Vec::new());
    }
}

pub(super) fn task_loading(state: &mut AppState) {
    scene_task(state);
    if let Some(active) = &mut state.active_task {
        active.task = None;
    }
}

pub(super) fn task_failed(state: &mut AppState) {
    task_loading(state);
    if let Some(active) = &mut state.active_task {
        active.load_error = Some(ReadError::Failed(
            "HTTP 503: Service unavailable".to_owned(),
        ));
    }
}

pub(super) fn run_drawer_loading(state: &mut AppState) {
    scene_run_drawer(state);
    state.active_run = None;
}

pub(super) fn conversations_empty(state: &mut AppState) {
    scene_conversations(state);
    state.conversations.clear();
    state.active_conversation = None;
    state.conversation_ui.selected_conversation_id = None;
    state.conversation_ui.unread = Some(0);
}
