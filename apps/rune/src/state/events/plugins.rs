//! What the runtime read about `init.js` and the plugin folders.

use rune::Tx;
use tracing::warn;
use usine_rune_core::commands::BackendEvent;

use crate::state::AppState;

impl AppState {
    pub(super) fn on_plugin_event(&mut self, event: BackendEvent, tx: &mut Tx) {
        match event {
            BackendEvent::PluginFilesLoaded(files) => self.take_plugin_files(files),
            BackendEvent::PluginRemoved(id) => self.remove_script(&id),
            BackendEvent::PathReady(path) => {
                if let Err(error) = tx.reveal_path(&path) {
                    warn!(path = %path.display(), %error, "The file manager can't show the path");
                    self.push_toast_tx(format!("Could not reveal the folder: {error}"), true, tx);
                }
            }
            _ => {}
        }
    }
}
