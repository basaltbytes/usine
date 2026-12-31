//! The window of the app, and what it tells the app.

use std::path::PathBuf;

use rune::{
    App, AppSpec, Chrome, ColorScheme, FontSmoothing, ImageCache, KeyboardDispatch, Tx, Waker,
};
use usine_rune_core::config::DesktopPaths;

use crate::state::{AppState, scenes};
use crate::ui;

pub const MIN_WINDOW_SIZE: (f32, f32) = (960.0, 620.0);

/// The app of every launch, before it has a server. `init` makes the state of the first frame.
pub fn desktop_app(
    size: (f32, f32),
    color_scheme: ColorScheme,
    init: impl FnOnce() -> AppState + 'static,
) -> App<AppState> {
    let spec = AppSpec {
        min_size: Some(MIN_WINDOW_SIZE),
        scenes: scenes(),
        families: (
            "Inter",
            "JetBrains Mono, JetBrainsMonoNL Nerd Font, JetBrainsMono Nerd Font, ui-monospace",
        ),
        setup: Some(setup_app_state),
        poll: Some(ui::live_clock::poll_live_timers),
        on_key: Some(ui::on_key),
        ..AppSpec::new("usine", size, init_empty_state, ui::view)
    };
    let chrome = Chrome {
        full_size_content: true,
        traffic_lights: Some((16.0, 17.0)),
        drag_regions: true,
    };
    App::new(spec)
        .init(init)
        .on_visibility(|state, visible, _| state.on_window_visibility(visible))
        .on_close_request(AppState::on_close_request)
        .on_quit_request_with_reason(AppState::on_quit_request)
        .on_focus(AppState::on_window_focus)
        .on_key_up_capture(ui::on_key_up)
        .on_frame_drawn(ui::on_frame_drawn)
        .on_rest(AppState::on_rest)
        // Rune picks the target of a press when the press arrives. The view that a key asked for is
        // there by then, also when no frame was drawn in between.
        .keyboard_dispatch(KeyboardDispatch::Immediate)
        // `on_key` also gets Ctrl or Command before a click with it.
        .modifier_keys()
        .on_open_url(handle_open_url)
        .ambient_fps(30.0)
        .unfocused_fps(12.0)
        .chrome(chrome)
        .color_scheme(color_scheme)
        .font_smoothing(FontSmoothing::Off)
        .standard_menus()
        .recover_panics(true)
}

fn init_empty_state() -> AppState {
    AppState::new(PathBuf::from("."), None)
}

fn setup_app_state(state: &mut AppState, waker: Waker) {
    state.init_avatar_cache(ImageCache::new(waker.clone()));
    let paths = DesktopPaths::discover().ok();
    let blocked_file = paths.map(|paths| paths.blocked_plugin_file);
    state.desktop_plugins.attach(waker, blocked_file);
}

fn handle_open_url(state: &mut AppState, url: &str, tx: &mut Tx) {
    state.show_window(None);
    state.handle_incoming_url(url, tx);
}
