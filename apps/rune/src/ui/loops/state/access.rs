//! What a member can change on the Loops page.

use super::LoopsUiState;

impl LoopsUiState {
    /// Returns whether the member can change the project's loops, labels, and lanes. The server
    /// answers on the project entity, so nothing can be edited before that entity loads.
    pub fn can_edit(&self) -> bool {
        self.stored_project.as_ref().is_some_and(|project| {
            project
                .can
                .as_ref()
                .is_none_or(|can| can.replace_configuration_entity.allowed)
        })
    }

    /// Closes the forms and pickers that change a loop or a label.
    pub(super) fn close_editors(&mut self) {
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
