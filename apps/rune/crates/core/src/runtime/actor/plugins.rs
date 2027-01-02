//! The scripts of the desktop app: `init.js` and the plugin folders.

use std::sync::{Arc, Weak};

use reqwest::Url;
use tracing::{info, warn};

use super::RuntimeActor;
use crate::commands::{AppCommand, BackendEvent};
use crate::plugins::{
    Approvals, HttpError, NewPlugin, Permissions, PluginFiles, PluginHttp, PluginId, PluginReader,
    PluginRequest, ScriptFolders, TIME_LIMIT, blocked, prepare,
};

impl RuntimeActor {
    /// Tells the app which scripts are off, then reads their files.
    pub(super) fn start_plugins(&mut self) {
        let blocked = blocked::read(&self.paths.blocked_plugin_file);
        if let Some(id) = blocked.clone() {
            warn!(plugin = %id, "Script turned off: the window stopped responding while it ran");
            self.blocked_plugin = Some(id.clone());
            self.keep_preference(move |config| config.set_plugin_enabled(id.clone(), false));
        }
        let left_out = if self.options.no_plugins {
            Some("--no-plugins")
        } else if self.options.smoke_test {
            Some("smoke test")
        } else {
            None
        };
        if left_out.is_none() {
            self.plugin_approvals = Some(Approvals::read(&self.paths.plugin_approvals_file));
        }
        let approvals = self.plugin_approvals.as_ref().map(Approvals::of_user);
        self.sink.emit(BackendEvent::PluginFilesLoaded(PluginFiles {
            complete: left_out.is_some(),
            disabled: Some(self.config.values().disabled_plugins()),
            approvals: approvals.cloned(),
            blocked,
            ..PluginFiles::default()
        }));
        if let Some(reason) = left_out {
            info!(reason, "Scripts are not read");
            return;
        }
        let reader = PluginReader::start(self.script_folders(), Arc::clone(&self.sink));
        self.plugins = Some(reader);
    }

    /// Removes the note about a script that blocked the window, once `config.json` has it off. The
    /// app can stop before that, and the next launch then needs the note again.
    pub(super) fn acknowledge_blocked_plugin(&mut self) {
        if self.config.is_saved()
            && let Some(id) = self.blocked_plugin.take()
        {
            blocked::acknowledge(&self.paths.blocked_plugin_file, &id);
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
            AppCommand::LoadDesktopPlugins { id } => match &self.plugins {
                Some(reader) => reader.reload(id.clone()),
                // The app reads no scripts in this launch, so there still are none.
                None => self.sink.emit(BackendEvent::PluginFilesLoaded(PluginFiles {
                    complete: true,
                    ..PluginFiles::default()
                })),
            },
            AppCommand::SetPluginEnabled { id, enabled } => {
                let (id, enabled) = (id.clone(), *enabled);
                self.keep_preference(move |config| config.set_plugin_enabled(id.clone(), enabled));
            }
            AppCommand::ApproveDesktopPlugin { id, permissions } => {
                self.approve_plugin(id.clone(), permissions.clone());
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
            AppCommand::CreateDesktopPlugin {
                request,
                plugin,
                hidden,
            } => self.create_plugin(*request, plugin.clone(), hidden.clone()),
            AppCommand::PluginFetch {
                plugin,
                request,
                what,
                wanted,
            } => self.fetch_for_plugin(plugin.clone(), *request, what, wanted.clone()),
            _ => {}
        }
    }

    /// Writes the file itself, so that two approvals are written in their order.
    fn approve_plugin(&mut self, id: PluginId, permissions: Permissions) {
        // A write without a read would remove the other approvals.
        let Some(approvals) = &mut self.plugin_approvals else {
            warn!(plugin = %id, "Approval ignored: scripts are not read");
            return;
        };
        info!(plugin = %id, ?permissions, "Plugin approved");
        let path = &self.paths.plugin_approvals_file;
        if let Err(error) = approvals.approve(path, id.clone(), permissions) {
            warn!(plugin = %id, %error, "Approval not saved");
            self.sink.emit(BackendEvent::ActionFinished {
                label: "Approval not saved".to_owned(),
                error: Some(error.to_string()),
            });
        }
    }

    fn fetch_for_plugin(
        &self,
        plugin: String,
        request: u64,
        what: &PluginRequest,
        wanted: Weak<()>,
    ) {
        let (what, sink) = (what.clone(), Arc::clone(&self.sink));
        let instances = self.instance_addresses();
        let http = Arc::clone(&self.plugin_http);
        tokio::spawn(async move {
            let result = match http.get_or_try_init(PluginHttp::new).await {
                Ok(http) => {
                    http.fetch(&plugin, what, &wanted, &instances, TIME_LIMIT)
                        .await
                }
                Err(error) => {
                    warn!(%plugin, %error, "No client for the requests of scripts");
                    Err(HttpError::no_client(&what, error))
                }
            };
            sink.emit(BackendEvent::PluginFetched {
                plugin,
                request,
                result,
            });
        });
    }

    /// The addresses of every saved instance, and of the connected one.
    fn instance_addresses(&self) -> Vec<Url> {
        let saved = self.config.values().connections.iter();
        let saved = saved.filter_map(|connection| connection.origin());
        let connected = [self.active_target.origin(), self.snapshot.url.as_deref()];
        let addresses = saved.chain(connected.into_iter().flatten());
        addresses
            .filter_map(|address| {
                let parsed = Url::parse(address);
                parsed
                    .inspect_err(|error| warn!(address, %error, "No address of an instance"))
                    .ok()
            })
            .collect()
    }

    fn create_plugin(&self, request: u64, plugin: NewPlugin, hidden: Option<String>) {
        let (folders, sink) = (self.script_folders(), Arc::clone(&self.sink));
        let hidden = match self.plugins {
            Some(_) => hidden,
            None => Some("usine runs without plugins. Start it without --no-plugins.".to_owned()),
        };
        tokio::task::spawn_blocking(move || {
            let result = plugin.create(&folders, hidden);
            if let Err(reason) = &result {
                warn!(plugin = plugin.id(), ?reason, "Plugin not created");
            }
            let id = plugin.id().to_owned();
            sink.emit(BackendEvent::DesktopPluginCreated {
                request,
                id,
                result,
            });
        });
    }
}
