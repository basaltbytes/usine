use rune::{Taskbar, WindowHandle};
use usine_rune_core::commands::{AppCommand, ServerPhase};
use usine_rune_core::config::Presence;

use super::AppState;

/// Count on the app's Dock icon (macOS) or taskbar button (Windows).
pub(super) struct DockBadge {
    window: Option<WindowHandle>,
    count: u32,
    /// Whether the operator wants the badge.
    on: bool,
    /// Whether the app can show a badge on this platform.
    supported: bool,
}

impl Default for DockBadge {
    fn default() -> Self {
        Self {
            window: None,
            count: 0,
            on: true,
            supported: cfg!(any(target_os = "macos", target_os = "windows")),
        }
    }
}

impl DockBadge {
    fn show(&self) {
        if let Some(window) = &self.window {
            let noun = if self.count == 1 {
                "item needs"
            } else {
                "items need"
            };
            window.set_taskbar(
                Taskbar::new().badge(self.count, format!("{} {noun} you", self.count)),
            );
        }
    }
}

impl AppState {
    /// Gives the badge the window that carries it. Call on the UI thread.
    pub fn attach_window(&mut self, window: WindowHandle) {
        self.dock_badge.window = Some(window);
        self.dock_badge.show();
    }

    /// Number shown on the Dock icon, 0 for no badge.
    pub fn dock_badge_count(&self) -> u32 {
        self.dock_badge.count
    }

    pub(crate) fn app_badge_on(&self) -> bool {
        self.dock_badge.on
    }

    pub(crate) fn supports_app_badge(&self) -> bool {
        self.dock_badge.supported
    }

    /// Offers the badge switch on every platform, for the scenes and the tests.
    pub(crate) fn assume_app_badge(&mut self) {
        self.dock_badge.supported = true;
    }

    pub(crate) fn toggle_app_badge(&mut self) {
        let presence = Presence {
            app_badge: !self.dock_badge.on,
        };
        self.show_presence(presence);
        self.send(AppCommand::SetPresence(presence));
    }

    pub(super) fn show_presence(&mut self, presence: Presence) {
        self.dock_badge.on = presence.app_badge;
        self.sync_dock_badge();
    }

    /// Shows how many items need the operator while the badge is on and the instance is connected,
    /// and no badge otherwise.
    pub(super) fn sync_dock_badge(&mut self) {
        let connected =
            !self.signed_out && self.sse_live && self.server.phase == ServerPhase::Ready;
        let count = if self.dock_badge.on && connected {
            u32::try_from(self.needs_you_total()).unwrap_or(u32::MAX)
        } else {
            0
        };
        if count != self.dock_badge.count {
            self.dock_badge.count = count;
            self.dock_badge.show();
        }
    }
}
