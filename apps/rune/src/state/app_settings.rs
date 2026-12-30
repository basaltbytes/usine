//! The page with the app's own settings, and the window that it has for itself before the shell shows.

use super::{AppState, OpenIn, Route};
use crate::ui::shell::shows_shell;

impl AppState {
    /// Shows **App settings** in place of a screen without the shell, until the operator goes back.
    pub(crate) fn cover_with_app_settings(&mut self) {
        self.app_settings_cover = true;
        self.load_app_settings();
    }

    /// Asks for what the page shows of this computer, which can change outside the app.
    pub(super) fn load_app_settings(&mut self) {
        self.check_agents();
        self.read_login_item();
    }

    /// Goes on with the page in the shell once the app is connected. Returns whether it did.
    pub(super) fn move_app_settings_into_shell(&mut self) -> bool {
        if !self.app_settings_cover || !shows_shell(self) {
            return false;
        }
        self.app_settings_cover = false;
        tracing::info!("The app settings stay open in the shell");
        self.request_destination(Route::AppSettings.into(), OpenIn::Temporary)
    }
}
