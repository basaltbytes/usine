//! Backend event reducer for the saved connections.

use usine_rune_core::config::SavedConnection;
use usine_rune_core::keychain::KeychainStatus;

use crate::state::AppState;

impl AppState {
    pub(super) fn on_connections_updated(
        &mut self,
        connections: Vec<SavedConnection>,
        active_connection_id: Option<String>,
        running_connection_id: Option<String>,
        keychain_status: KeychainStatus,
    ) {
        let was_loaded = self.connections_loaded;
        let prev_effective_id = self.effective_connection_id().map(ToOwned::to_owned);
        let grew = connections.len() > self.connections.len();
        self.connections_loaded = true;
        self.connections = connections;
        self.active_connection_id = active_connection_id;
        self.running_connection_id = running_connection_id;
        self.keychain_status = keychain_status;
        self.forget_removed_connection();
        let next_effective_id = self.effective_connection_id();
        let next_is_none = next_effective_id.is_none();
        let target_changed = next_effective_id != prev_effective_id.as_deref();
        if (was_loaded || prev_effective_id.is_some()) && target_changed {
            self.reset_instance_state();
            if self.connections.is_empty() && next_is_none {
                self.connections_modal_open = false;
            }
        }
        if grew && self.add_remote_error.is_some() {
            self.add_remote_error = None;
        }
    }
}
