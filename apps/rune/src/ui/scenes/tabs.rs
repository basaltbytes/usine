//! The tabs in the toolbar row and the breadcrumbs under them. The other scenes have no tabs.

use rune::{PointerPress, TextEdit, scene_hover};

use super::{full, scene_task};
use crate::state::{AppState, OpenIn, Route, Side};

fn core<R>(route: impl FnOnce(String) -> R) -> R {
    route("core".to_owned())
}

fn task(number: u64) -> Route {
    Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number,
    }
}

/// Turns tabs on, and puts the page on screen between tabs with the pages `before` and `after` it.
fn between(
    state: &mut AppState,
    before: impl IntoIterator<Item = Route>,
    after: impl IntoIterator<Item = Route>,
) {
    state.show_tabs();
    let mut after: Vec<Route> = after.into_iter().collect();
    // Each page opens right after the one on screen.
    after.reverse();
    for route in after {
        state.open_behind(route.into());
    }
    for route in before {
        state.open_behind(route.into());
        let at = state.workspace.selected_position();
        state.workspace.move_tab(at, Side::Right);
    }
}

pub(super) fn tabs(state: &mut AppState) {
    scene_task(state);
    let run = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-142".to_owned(),
    };
    between(
        state,
        [Route::Overview, core(|project| Route::Board { project })],
        [run, core(|project| Route::Loops { project })],
    );
}

pub(super) fn one(state: &mut AppState) {
    state.show_tabs();
    scene_task(state);
}

pub(super) fn hover(state: &mut AppState) {
    tabs(state);
    let run = state.workspace.selected_position() + 1;
    if let Some(run) = state.workspace.tab_at(run) {
        scene_hover(format!("t-{run}"));
    }
}

/// More tabs than the row holds, with the last one selected.
pub(super) fn many(state: &mut AppState) {
    scene_task(state);
    let pages = [
        Route::Overview,
        core(|project| Route::Board { project }),
        core(|project| Route::Tasks { project }),
        core(|project| Route::Loops { project }),
        Route::Conversations,
        Route::Agents,
    ];
    between(state, pages.into_iter().chain((131..142).map(task)), []);
}

pub(super) fn menu(state: &mut AppState) {
    tabs(state);
    let board = state.workspace.tab_at(1);
    state.workspace.menu = board.map(|id| (id, PointerPress { x: 520.0, y: 28.0 }));
}

/// An agent with edits that aren't saved, in a tab behind Overview.
pub(super) fn unsaved(state: &mut AppState) {
    state.show_tabs();
    full::scene_agent_unsaved(state);
    state.open_destination(Route::Overview.into(), OpenIn::NewTab);
}

fn agent_history(state: &mut AppState, agent: &str) {
    full::scene_history(state);
    state.history_ui.kind_filter = Some("agent".to_owned());
    state.history_ui.identifier_filter = TextEdit::new(agent);
    let pages = [Route::Overview, core(|project| Route::Board { project })];
    between(state, pages, [core(|project| Route::Loops { project })]);
}

pub(super) fn breadcrumbs(state: &mut AppState) {
    agent_history(state, "coding-agent");
}

pub(super) fn breadcrumbs_narrow(state: &mut AppState) {
    agent_history(
        state,
        "coding-agent-for-large-refactors-across-many-repositories-docs",
    );
}
