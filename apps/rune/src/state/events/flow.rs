//! Backend event reducers for the Flow view of a project's loops.

use usine_rune_core::api::types::ConfigurationEntityKey;
use usine_rune_core::flow::EntitySaveResult;

use crate::state::AppState;

impl AppState {
    pub(super) fn on_flow_entity_reload_failed(
        &mut self,
        project: &str,
        key: &ConfigurationEntityKey,
        error: &str,
    ) {
        self.loops_ui.handle_entity_reload_failed(project, key);
        let label = format!("Reload {} {}", key.kind, key.identifier);
        self.push_toast(format!("{label}: {error}"), true);
    }

    pub(super) fn on_flow_save_finished(
        &mut self,
        project: &str,
        results: &[EntitySaveResult],
        summary: String,
    ) {
        let had_error = self
            .loops_ui
            .handle_save_finished(project, results, &summary);
        self.push_toast(summary, had_error);
    }
}
