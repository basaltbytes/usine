//! Saves the app's preferences in `config.json`, and shows what the operator edits there.

use tracing::{info, warn};

use super::RuntimeActor;
use crate::commands::{AppCommand, BackendEvent};
use crate::config::{
    ConfigFile, Flag, PersistedConfig, PresenceChange, ReaderMemory, ReviewComments, SaveError,
    WorkspaceMemory, lane_fold_key,
};
use crate::runtime::connections::ActiveTarget;

impl RuntimeActor {
    /// Emits what the app starts from, with the comments that the operator hasn't sent.
    pub(super) fn emit_saved_state(&mut self) {
        match self.review_comments.load() {
            Ok(comments) => self.emit_preferences(Some(comments)),
            Err(error) => {
                warn!(%error, "Can't read the comments on diff lines");
                self.emit_preferences(None);
                self.sink
                    .emit(BackendEvent::ReviewCommentsSaved(Err(error.to_string())));
            }
        }
    }

    /// Saves the comments, and emits whether that worked.
    pub(super) fn save_review_comments(&mut self, comments: &ReviewComments) -> Result<(), String> {
        let result = self.review_comments.save(comments);
        if let Err(error) = &result {
            warn!(%error, "Failed to save the comments on diff lines");
        }
        let result = result.map_err(|error| error.to_string());
        self.sink
            .emit(BackendEvent::ReviewCommentsSaved(result.clone()));
        result
    }

    /// Emits the preferences that the sidebar, the board, and the run reader start from.
    fn emit_preferences(&mut self, review_comments: Option<ReviewComments>) {
        let config = self.config.values();
        let unfolded = config.folded_lanes.iter().filter(|(_, folded)| !**folded);
        for (project, lane) in unfolded.filter_map(|(key, _)| key.split_once('/')) {
            let lane = (project.to_owned(), lane.to_owned());
            self.active_view.unfolded_lanes.insert(lane);
        }
        self.sink.emit(BackendEvent::PreferencesLoaded {
            reader: ReaderMemory::load(&self.paths.data_dir),
            workspace: WorkspaceMemory::load(&self.paths.data_dir),
            review_comments,
            folded_lanes: config.folded_lanes.clone(),
            folded_sidebar: config.folded_sidebar.clone(),
        });
    }

    pub(super) fn emit_presence(&self) {
        let presence = self.config.values().presence();
        self.sink.emit(BackendEvent::PresenceLoaded(presence));
    }

    pub(super) fn emit_theme(&self) {
        let theme = self.config.values().theme.clone();
        self.sink.emit(BackendEvent::ThemeLoaded(theme));
    }

    pub(super) fn emit_experimental(&self) {
        let config = self.config.values();
        self.sink.emit(BackendEvent::ExperimentalLoaded {
            flags: config.experimental.clone(),
            keymap: config.operator.keymap.clone(),
        });
    }

    /// Emits the operator's own settings, then why changes are not being saved, if they are not.
    pub(super) fn emit_operator_config(&self) {
        let failure = self.config.failure();
        if !matches!(failure, Some(error) if error.is_read()) {
            let operator = self.config.values().operator.clone();
            self.sink
                .emit(BackendEvent::OperatorConfigLoaded(Ok(operator)));
        }
        if let Some(error) = failure {
            self.sink
                .emit(BackendEvent::OperatorConfigLoaded(Err(error.to_string())));
        }
    }

    pub(super) fn reload_config(&mut self) {
        self.config.reload();
        self.acknowledge_blocked_plugin();
        self.show_hand_edits();
        self.emit_operator_config();
    }

    /// Saves `change`, or reports that the action `label` failed. A failed change does not apply.
    pub(in crate::runtime) fn save_action<T>(
        &mut self,
        label: &str,
        change: impl Fn(&mut PersistedConfig) -> T,
    ) -> Option<T> {
        self.file_action(label, |file| file.save(change))
    }

    /// Runs `action`, which saves the file, or reports that the action `label` failed.
    pub(in crate::runtime) fn file_action<T>(
        &mut self,
        label: &str,
        action: impl FnOnce(&mut ConfigFile) -> Result<T, SaveError>,
    ) -> Option<T> {
        let failure = self.config.failure().cloned();
        let result = action(&mut self.config);
        self.after_save(failure.as_ref());
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                warn!(action = label, %error, "Action failed because it could not be saved");
                self.sink.emit(BackendEvent::ActionFinished {
                    label: label.to_owned(),
                    error: Some(error.to_string()),
                });
                None
            }
        }
    }

    /// Applies `change` now, and saves it now or as soon as the file can be read and written.
    /// `change` runs more than once, and must do the same each time.
    pub(in crate::runtime) fn keep_preference<T>(
        &mut self,
        change: impl Fn(&mut PersistedConfig) -> T + Send + 'static,
    ) -> T {
        let failure = self.config.failure().cloned();
        let value = self.config.keep(change);
        self.after_save(failure.as_ref());
        value
    }

    fn after_save(&mut self, failure_before: Option<&SaveError>) {
        self.acknowledge_blocked_plugin();
        let operator = self.show_hand_edits();
        if operator || self.config.failure() != failure_before {
            self.emit_operator_config();
        }
    }

    /// Applies what a hand edit changed. Returns whether the notice about the values that the app
    /// can't use needs an update.
    fn show_hand_edits(&mut self) -> bool {
        let edits = self.config.take_edits();
        for moved in &edits.moved {
            self.follow_moved(moved);
        }
        if edits.connections {
            self.relink_active_target(&edits.moved);
            self.emit_connections_updated();
            // As at launch, the app opens the connection that the file names when none is open.
            if matches!(self.active_target, ActiveTarget::None)
                && let Some(connection) = self.config.values().active_connection()
            {
                let id = connection.id.clone();
                self.deferred_commands
                    .push_back(AppCommand::SelectConnection { id });
            }
        }
        if edits.folds {
            self.emit_preferences(None);
        }
        if edits.presence {
            self.emit_presence();
        }
        if edits.plugins {
            self.emit_disabled_plugins();
        }
        if edits.harnesses {
            self.computers.mark_stale();
        }
        if edits.theme {
            self.emit_theme();
        }
        if edits.experimental {
            self.emit_experimental();
        }
        if edits.update_channel {
            self.start_updater();
        }
        edits.operator || edits.theme
    }

    pub(super) fn persist_presence(&mut self, change: PresenceChange) {
        self.keep_preference(move |config| config.change_presence(change));
    }

    pub(super) fn persist_theme(&mut self, id: String) {
        self.keep_preference(move |config| config.theme = Some(id.clone()));
    }

    pub(super) fn persist_experimental(&mut self, flag: Flag, on: bool) {
        info!(flag = flag.name(), on, "Changing an experimental feature");
        self.keep_preference(move |config| config.experimental.set(flag, on));
    }

    pub(super) fn persist_sidebar_folded(&mut self, key: String, folded: bool) {
        self.keep_preference(move |config| config.set_sidebar_folded(key.clone(), folded));
    }

    pub(super) fn persist_lane_folded(&mut self, project: &str, lane_id: &str, folded: bool) {
        let key = lane_fold_key(project, lane_id);
        self.keep_preference(move |config| config.set_lane_folded(key.clone(), folded));
        if folded {
            self.active_view
                .unfolded_lanes
                .remove(&(project.to_owned(), lane_id.to_owned()));
        }
    }
}
