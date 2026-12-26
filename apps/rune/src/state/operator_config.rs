//! Applies what the operator writes in `config.json` by hand: key bindings and layout.

use std::fmt::Display;

use rune::Tx;
use tracing::warn;
use usine_rune_core::config::OperatorConfig;

use super::AppState;
use crate::commands::{SkippedBinding, StoppedBindings};
use crate::slots::SkippedEntry;
use crate::ui::app_settings;

impl AppState {
    /// Applies `config`, and names the entries that it left out in one toast. While the file can't
    /// be read or written, the keys and the layout stay as they are and the window says why.
    pub(super) fn apply_operator_config(
        &mut self,
        config: Result<OperatorConfig, String>,
        tx: &mut Tx,
    ) {
        let config = match config {
            Ok(config) => config,
            Err(error) => {
                self.config_error = Some(error);
                return;
            }
        };
        self.config_error = None;
        let keymap = self.commands.set_keymap(&config.keymap);
        let layout = self.slots.set_layout(&config.layout);
        app_settings::close_without_rows(self);
        if !self.slots.overview.lists("needs-attention") {
            // Nobody can answer the question any more, and it holds back the approval of its run.
            self.overview_confirm_cancel = None;
        }
        self.load_missing_statistics();
        if self.desktop_plugins.is_settled() {
            self.report(&config.skipped, keymap, layout, tx);
        } else {
            // A script can still register an ID that nothing has now. The host calls
            // `report_unknown_ids` once the scripts have registered theirs.
            self.notify_skipped(&config.skipped, &keymap, &layout, tx);
        }
    }

    /// Names what `config.json` holds that no command, slot entry, or theme registered by now has,
    /// in one notice. The script host calls this after it loaded the scripts. The log also
    /// names the key bindings of the app and the scripts that have no effect.
    pub fn report_unknown_ids(&mut self, tx: &mut Tx) {
        self.report(&[], Vec::new(), Vec::new(), tx);
    }

    /// Names the key bindings that stopped when an experimental feature was turned off. While the
    /// scripts load, it leaves that to [`Self::report_unknown_ids`].
    pub(super) fn report_stopped(&mut self, stopped: &StoppedBindings) {
        if !self.desktop_plugins.is_settled() {
            return;
        }
        for (script, binding) in &stopped.scripts {
            self.note_refusal(script, &binding.to_string());
        }
        if let Some(notice) = skipped_notice(&[], &stopped.keymap, &[]) {
            self.push_toast(notice, true);
        }
    }

    fn report(
        &mut self,
        file: &[String],
        mut keymap: Vec<SkippedBinding>,
        mut layout: Vec<SkippedEntry>,
        tx: &mut Tx,
    ) {
        for binding in self.commands.unresolved_in_code() {
            warn!(%binding, "Key binding from code has no effect");
        }
        for (script, binding) in self.commands.refused_in_scripts() {
            self.note_refusal(&script, &binding.to_string());
        }
        // The IDs of a script that is off, or that failed, come back with it.
        let host = &self.desktop_plugins;
        let explained = |id: Option<&str>| id.is_some_and(|id| host.explains(id));
        let unresolved = self.commands.unresolved().into_iter();
        keymap.extend(unresolved.filter(|binding| !explained(binding.unknown_command())));
        let unresolved = self.slots.unresolved().into_iter();
        layout.extend(unresolved.filter(|entry| !explained(entry.unknown_entry())));
        let file: Vec<_> = file
            .iter()
            .cloned()
            .chain(self.themes.unresolved())
            .collect();
        self.notify_skipped(&file, &keymap, &layout, tx);
    }

    fn notify_skipped(
        &mut self,
        file: &[String],
        keymap: &[SkippedBinding],
        layout: &[SkippedEntry],
        tx: &mut Tx,
    ) {
        if let Some(notice) = skipped_notice(file, keymap, layout) {
            self.push_toast_tx(notice, true, tx);
        }
    }
}

/// The one notice for everything that has no effect, or `None` when there is nothing.
fn skipped_notice(
    file: &[String],
    keymap: &[SkippedBinding],
    layout: &[SkippedEntry],
) -> Option<String> {
    let notices = [
        skipped("config.json", file),
        skipped("the config.json keymap", keymap),
        skipped("the config.json layout", layout),
    ];
    let notices: Vec<String> = notices.into_iter().flatten().collect();
    if notices.is_empty() {
        return None;
    }
    let notice = notices.join(" ");
    warn!(%notice, "Operator config not fully applied");
    Some(notice)
}

fn skipped(place: &str, entries: &[impl Display]) -> Option<String> {
    let entries: Vec<String> = entries.iter().map(ToString::to_string).collect();
    (!entries.is_empty()).then(|| format!("Skipped in {place}: {}.", entries.join(", ")))
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::state::Route;
    use crate::ui::tests::build_scene_runtime;
    use rune::Runtime;
    use rune::TextEdit;
    use usine_rune_core::commands::{AppCommand, BackendEvent};
    use usine_rune_core::config::SavedConnection;
    use usine_rune_core::keychain::KeychainStatus;

    /// Catches changes that look saved while `config.json` can't be read: a notice that goes away
    /// on its own or with the instance's own errors, that the start screens leave out or give no
    /// way to clear, or that outlives the problem.
    #[test]
    fn the_window_says_that_changes_are_not_saved_until_the_file_loads() {
        for scene in ["overview", "first-launch"] {
            let (mut rt, mut sent) = build_scene_runtime(scene);
            let apply = |rt: &mut Runtime<AppState>, event| {
                rt.update(|state, tx| state.apply_backend_event(event, tx));
                rt.settle_all();
                rt.frame(60.0);
                rt.find("config-notice").is_some()
            };
            let error = "config.json can't be read: trailing comma at line 3 column 5";
            let unreadable = BackendEvent::OperatorConfigLoaded(Err(error.to_owned()));
            assert!(apply(&mut rt, unreadable), "{scene}");
            assert!(apply(&mut rt, BackendEvent::ErrorBanner(None)), "{scene}");

            while sent.try_recv().is_ok() {}
            rt.click("config-notice-reload");
            assert!(matches!(sent.try_recv(), Ok(AppCommand::ReloadConfig)));
            let loaded = BackendEvent::OperatorConfigLoaded(Ok(OperatorConfig::default()));
            assert!(!apply(&mut rt, loaded), "{scene}");
        }
    }

    /// Catches a wrong value that falls back to its default without a word.
    #[test]
    fn a_value_that_the_app_cannot_read_is_named() {
        let (mut rt, _sent) = build_scene_runtime("overview");
        let config = OperatorConfig {
            skipped: vec!["update_channel (expected `stable` or `next`)".to_owned()],
            ..OperatorConfig::default()
        };
        rt.update(|state, tx| {
            state.apply_backend_event(BackendEvent::OperatorConfigLoaded(Ok(config)), tx);
        });
        assert!(rt.state.has_error_toast("update_channel"));
    }

    /// Catches a page and a draft that go away because `config.json` gives the running connection
    /// another ID, or its first one.
    #[test]
    fn a_new_id_for_the_running_connection_keeps_the_page_and_the_draft() {
        for before in [None, Some("old".to_owned())] {
            let (mut rt, _sent) = build_scene_runtime("overview");
            rt.state.explicit_cli_target = before.is_none();
            let update = |running: Option<String>| {
                let mut connection =
                    SavedConnection::remote("https://usine.example.com".to_owned(), None);
                connection.id = running.clone().unwrap_or_else(|| "new".to_owned());
                BackendEvent::ConnectionsUpdated {
                    active_connection_id: Some(connection.id.clone()),
                    connections: vec![connection],
                    running_connection_id: running,
                    keychain_status: KeychainStatus::Available,
                }
            };
            rt.update(|state, tx| {
                state.apply_backend_event(update(before), tx);
                state.route = Route::Conversations;
                state.composer_input = TextEdit::new("Half a message".to_owned());
            });

            let id = "new".to_owned();
            rt.update(|state, tx| {
                let relinked = BackendEvent::RunningConnectionRelinked { id: id.clone() };
                state.apply_backend_event(relinked, tx);
                state.apply_backend_event(update(Some(id)), tx);
            });
            assert_eq!(rt.state.route, Route::Conversations);
            assert_eq!(rt.state.composer_input.text, "Half a message");
        }
    }

    /// Catches a lane fold that was changed by hand and does not show after a reload.
    #[test]
    fn lane_folds_follow_the_file() {
        let (mut rt, _sent) = build_scene_runtime("overview");
        for lanes in [
            vec![("core/done", true)],
            vec![("core/done", false)],
            vec![],
        ] {
            let lanes: HashMap<_, _> = lanes.iter().map(|(k, v)| ((*k).to_owned(), *v)).collect();
            let loaded = BackendEvent::PreferencesLoaded {
                workspace: Default::default(),
                review_comments: None,
                folded_lanes: lanes.clone().into_iter().collect(),
                folded_sidebar: Default::default(),
                reader: Default::default(),
            };
            rt.update(|state, tx| state.apply_backend_event(loaded, tx));
            assert_eq!(rt.state.board_ui.fold_overrides, lanes);
        }
    }
}
