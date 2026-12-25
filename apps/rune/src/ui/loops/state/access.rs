//! What a member can change on the Loops page.

use rune::TextEdit;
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

    /// Returns whether the **YAML** tab shows the loop's current YAML instead of the editor's text.
    /// A member who can only read sees the editor's text only when it holds an edit of theirs.
    pub(in crate::ui::loops) fn shows_viewed_yaml(&self) -> bool {
        !self.can_edit() && !holds_edit(&self.yaml_edit)
    }

    /// Returns the text that the **YAML** tab shows.
    pub(in crate::ui) fn shown_yaml(&self) -> &TextEdit {
        if self.shows_viewed_yaml() {
            &self.viewed_yaml
        } else {
            &self.yaml_edit
        }
    }

    /// Returns the text of [`Self::shown_yaml`] for the editor's selection and scroll position.
    pub(in crate::ui::loops) fn shown_yaml_mut(&mut self) -> &mut TextEdit {
        if self.shows_viewed_yaml() {
            &mut self.viewed_yaml
        } else {
            &mut self.yaml_edit
        }
    }

    /// Shows the loop's current YAML to a member who can only read it. The editor keeps the text that
    /// they typed in, also when they undid the edit, for when they can edit again.
    pub(in crate::ui::loops) fn show_current_yaml(&mut self) {
        if self.can_edit() {
            return;
        }
        if let Some(text) = self.drawer_yaml()
            && self.viewed_yaml.text != text
        {
            self.viewed_yaml = TextEdit::new(text.to_owned());
        }
        self.sync_untouched_yaml();
    }

    /// Returns whether a member who can only read has the loop at `revision` or later. The reply to a
    /// form save has the YAML from before the save, so it doesn't replace that read.
    pub(super) fn viewer_has_read(&self, loop_id: &str, revision: u64) -> bool {
        !self.can_edit()
            && self
                .stored_loops
                .get(loop_id)
                .is_some_and(|(stored, _)| stored.number >= revision)
    }

    /// Moves YAML that the member never typed in to the loop's current revision.
    pub(super) fn sync_untouched_yaml(&mut self) {
        if !is_touched(&self.yaml_edit)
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

/// Returns whether the member typed in `edit`. Typing leaves a history, and
/// [`LoopsUiState::sync_yaml_buffer`] marks text that it replaces with the same text.
pub(in crate::ui::loops) fn is_touched(edit: &TextEdit) -> bool {
    edit.history_len() != (0, 0) || !edit.is_pristine()
}

/// Returns whether the text differs from the one that the undo history of `edit` started from.
fn holds_edit(edit: &TextEdit) -> bool {
    let mut first = edit.clone();
    for _ in 0..first.history_len().0 {
        first.undo();
    }
    first.text != edit.text
}
