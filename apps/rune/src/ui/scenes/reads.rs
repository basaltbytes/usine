use super::{
    scene_conversations, scene_run_drawer, scene_setup, scene_task, scene_task_files,
    seed_ready_base,
};
use crate::state::{AppState, Route, TaskState, TaskTab};
use usine_rune_core::commands::{ReadError, TaskKey};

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

pub(super) fn merge_check_failed(state: &mut AppState) {
    scene_task(state);
    if let Some(active) = &mut state.active_task {
        active.merge = None;
        active.merges.clear();
        active
            .merge_check_errors
            .insert(188, "HTTP 503: GitHub is unavailable".to_owned());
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

pub(super) fn multi_repository_task(state: &mut AppState) {
    scene_task(state);
    for projects in [&mut state.projects, &mut state.projects_full] {
        if let Some(project) = projects.get_mut("core") {
            project.repositories.push("acme/sdk".into());
        }
    }
}

pub(super) fn truncated_description(state: &mut AppState) {
    scene_task(state);
    let Some(task) = state.active_task.as_mut() else {
        return;
    };
    if let Some(item) = task.item.as_mut() {
        item.entries[0].length = 2048;
    }
    if let Some(item) = task.pr_item.as_mut() {
        item.entries[0].text = "Streams transcript updates directly into the active run.".into();
        item.entries[0].length = 2048;
    }
}

pub(super) fn files_without_attempts(state: &mut AppState) {
    scene_task_files(state);
    if let Some(task) = state.active_task.as_mut().and_then(|t| t.task.as_mut()) {
        task.attempt_changes.clear();
    }
}

pub(super) fn files_without_commits(state: &mut AppState) {
    scene_task_files(state);
    if let Some(task) = state.active_task.as_mut().and_then(|t| t.task.as_mut()) {
        for attempt in &mut task.attempt_changes {
            attempt.head.clone_from(&attempt.base);
        }
    }
}

pub(super) fn setup_banner(state: &mut AppState) {
    scene_setup(state);
    state.route = Route::Overview;
}

pub(super) fn task_from_card(state: &mut AppState) {
    board(state);
    let key = TaskKey {
        repository: "acme/core".into(),
        number: 142,
    };
    let mut task = TaskState::loading(key.clone());
    task.preview = state.task_preview("core", &key);
    state.active_task = Some(task);
    state.refresh.last_updated = None;
    state.route = Route::TaskDetail {
        project: "core".into(),
        repository: key.repository,
        number: key.number,
    };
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
