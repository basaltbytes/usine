//! Scenes of the page with the preferences of the app, and of the question before it quits.

use rune::login_item::LoginItemStatus;
use usine_rune_core::commands::ServerPhase;

use super::desktop::{SCENE_NOW_MS, scene_browser_sign_in};
use super::seed_ready_base;
use crate::menu_bar::QuitTo;
use crate::state::{AppState, OpenIn, Route};

pub(super) fn open(state: &mut AppState) {
    state.open_destination(Route::AppSettings.into(), OpenIn::Temporary);
}

pub(super) fn page(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.assume_app_badge();
    open(state);
}

/// The page in place of the sign-in screen.
pub(super) fn before_sign_in(state: &mut AppState) {
    scene_browser_sign_in(state);
    state.assume_app_badge();
    state.cover_with_app_settings();
}

/// The list of themes is open.
pub(super) fn themes(state: &mut AppState) {
    page(state);
    state.theme_select.open();
}

/// The switch of an experimental feature is on, and the page has a tab.
pub(super) fn experimental(state: &mut AppState) {
    state.show_tabs();
    page(state);
}

/// The badge is off, and its switch has the focus.
pub(super) fn focused(state: &mut AppState) {
    page(state);
    state.toggle_app_badge();
    rune::scene_focus("app-settings-app-badge", true);
}

pub(super) fn all(state: &mut AppState) {
    page(state);
    state.assume_login_item(LoginItemStatus::Disabled);
}

/// The user turned the app off in the settings of the system.
pub(super) fn login_off_in_system(state: &mut AppState) {
    all(state);
    state.assume_login_item(LoginItemStatus::RequiresApproval);
}

/// A desktop such as GNOME, which has no place for the icon.
pub(super) fn no_tray(state: &mut AppState) {
    all(state);
    state.assume_no_tray();
}

pub(super) fn quit_confirm(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(SCENE_NOW_MS);
    state.route = Route::Overview;
    state.server.pid = Some(4190);
    let running = &mut state.desk.running;
    let mut second = running.clone();
    for entry in &mut second {
        entry.run.id = "run-143".to_owned();
    }
    running.extend(second);
    state.ask_to_quit(QuitTo::End);
}

/// The wait for the local server after the answer to `quit_confirm`.
pub(super) fn quit_waits(state: &mut AppState) {
    quit_confirm(state);
    state.on_quitting();
    state.server.phase = ServerPhase::Stopping;
    state.set_finishing_runs(Some(2));
}

/// The same wait while no run is in a short step, as when the supervisor finishes its turns.
pub(super) fn quit_waits_no_step(state: &mut AppState) {
    quit_waits(state);
    state.set_finishing_runs(Some(0));
}
