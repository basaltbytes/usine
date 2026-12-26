//! The icon of the app in the macOS menu bar, or in the system tray of Windows and Linux.
//!
//! While the system shows the icon, closing the window only hides it: see [`window`].

mod icon;
mod model;
#[cfg(test)]
mod tests;
mod window;

pub use model::MenuLine;
pub(crate) use model::entries;

use rune::{AppHandle, TrayEvent, Tx, WindowHandle};
use tracing::{error, info};
use usine_rune_core::commands::{AppCommand, ServerPhase};
use usine_rune_core::config::{Presence, PresenceChange};
use usine_rune_core::server::HandoverSkip;

use crate::commands::{CommandCall, ids};
use crate::state::{AppState, login_item, may_approve, toasts_notify};
use crate::ui::overview_needs::asks_to_cancel_run_of;
use crate::ui::shell;
use icon::{Icon, Look};
pub(crate) use window::QuitTo;
use window::Window;

/// What the operator calls the place of the icon.
pub(crate) const PLACE: &str = if cfg!(target_os = "macos") {
    "menu bar"
} else {
    "system tray"
};

/// The part of the app outside its window: the icon, and whether the window is hidden behind it.
pub(crate) struct MenuBar {
    /// Whether the operator wants the icon.
    on: bool,
    /// Whether `config.json` told that. No icon shows before, so that one that is off never does.
    loaded: bool,
    icon: Option<Icon>,
    /// Keeps a failure from being tried again, and reported again, at each update.
    failed: bool,
    /// Without it, in tests, scenes, and headless runs, there is no icon.
    app: Option<AppHandle<AppState>>,
    /// A scene shows a desktop that has no place for the icon.
    assumes_no_tray: bool,
    window: Option<Box<dyn Window>>,
    /// The app hid the window behind its icon.
    window_hidden: bool,
    /// What the system told last. It tells of a hide only later.
    window_visible: bool,
    /// The question whether to quit is open, and what the app does after a yes.
    asks_to_quit: Option<QuitTo>,
    /// The member agreed that the restart for an update interrupts what runs here.
    may_update: bool,
    /// The app quits once its server stopped.
    quitting: bool,
    /// Without it, in tests and scenes, there is no server to stop.
    handover_skip: Option<HandoverSkip>,
    /// The operator skipped the handover, and the server closes.
    skips_handover: bool,
    /// How many runs the server that stops finishes a short step of, when it tells.
    finishing_runs: Option<usize>,
}

impl Default for MenuBar {
    fn default() -> Self {
        Self {
            on: true,
            loaded: false,
            icon: None,
            failed: false,
            app: None,
            assumes_no_tray: false,
            window: None,
            window_hidden: false,
            window_visible: true,
            asks_to_quit: None,
            may_update: false,
            quitting: false,
            handover_skip: None,
            skips_handover: false,
            finishing_runs: None,
        }
    }
}

/// The services of the system that need the running app. The tests record what they get.
struct System {
    /// Makes the icon. `None` in the tests that need none.
    app: Option<AppHandle<AppState>>,
    post: toasts_notify::Post,
    ask_about_login: login_item::Ask,
}

impl System {
    fn of(app: AppHandle<AppState>) -> Self {
        Self {
            post: toasts_notify::post_in_background(rune_notify::post),
            ask_about_login: login_item::ask_through(app.clone()),
            app: Some(app),
        }
    }
}

impl AppState {
    /// Takes the window, which carries the app badge and follows the theme, and the handle of the
    /// running app, which the icon, notifications, and **Open at login** need. Call on the UI thread.
    pub fn attach_window(&mut self, window: WindowHandle, app: Option<AppHandle<AppState>>) {
        self.show_badge_and_theme_on(window.clone());
        self.start_outside_window(Box::new(window), app.map(System::of));
    }

    /// A scene can run in a real window too. It gets no services, so it makes no icon, posts no
    /// notification, and doesn't change whether usine opens at login.
    fn start_outside_window(&mut self, window: Box<dyn Window>, system: Option<System>) {
        self.menu_bar.window = Some(window);
        if let Some(system) = system.filter(|_| !self.is_scene_fixture) {
            self.menu_bar.app = system.app;
            self.post_through(system.post);
            self.ask_about_login_through(system.ask_about_login);
        }
        self.sync_presence();
        self.read_login_item();
    }

    pub(crate) fn app_handle(&self) -> Option<&AppHandle<AppState>> {
        self.menu_bar.app.as_ref()
    }

    pub(crate) fn menu_bar_on(&self) -> bool {
        self.menu_bar.on
    }

    pub(crate) fn toggle_menu_bar(&mut self) {
        self.menu_bar.on = !self.menu_bar.on;
        self.menu_bar.failed = false;
        info!(on = self.menu_bar.on, "Switched the {PLACE} icon");
        self.sync_presence();
        let change = PresenceChange::MenuBar(self.menu_bar.on);
        self.send(AppCommand::ChangePresence(change));
    }

    /// Whether the system shows the icon. `None` while it is off or the system didn't answer yet.
    fn icon_shown(&self) -> Option<bool> {
        self.menu_bar.icon.as_ref()?.host_shown()
    }

    /// Whether the desktop told that it has no place for the icon, as GNOME does. Windows shows it
    /// as soon as its taskbar is back.
    pub(crate) fn lacks_system_tray(&self) -> bool {
        let none = self.menu_bar.assumes_no_tray || self.icon_shown() == Some(false);
        none && !cfg!(target_os = "windows")
    }

    pub(crate) fn show_presence(&mut self, presence: Presence) {
        self.set_app_badge(presence.app_badge);
        if self.menu_bar.on != presence.menu_bar {
            self.menu_bar.on = presence.menu_bar;
            self.menu_bar.failed = false;
        }
        self.menu_bar.loaded = true;
        self.sync_presence();
    }

    /// Whether what the app knows of the instance is up to date.
    fn follows_instance(&self) -> bool {
        !self.signed_out && self.sse_live && self.server.phase == ServerPhase::Ready
    }

    /// Updates everything that shows outside the window: the app badge, the icon, and its menu.
    pub(crate) fn sync_presence(&mut self) {
        let count = if self.follows_instance() {
            self.needs_you_total()
        } else {
            0
        };
        self.count_on_badge(count);
        self.sync_icon(count);
        if self.menu_bar.window_hidden && self.icon_shown() != Some(true) {
            info!("Showing the window: its {PLACE} icon is gone");
            self.show_window(None);
        }
        if !self.quitting_interrupts() {
            self.stay();
        }
        self.sync_server_stop();
    }

    fn sync_icon(&mut self, count: usize) {
        if !(self.menu_bar.on && self.menu_bar.loaded) {
            if self.menu_bar.icon.take().is_some() {
                info!("Removed the {PLACE} icon");
            }
            return;
        }
        if self.menu_bar.icon.is_none() && (self.menu_bar.failed || self.menu_bar.app.is_none()) {
            return;
        }
        let look = Look {
            lines: model::menu(self),
            count,
        };
        let bar = &mut self.menu_bar;
        if let Some(icon) = &bar.icon {
            icon.show(look);
        } else if let Some(app) = bar.app.clone() {
            match Icon::new(app, look) {
                Ok(icon) => {
                    info!("Made the {PLACE} icon");
                    bar.icon = Some(icon);
                }
                Err(err) => {
                    error!(error = %err, "Could not make the {PLACE} icon");
                    bar.failed = true;
                    self.push_toast(format!("Couldn't show usine in the {PLACE}: {err}"), true);
                }
            }
        }
    }

    /// Answers the icon. It draws its menu by itself: see [`Icon`].
    fn on_tray_event(&mut self, event: TrayEvent, tx: &mut Tx) {
        match event {
            TrayEvent::Menu(id) => self.pick(&id, tx),
            TrayEvent::Activate { token } => self.show_window(token.as_deref()),
            TrayEvent::HostChanged(shown) => {
                info!(
                    shown,
                    "The system changed whether it shows the {PLACE} icon"
                );
                self.sync_presence();
            }
            _ => {}
        }
    }

    /// Runs the command of a menu item. All but two act in the window, so it shows first, without
    /// a dialog over the page that the command opens. An approval shows it only for the question
    /// that holds the approval back, and runs only for an entry that still offers it.
    fn pick(&mut self, id: &str, tx: &mut Tx) {
        let call = CommandCall::from(id);
        info!(command = %call, "Picked in the {PLACE} menu");
        if ![ids::NEED_APPROVE, ids::APP_QUIT].contains(&call.id) {
            self.show_window(None);
            if call.id != ids::WINDOW_SHOW {
                shell::make_room_for_dialog(self);
            }
        }
        if call.id == ids::NEED_APPROVE {
            // The page's own command can be older than the last read while the window isn't drawn.
            let need = call.target.as_deref().and_then(|e| self.active_need(e));
            let Some(need) = need.filter(|need| may_approve(need)) else {
                info!(id, "Sent no approval: the entry is gone or not allowed");
                return;
            };
            if asks_to_cancel_run_of(self, need) {
                info!("Showing the window: it asks whether to cancel the run");
                self.show_window(None);
            }
        }
        if !self.run_command(call, tx) {
            info!(id, "The picked command did nothing");
        }
    }

    /// Shows a desktop without a place for the icon, for the scenes. The window doesn't hide.
    pub(crate) fn assume_no_tray(&mut self) {
        self.menu_bar.assumes_no_tray = true;
    }

    /// Gives the state an icon without a system behind it, for the tests. `shown` is what the
    /// system tells of it.
    #[cfg(test)]
    pub(crate) fn assume_menu_bar(&mut self, shown: Option<bool>) {
        self.menu_bar.on = true;
        self.menu_bar.loaded = true;
        self.menu_bar.icon = Some(Icon::still(shown));
        self.sync_presence();
    }
}
