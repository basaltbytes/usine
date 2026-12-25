//! Hiding the window behind the icon, and quitting.

use rune::{CloseResponse, QuitReason, QuitResponse, Tx, WindowHandle};
use tracing::info;
use usine_rune_core::commands::AppCommand;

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
    /// window, so it asks first while a conversation runs on this computer.
    pub fn on_close_request(&mut self, _tx: &mut Tx) -> CloseResponse {
        if self.icon_shown() != Some(true) {
            if self.conversation_runs_here() {
                self.ask_to_quit();
                return CloseResponse::Defer;
            }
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

    /// Whether runs are in progress on a server that stops with the app.
    pub(crate) fn quitting_interrupts_runs(&self) -> bool {
        self.server.pid.is_some() && !self.desk.running.is_empty()
    }

    /// Whether something runs on this computer that a quit interrupts.
    pub(super) fn quitting_interrupts(&self) -> bool {
        self.quitting_interrupts_runs() || self.conversation_runs_here()
    }

    pub(crate) fn asks_to_quit(&self) -> bool {
        self.menu_bar.asks_to_quit
    }

    pub(crate) fn ask_to_quit(&mut self) {
        info!(
            runs = self.desk.running.len(),
            conversations = self.running_conversations(),
            open_turns = self.computers.this.open_turns,
            "Asking before a quit that interrupts what runs here"
        );
        shell::make_room_for_dialog(self);
        self.menu_bar.asks_to_quit = true;
        self.show_window(None);
    }

    pub(crate) fn stay(&mut self) {
        self.menu_bar.asks_to_quit = false;
    }

    /// Quits, or asks first when that interrupts something.
    pub(crate) fn quit(&mut self, tx: &mut Tx) {
        if self.quitting_interrupts() {
            self.ask_to_quit();
        } else {
            info!("Quitting");
            tx.quit();
        }
    }

    /// Answers a quit that macOS asks for: **Command+Q**, the Dock, or the end of the session.
    pub fn on_quit_request(&mut self, reason: QuitReason, _tx: &mut Tx) -> QuitResponse {
        if reason == QuitReason::User && self.quitting_interrupts() {
            self.ask_to_quit();
            return QuitResponse::Defer;
        }
        info!(?reason, "Quitting");
        QuitResponse::Quit
    }
}
