//! The YAML in the loop drawer: whether the member edited it, and its save.

use rune::TextEdit;
use tracing::info;
use usine_rune_core::api::types::ConfigurationEntityView;
use usine_rune_core::flow::new_save_id;

use super::{DrawerEditorMode, LoopsUiState};

/// A save of the drawer's YAML that the server hasn't answered.
pub(super) struct YamlSave {
    id: String,
    /// The loop's YAML that the edit started from.
    original: String,
    /// Whether the drawer still holds the sent text, with the edits made since. Reads then leave it
    /// alone: an edit undone since looks like the loop's text from before the save.
    in_drawer: bool,
}

impl LoopsUiState {
    /// Returns whether a save waits for the server's answer.
    pub fn is_saving(&self) -> bool {
        self.saving || self.yaml_save.is_some()
    }

    /// Returns the revision and the text that the drawer's YAML is compared with.
    pub(in crate::ui::loops) fn yaml_base(&self, id: &str) -> Option<(u64, &str)> {
        if let Some((revision, text)) = self.saved_yaml.get(id) {
            return Some((*revision, text));
        }
        let (stored, _) = self.stored_loops.get(id)?;
        Some((stored.number, &stored.text))
    }

    pub fn is_yaml_dirty(&self) -> bool {
        self.drawer_mode == DrawerEditorMode::Yaml && self.has_yaml_edits()
    }

    fn has_yaml_edits(&self) -> bool {
        self.drawer_loop
            .as_deref()
            .and_then(|id| self.yaml_base(id))
            .is_some_and(|(_, text)| self.yaml_edit.text != text)
    }

    /// Returns whether the drawer's YAML has no edits of the member, so that it can follow the next
    /// revision. Ask before the stored loop changes.
    pub(super) fn follows_yaml(&self) -> bool {
        !self.has_yaml_edits() && !self.yaml_save.as_ref().is_some_and(|save| save.in_drawer)
    }

    /// Replaces the drawer's YAML with the loop's, and leaves the form as it is.
    pub(in crate::ui::loops) fn sync_yaml_buffer(&mut self, loop_id: &str) {
        if let Some((_, text)) = self.yaml_base(loop_id)
            && self.yaml_edit.text != text
        {
            self.yaml_edit = TextEdit::new(text.to_owned());
            self.release_yaml_save();
        }
    }

    /// Updates the drawer after the stored loop changed, and keeps unsaved edits.
    /// `follows_yaml` is the answer from before the change.
    pub(super) fn refresh_drawer_buffers(&mut self, loop_id: &str, follows_yaml: bool) {
        if self.drafts.loops.contains_key(loop_id) {
            if follows_yaml {
                self.sync_yaml_buffer(loop_id);
            }
        } else if follows_yaml || !self.is_yaml_dirty() {
            self.sync_drawer_buffers(loop_id);
        }
    }

    /// Fills the drawer with the loop, and drops the edits it held.
    pub(in crate::ui::loops) fn load_drawer_buffers(&mut self, loop_id: &str) {
        self.release_yaml_save();
        self.sync_drawer_buffers(loop_id);
    }

    /// Records that the drawer no longer holds the text of the pending save.
    fn release_yaml_save(&mut self) {
        if let Some(save) = self.yaml_save.as_mut() {
            save.in_drawer = false;
        }
    }

    /// Records a save of the drawer's YAML, whose edit started from `original`, and returns its ID.
    pub(in crate::ui::loops) fn start_yaml_save(&mut self, original: String) -> String {
        let id = new_save_id();
        self.yaml_save = Some(YamlSave {
            id: id.clone(),
            original,
            in_drawer: true,
        });
        id
    }

    /// Records the YAML of a loop that the server saved. `save` is `None` when the editor of the
    /// loop's source saved it.
    pub fn handle_loop_text_saved(
        &mut self,
        save: Option<&str>,
        project: &str,
        name: String,
        revision: u64,
        text: String,
    ) {
        let follows_yaml = self.yaml_edit.text == text || self.follows_yaml();
        if let Some(id) = save {
            self.yaml_save.take_if(|pending| pending.id == id);
        }
        if self.project.as_deref() != Some(project)
            || self
                .saved_yaml
                .get(&name)
                .is_some_and(|(saved, _)| *saved > revision)
        {
            return;
        }
        let in_drawer = self.drawer_loop.as_ref() == Some(&name);
        if in_drawer && !follows_yaml {
            info!(loop_id = %name, revision, "Kept the YAML edits made during a save");
        }
        self.head_number = self.head_number.max(revision);
        self.save_errors.remove(&format!("loop:{name}"));
        self.loop_problems.remove(&name);
        self.check_errors.remove(&name);
        self.drafts.loops.remove(&name);
        if self
            .stored_loops
            .get(&name)
            .is_some_and(|(stored, _)| stored.number >= revision)
        {
            if in_drawer && follows_yaml {
                self.sync_drawer_buffers(&name);
            }
        } else {
            self.saved_yaml.insert(name.clone(), (revision, text));
            if in_drawer && follows_yaml {
                self.sync_yaml_buffer(&name);
            }
        }
    }

    /// Ends the YAML save `id` that the server didn't accept. YAML that is back at the text from
    /// before the edit has no edits left, so it follows the loop again.
    pub fn handle_loop_text_save_failed(&mut self, id: &str) {
        let Some(save) = self.yaml_save.take_if(|pending| pending.id == id) else {
            return;
        };
        if let Some(loop_id) = self.drawer_loop.clone()
            && save.in_drawer
            && self.yaml_edit.text == save.original
        {
            info!(%loop_id, "Refreshed the YAML whose edit was undone before its save failed");
            self.refresh_drawer_buffers(&loop_id, true);
        }
    }

    /// Ends the pending YAML save when its answer can't arrive anymore.
    pub fn abandon_yaml_save(&mut self) {
        if let Some(id) = self.yaml_save.as_ref().map(|save| save.id.clone()) {
            info!("Stopped waiting for a YAML save: the server isn't ready");
            self.handle_loop_text_save_failed(&id);
        }
    }

    /// Drops the acknowledged YAML of a loop once a read delivers its revision or a later one.
    pub(super) fn reconcile_saved_yaml(&mut self, entity: &ConfigurationEntityView) {
        let id = &entity.key.identifier;
        if self
            .saved_yaml
            .get(id)
            .is_some_and(|(revision, _)| entity.number >= *revision)
        {
            self.saved_yaml.remove(id);
            if !self.drafts.loops.contains_key(id) {
                self.drafts.reload_loop(entity);
            }
        }
    }
}
