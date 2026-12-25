//! Scenes of the dialog with the preferences of the app.

use super::desktop::SCENE_NOW_MS;
use super::seed_ready_base;
use crate::state::{AppState, Route};
use crate::ui::app_settings;

pub(super) fn dialog(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.assume_app_badge();
    app_settings::open(state);
}

/// The list of themes is open.
pub(super) fn themes(state: &mut AppState) {
    dialog(state);
    state.theme_select.open();
}

/// The badge is off, and its switch has the focus.
pub(super) fn focused(state: &mut AppState) {
    dialog(state);
    state.toggle_app_badge();
    rune::scene_focus("app-settings-app-badge", true);
}
