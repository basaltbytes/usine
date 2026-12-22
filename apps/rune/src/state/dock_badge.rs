use rune::{Taskbar, WindowHandle};
use usine_rune_core::commands::ServerPhase;

use super::AppState;

/// Count on the app's Dock icon (macOS) or taskbar button (Windows).
#[derive(Default)]
pub(super) struct DockBadge {
    window: Option<WindowHandle>,
    count: u32,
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

    /// Shows how many items need the operator while the instance is connected, and no badge
    /// otherwise.
    pub(super) fn sync_dock_badge(&mut self) {
        let connected =
            !self.signed_out && self.sse_live && self.server.phase == ServerPhase::Ready;
        let count = if connected {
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
