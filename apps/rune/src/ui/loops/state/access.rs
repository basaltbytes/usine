//! What a member can change on the Loops page.

use usine_rune_core::api::types::ConfigurationEntityView;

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
    }
}
