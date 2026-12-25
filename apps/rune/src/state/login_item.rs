//! Opening usine at login. The system holds this setting, and the user can change it there, so the
//! app only asks the system and never saves an answer.

use rune::login_item::{self, LoginItemError, LoginItemOptions, LoginItemStatus};
use tracing::{info, warn};

use super::AppState;

#[derive(Default)]
pub(super) struct LoginItem {
    /// What the system answered last.
    status: Option<LoginItemStatus>,
    /// What the operator chose while the system doesn't have it yet.
    wanted: Option<bool>,
    /// A change is on its way to the system. A second one waits for its answer.
    changing: bool,
    /// Grows with each change. An answer to a question from before a change is old.
    changes: u64,
}

fn options() -> LoginItemOptions {
    LoginItemOptions::new()
        .app_id("dev.usine.desktop")
        .display_name("usine")
}

impl AppState {
    /// Whether this copy of the app can open at login. One outside an app bundle on macOS, or in a
    /// Flatpak sandbox, can't.
    pub(crate) fn can_open_at_login(&self) -> bool {
        use LoginItemStatus::{Disabled, Enabled, RequiresApproval};
        matches!(
            self.login_item.status,
            Some(Enabled | Disabled | RequiresApproval)
        )
    }

    pub(crate) fn opens_at_login(&self) -> bool {
        use LoginItemStatus::{Enabled, RequiresApproval};
        let answered = matches!(self.login_item.status, Some(Enabled | RequiresApproval));
        self.login_item.wanted.unwrap_or(answered)
    }

    /// Whether the user turned the app off in the settings of the system.
    pub(crate) fn login_off_in_system(&self) -> bool {
        self.opens_at_login() && self.login_item.status == Some(LoginItemStatus::RequiresApproval)
    }

    /// Asks the system again, because the user can change the setting there.
    pub(crate) fn read_login_item(&mut self) {
        let Some(app) = self.app_handle().cloned() else {
            return;
        };
        let changes = self.login_item.changes;
        let spawned = rune::task::spawn("usine-login-item-status", move || {
            let status = login_item::status_with(&options());
            app.update(move |state, _| state.on_login_status(changes, status));
        });
        if let Err(err) = spawned {
            warn!(error = %err, "Could not read whether usine opens at login");
        }
    }

    fn on_login_status(&mut self, changes: u64, status: LoginItemStatus) {
        if self.login_item.changes != changes || self.login_item.changing {
            info!(?status, "Ignored an old answer about opening at login");
            return;
        }
        info!(?status, "Read whether usine opens at login");
        self.login_item.status = Some(status);
    }

    /// Moves the switch at once. [`Self::on_login_change`] moves it back when the system refuses.
    pub(crate) fn toggle_login_item(&mut self) {
        let on = !self.opens_at_login();
        self.login_item.wanted = Some(on);
        self.login_item.changes += 1;
        if !self.login_item.changing {
            self.change_login_item(on);
        }
    }

    fn change_login_item(&mut self, on: bool) {
        let Some(app) = self.app_handle().cloned() else {
            return;
        };
        self.login_item.changing = true;
        let spawned = rune::task::spawn("usine-login-item-change", move || {
            let result = login_item::set_enabled_with(on, &options());
            app.update(move |state, _| state.on_login_change(on, result));
        });
        if let Err(err) = spawned {
            self.on_login_change(on, Err(LoginItemError::Failed(err.to_string())));
        }
    }

    pub(crate) fn on_login_change(
        &mut self,
        on: bool,
        result: Result<LoginItemStatus, LoginItemError>,
    ) {
        self.login_item.changing = false;
        match result {
            Ok(status) => {
                info!(on, ?status, "Changed whether usine opens at login");
                self.login_item.status = Some(status);
                match self.login_item.wanted.take() {
                    Some(wanted) if wanted != on => {
                        self.login_item.wanted = Some(wanted);
                        self.change_login_item(wanted);
                    }
                    _ => {}
                }
            }
            Err(err) => {
                warn!(on, error = %err, "The system refused to change opening at login");
                self.login_item.wanted = None;
                self.push_toast(format!("Open at login: {err}"), true);
                self.read_login_item();
            }
        }
    }

    /// Opens the page of System Settings that lists the login items. Only macOS has this link.
    pub(crate) fn open_login_settings(&mut self) {
        let Some(app) = self.app_handle().cloned() else {
            return;
        };
        let spawned = rune::task::spawn("usine-login-item-settings", move || {
            if let Err(err) = login_item::open_settings() {
                warn!(error = %err, "Could not open System Settings");
                app.update(move |state, _| {
                    state.push_toast(format!("Open System Settings: {err}"), true);
                });
            }
        });
        if let Err(err) = spawned {
            warn!(error = %err, "Could not open System Settings");
        }
    }

    /// Stands in for an answer of the system, for the scenes and the tests.
    pub(crate) fn assume_login_item(&mut self, status: LoginItemStatus) {
        self.login_item.status = Some(status);
    }
}
