//! Backend event reducers for the Flow view of a project's loops.

use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};
use usine_rune_core::flow::{EntitySaveResult, short_name};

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
        request_id: u64,
        project: &str,
        results: &[EntitySaveResult],
        summary: String,
    ) {
        let had_error = self
            .loops_ui
            .handle_save_finished(request_id, project, results, &summary);
        self.push_toast(summary, had_error);
    }

    pub(super) fn on_loop_created(
        &mut self,
        project: &str,
        name: &str,
        entity: ConfigurationEntityView,
    ) {
        self.loops_ui
            .handle_loop_created(project, name, entity, self.configuration.as_ref());
        self.push_toast(format!("Created loop {}", short_name(name)), false);
    }
}
