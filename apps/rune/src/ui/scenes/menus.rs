//! The menus of a page, each of them open.

use usine_rune_core::api::types::{Can, TaskOutputView};

use super::{reads, run, sample_run_summary, scene_task, scene_task_walkthrough};
use crate::state::{
    AppState, MenuAnchor, RowItem, RowSubmenu, RunList, TaskList, TaskRunHistoryCache, TaskState,
};

/// The menu under the `⋯` button of the card of issue 142.
pub(super) fn card(state: &mut AppState) {
    let of = RowItem::Task {
        project: "core".to_owned(),
        item_key: "acme/core#142".to_owned(),
        list: TaskList::Board,
    };
    state.open_row_menu(of, MenuAnchor::Button);
}

/// The menu of a card on the board, with its earlier runs.
pub(super) fn board_runs(state: &mut AppState) {
    reads::board(state);
    let runs = [
        ("run-older", "core/implement", "Succeeded"),
        ("run-oldest", "core/review", "Failed"),
    ];
    let history = TaskRunHistoryCache {
        runs: Some(
            runs.map(|(id, name, end)| sample_run_summary(id, name, end))
                .to_vec(),
        ),
        ..Default::default()
    };
    let histories = &mut state.board_ui.run_history;
    histories.insert(("acme/core".to_owned(), 142), history);
    card(state);
    state.set_row_submenu(Some(RowSubmenu::RunHistory));
}

/// The menu of a card on the board, with the lanes that the card can move to.
pub(super) fn board_lanes(state: &mut AppState) {
    board_runs(state);
    state.set_row_submenu(Some(RowSubmenu::MoveTo));
}

fn page(state: &mut AppState, open: impl FnOnce(&mut TaskState)) {
    if let Some(page) = state.active_task.as_mut() {
        open(page);
    }
}

pub(super) fn task_lanes(state: &mut AppState) {
    scene_task(state);
    page(state, |page| page.move_menu_open = true);
}

/// The menu of a run in the history. The page is short, so that the run is in view in a small
/// window.
pub(super) fn task_run(state: &mut AppState) {
    scene_task(state);
    let of = RowItem::Run {
        id: "run-142".to_owned(),
        list: RunList::History,
    };
    state.open_row_menu(of, MenuAnchor::Button);
    page(state, |page| {
        for entry in page.pr_item.iter_mut().flat_map(|item| &mut item.entries) {
            entry.text = "Resumes the transcript from the last event.".to_owned();
        }
        if let Some(task) = &mut page.task {
            task.outputs.clear();
        }
    });
}

pub(super) fn task_walkthroughs(state: &mut AppState) {
    scene_task_walkthrough(state);
    page(state, |page| {
        page.walkthrough.picker_open = true;
        if let Some(task) = &mut page.task {
            task.outputs.push(TaskOutputView {
                run_id: "run-141".to_owned(),
                attempt_id: "att-1".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("aaaa1111bbbb2222".to_owned()),
                size: 1024,
                created_at: "2026-12-08T20:00:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: true,
            });
        }
    });
}

/// The menu behind the buttons of a failed run.
pub(super) fn run_actions(state: &mut AppState) {
    run::ended(state, "Failed");
    if let Some(run) = &mut state.active_run {
        run.actions_more_open = true;
        if let Some(detail) = &mut run.detail {
            let can = &mut detail.run.can;
            can.retry = Can::allowed();
            can.edit_and_retry = Can::allowed();
            can.resolve_failure = Can::allowed();
            can.run_again = Can::allowed();
        }
    }
}
