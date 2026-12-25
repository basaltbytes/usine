use rune::{Taskbar, WindowHandle};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::config::PresenceChange;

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
    pub(crate) fn show_badge_on(&mut self, window: WindowHandle) {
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

    pub(crate) fn set_app_badge(&mut self, on: bool) {
        self.dock_badge.on = on;
    }

    pub(crate) fn supports_app_badge(&self) -> bool {
        self.dock_badge.supported
    }

    /// Offers the badge switch on every platform, for the scenes and the tests.
    pub(crate) fn assume_app_badge(&mut self) {
        self.dock_badge.supported = true;
    }

    pub(crate) fn toggle_app_badge(&mut self) {
        self.dock_badge.on = !self.dock_badge.on;
        self.sync_presence();
        let change = PresenceChange::AppBadge(self.dock_badge.on);
        self.send(AppCommand::ChangePresence(change));
    }

    /// Shows `needs` on the badge, or no badge while the operator has it off.
    pub(crate) fn count_on_badge(&mut self, needs: usize) {
        let needs = if self.dock_badge.on { needs } else { 0 };
        let count = u32::try_from(needs).unwrap_or(u32::MAX);
        if count != self.dock_badge.count {
            self.dock_badge.count = count;
            self.dock_badge.show();
        }
    }
}
