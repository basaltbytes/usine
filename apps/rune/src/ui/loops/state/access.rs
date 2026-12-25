//! What a member can change on the Loops page.

use tracing::info;
use usine_rune_core::api::types::{ConfigurationEntityKey, ConfigurationEntityView};

use super::LoopsUiState;

/// What the member can do with the project's loops, labels, and lanes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LoopsAccess {
    #[default]
    ReadOnly,
    Edit,
}

impl LoopsAccess {
    /// Reads the server's answer on the project entity. Without an answer, the access is read-only.
    pub(super) fn of(project: Option<&ConfigurationEntityView>) -> Self {
        let can = project.and_then(|project| project.can.as_ref());
        if can.is_some_and(|can| can.replace_configuration_entity.allowed) {
            Self::Edit
        } else {
            Self::ReadOnly
        }
    }
}

impl LoopsUiState {
    /// Returns whether the member can change the project's loops, labels, and lanes.
    pub fn can_edit(&self) -> bool {
        self.access == LoopsAccess::Edit
    }

    /// Returns whether the drawer's YAML is unedited text that the member can only read. The next
    /// revision replaces it.
    pub(super) fn shows_viewed_yaml(&self) -> bool {
        !self.can_edit() && !self.has_yaml_edits()
    }

    /// Shows the loop's current YAML to a member who can only read it, and keeps their unsaved edits.
    pub(super) fn show_current_yaml(&mut self) {
        if self.shows_viewed_yaml()
            && let Some(id) = self.drawer_loop.clone()
        {
            self.sync_yaml_buffer(&id);
        }
    }

    /// Drops the access that an earlier read gave when the project's entity can't be read again.
    pub(crate) fn handle_entity_reload_failed(
        &mut self,
        project: &str,
        key: &ConfigurationEntityKey,
    ) {
        if key.kind == "project" && self.project.as_deref() == Some(project) {
            info!(
                project,
                "The Loops page is read-only: the project's reload failed"
            );
            self.access = LoopsAccess::ReadOnly;
            self.show_current_yaml();
        }
    }

    /// Closes the forms and pickers that change a loop or a label.
    pub(in crate::ui::loops) fn close_editors(&mut self) {
        self.open_moment = None;
        self.open_moment_anchor = None;
        self.open_label = None;
        self.outcome_form = None;
        self.payload_picker_open = None;
        self.trigger_add_picker = None;
        self.prompt_editing = false;
        self.writing_sheet_open = false;
        self.agent_select.close();
        self.fix_loop_select.close();
    }
}
