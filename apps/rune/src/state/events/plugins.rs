//! What the runtime read about `init.js` and the plugin folders.

use std::path::Path;

use rune::Tx;
use tracing::warn;
use usine_rune_core::commands::BackendEvent;

use crate::state::AppState;

impl AppState {
    pub(super) fn on_plugin_event(&mut self, event: BackendEvent, tx: &mut Tx) {
        match event {
            BackendEvent::PluginFilesLoaded(files) => self.take_plugin_files(files),
            BackendEvent::PluginRemoved(id) => self.remove_script(&id),
            BackendEvent::PathReady(path) => self.reveal_path(&path, tx),
            BackendEvent::DesktopPluginCreated {
                request,
                id,
                result,
            } => self.finish_new_plugin(request, id, result, tx),
            BackendEvent::PluginFetched {
                plugin,
                request,
                result,
            } => self.finish_fetch(&plugin, request, result),
            _ => {}
        }
    }

    /// Shows `path` in the file manager.
    pub(crate) fn reveal_path(&mut self, path: &Path, tx: &mut Tx) {
        if let Err(error) = tx.reveal_path(path) {
            warn!(path = %path.display(), %error, "The file manager can't show the path");
            self.push_toast_tx(format!("Could not reveal the folder: {error}"), true, tx);
        }
    }
}
