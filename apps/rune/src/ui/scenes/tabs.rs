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
    for route in before {
        state.open_behind(route.into());
        let at = state.workspace.selected_position();
        state.workspace.move_tab(at, Side::Right);
    }
    for route in after {
        state.open_behind(route.into());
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

/// Twelve tabs, which are more than the row holds, with the last one selected.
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
    between(state, pages.into_iter().chain((131..136).map(task)), []);
}

/// The list of twelve tabs, from the button with their number.
pub(super) fn list(state: &mut AppState) {
    many(state);
    state.workspace.list_open = true;
}

/// A task in the temporary tab, right of the board that lists it.
pub(super) fn temporary(state: &mut AppState) {
    scene_task(state);
    let shown = std::mem::replace(&mut state.route, core(|project| Route::Board { project }));
    between(
        state,
        [Route::Overview],
        [core(|project| Route::Loops { project })],
    );
    state.open_destination(shown.into(), OpenIn::Temporary);
}

/// Two pinned tabs before the task on screen.
pub(super) fn pinned(state: &mut AppState) {
    tabs(state);
    for at in 0..2 {
        if let Some(id) = state.workspace.tab_at(at) {
            state.workspace.set_pinned(id, true);
        }
    }
}

/// The menu of the temporary tab.
pub(super) fn menu(state: &mut AppState) {
    temporary(state);
    let shown = state.workspace.selected();
    state.workspace.menu = Some((shown, PointerPress { x: 760.0, y: 28.0 }));
}

/// The tabs in the order of their last use, as while Control is held.
pub(super) fn recent(state: &mut AppState) {
    temporary(state);
    state.show_recent_tabs();
}

/// An agent with edits that aren't saved, in a tab behind Overview.
pub(super) fn unsaved(state: &mut AppState) {
    state.show_tabs();
    full::scene_agent_unsaved(state);
    state.open_destination(Route::Overview.into(), OpenIn::Normal);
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
