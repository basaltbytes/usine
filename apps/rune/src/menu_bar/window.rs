//! Hiding the window behind the icon, and quitting.

use rune::{CloseResponse, QuitReason, QuitResponse, Tx, WindowHandle};
use tracing::info;
use usine_rune_core::commands::{AppCommand, ServerPhase};
use usine_rune_core::server::HandoverSkip;

use super::PLACE;
use crate::state::AppState;
use crate::ui::shell;

/// What the app asks of its window. The tests record it.
pub(super) trait Window {
    fn open(&self);
    fn activate(&self, token: &str);
    fn hide(&self);
}

impl Window for WindowHandle {
    fn open(&self) {
        self.open();
    }

    fn activate(&self, token: &str) {
        self.activate(token);
    }

    fn hide(&self) {
        self.hide();
    }
}

impl AppState {
    /// Shows the window and brings it to the front. A Wayland desktop gives a `token` with a press
    /// that may do so.
    pub fn show_window(&mut self, token: Option<&str>) {
        self.menu_bar.window_hidden = false;
        let Some(window) = &self.menu_bar.window else {
            return;
        };
        match token {
            Some(token) => window.activate(token),
            None => window.open(),
        }
    }

    /// Hides the window while its icon can bring it back. Without the icon, the app ends with its
    /// window.
    pub fn on_close_request(&mut self, _tx: &mut Tx) -> CloseResponse {
        if self.icon_shown() != Some(true) {
            info!("Closing the window quits the app: the {PLACE} has no icon");
            return CloseResponse::Close;
        }
        info!("Hiding the window behind the {PLACE} icon");
        self.menu_bar.window_hidden = true;
        if let Some(window) = &self.menu_bar.window {
            window.hide();
        }
        CloseResponse::Defer
    }

    /// Tells whether the window shows. The system can show it again without the app, as a press on
    /// the Dock icon does.
    pub fn on_window_visibility(&mut self, visible: bool) {
        self.menu_bar.window_visible = visible;
        if visible {
            self.menu_bar.window_hidden = false;
        }
        self.send(AppCommand::WindowVisible(visible));
    }

    pub(crate) fn window_hidden(&self) -> bool {
        self.menu_bar.window_hidden
    }

    /// Whether the window follows the state of the app. One that is hidden, minimized, or covered
    /// keeps what it drew last.
    pub(crate) fn draws_window(&self) -> bool {
        self.menu_bar.window_visible && !self.menu_bar.window_hidden
    }

    /// Whether runs are in progress on a server that would stop with the app. A quit that started
    /// needs no other answer.
    pub(super) fn quitting_interrupts_runs(&self) -> bool {
        !self.quitting() && self.server.pid.is_some() && self.running_total() > 0
    }

    pub(crate) fn asks_to_quit(&self) -> bool {
        self.menu_bar.asks_to_quit
    }

    pub(crate) fn ask_to_quit(&mut self) {
        info!(
            runs = self.running_total(),
            "Asking before a quit that interrupts runs"
        );
        shell::make_room_for_dialog(self);
        self.menu_bar.asks_to_quit = true;
        self.show_window(None);
    }

    pub(crate) fn stay(&mut self) {
        self.menu_bar.asks_to_quit = false;
    }

    /// Gives the app the means to skip the handover of its managed server.
    pub fn set_handover_skip(&mut self, skip: HandoverSkip) {
        self.menu_bar.handover_skip = Some(skip);
    }

    /// The quit started, and the app stops its server. No question remains.
    pub fn on_quitting(&mut self) {
        self.stay();
        self.menu_bar.quitting = true;
    }

    pub(crate) fn quitting(&self) -> bool {
        self.menu_bar.quitting
    }

    /// Whether the local server takes long enough to stop that the operator is told.
    pub(crate) fn stops_server(&self) -> bool {
        self.server.phase == ServerPhase::Stopping
    }

    pub(crate) fn skips_handover(&self) -> bool {
        self.menu_bar.skips_handover
    }

    /// How many runs the server that stops finishes a short step of, or `None` when it doesn't
    /// tell.
    pub(crate) fn finishing_runs(&self) -> Option<usize> {
        self.menu_bar.finishing_runs
    }

    pub(crate) fn set_finishing_runs(&mut self, runs: Option<usize>) {
        self.menu_bar.finishing_runs = runs;
    }

    pub(crate) fn skip_handover(&mut self) {
        if let Some(skip) = &self.menu_bar.handover_skip {
            skip.skip();
        }
        self.menu_bar.skips_handover = true;
    }

    /// Follows the phase of the server. A quit that waits brings back the window behind the
    /// icon, which holds the way to skip the wait.
    pub(crate) fn sync_server_stop(&mut self) {
        if !self.stops_server() {
            self.menu_bar.skips_handover = false;
        } else if self.quitting() && self.window_hidden() {
            info!("Showing the window: the quit waits for the local server");
            self.show_window(None);
        }
    }

    /// Quits, or asks first when that interrupts runs.
    pub(crate) fn quit(&mut self, tx: &mut Tx) {
        if self.quitting_interrupts_runs() {
            self.ask_to_quit();
        } else {
            info!("Quitting");
            tx.quit();
        }
    }

    /// Answers a quit that macOS asks for: **Command+Q**, the Dock, or the end of the session.
    pub fn on_quit_request(&mut self, reason: QuitReason, _tx: &mut Tx) -> QuitResponse {
        if reason == QuitReason::User && self.quitting_interrupts_runs() {
            self.ask_to_quit();
            return QuitResponse::Defer;
        }
        info!(?reason, "Quitting");
        QuitResponse::Quit
    }
}
