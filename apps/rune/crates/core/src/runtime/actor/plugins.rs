//! The scripts of the desktop app: `init.js` and the plugin folders.

use std::sync::Arc;

use tracing::warn;

use super::RuntimeActor;
use crate::commands::{AppCommand, BackendEvent};
use crate::plugins::{PluginFiles, PluginReader, ScriptFolders, blocked, prepare};

impl RuntimeActor {
    /// Tells the app which scripts are off, then reads their files.
    pub(super) fn start_plugins(&mut self) {
        let blocked = blocked::take(&self.paths.blocked_plugin_file);
        if let Some(id) = blocked.clone() {
            warn!(plugin = %id, "Script turned off: the window stopped responding while it ran");
            self.keep_preference(move |config| config.set_plugin_enabled(id.clone(), false));
        }
        let none = self.options.no_plugins || self.options.smoke_test;
        self.sink.emit(BackendEvent::PluginFilesLoaded(PluginFiles {
            complete: none,
            disabled: Some(self.config.values().disabled_plugins()),
            blocked,
            ..PluginFiles::default()
        }));
        if !none {
            let reader = PluginReader::start(self.script_folders(), Arc::clone(&self.sink));
            self.plugins = Some(reader);
        }
    }

    fn script_folders(&self) -> ScriptFolders {
        let extra = self.options.plugin_dirs.clone();
        ScriptFolders::new(self.paths.config_dir.clone(), extra)
    }

    pub(super) fn emit_disabled_plugins(&self) {
        self.sink.emit(BackendEvent::PluginFilesLoaded(PluginFiles {
            disabled: Some(self.config.values().disabled_plugins()),
            ..PluginFiles::default()
        }));
    }

    pub(super) fn handle_plugin_command(&mut self, cmd: &AppCommand) {
        match cmd {
            AppCommand::LoadDesktopPlugins { id } => {
                if let Some(reader) = &self.plugins {
                    reader.reload(id.clone());
                }
            }
            AppCommand::SetPluginEnabled { id, enabled } => {
                let (id, enabled) = (id.clone(), *enabled);
                self.keep_preference(move |config| config.set_plugin_enabled(id.clone(), enabled));
            }
            AppCommand::PreparePluginPath(reveal) => {
                let (folders, reveal) = (self.script_folders(), *reveal);
                let sink = Arc::clone(&self.sink);
                tokio::task::spawn_blocking(move || match prepare(&folders, reveal) {
                    Ok(path) => sink.emit(BackendEvent::PathReady(path)),
                    Err(error) => {
                        let folder = folders.plugins();
                        warn!(folder = %folder.display(), %error, "The path can't be made");
                        sink.emit(BackendEvent::ActionFinished {
                            label: "Reveal".to_owned(),
                            error: Some(error.to_string()),
                        });
                    }
                });
            }
            _ => {}
        }
    }
}
