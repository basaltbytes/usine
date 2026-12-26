//! The last read of each loop, for a member who can only read it.

use usine_rune_core::flow::{FlowLoop, StoredEntity};

use super::LoopsUiState;

impl LoopsUiState {
    /// Stores a loop as the server returned it.
    pub(super) fn store_read_loop(&mut self, id: &str, entity: StoredEntity, flow: FlowLoop) {
        self.replaced_reads.remove(id);
        self.stored_loops.insert(id.to_owned(), (entity, flow));
    }

    /// Stores the draft of a loop that a form save stored at `revision`. The reply has no YAML, so the
    /// stored copy has the draft's, from before the save. The read that it replaces stays available
    /// to a member who can only read.
    pub(super) fn store_saved_loop(&mut self, loop_id: &str, revision: u64) {
        let Some(draft) = self.drafts.loops.get(loop_id) else {
            return;
        };
        if self.viewer_has_read(loop_id, revision) {
            return;
        }
        let mut entity = draft.stored.clone();
        entity.value = draft.value.clone();
        entity.number = revision;
        let saved = (entity, draft.flow.clone());
        if let Some(replaced) = self.stored_loops.insert(loop_id.to_owned(), saved) {
            // An earlier entry is the read, and `replaced` is then the copy of an earlier save.
            self.replaced_reads
                .entry(loop_id.to_owned())
                .or_insert(replaced);
        }
    }

    /// Returns whether a member who can only read has the loop at `revision` or later. The reply to a
    /// form save doesn't replace that read.
    fn viewer_has_read(&self, loop_id: &str, revision: u64) -> bool {
        !self.can_edit()
            && self
                .stored_loops
                .get(loop_id)
                .is_some_and(|(stored, _)| stored.number >= revision)
    }

    /// Returns the loop that the page shows without its draft: the stored copy, or for a member who
    /// can only read, the last read if it isn't older.
    pub(super) fn current_loop(&self, id: &str) -> Option<&(StoredEntity, FlowLoop)> {
        let stored = self.stored_loops.get(id)?;
        let read = self
            .replaced_reads
            .get(id)
            .filter(|(read, _)| !self.can_edit() && read.number >= stored.0.number);
        Some(read.unwrap_or(stored))
    }

    /// Returns the YAML of the last read of a loop that the reply to a form save replaced, unless a
    /// later save of the YAML replaced it too.
    pub(in crate::ui::loops) fn replaced_yaml(&self, id: &str) -> Option<&str> {
        let (read, _) = self.replaced_reads.get(id)?;
        let saved_later = self
            .saved_yaml
            .get(id)
            .is_some_and(|(revision, _)| *revision > read.number);
        (!saved_later).then_some(read.text.as_str())
    }
}
