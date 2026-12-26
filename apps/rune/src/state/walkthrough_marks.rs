//! The review marks of walkthroughs. As on the server, a member has one set for each output of a
//! run, and every page that shows the output shows and saves that set.

use std::collections::HashSet;

use usine_rune_core::commands::AppCommand;
use usine_rune_core::walkthrough::{
    WalkthroughPayload, WalkthroughReviewState, empty_review_state, reconcile_review_state,
};

use super::{AppState, TaskState};

/// A run and the name of its output.
pub type OutputKey = (String, String);

/// How far the read of the marks is. Marks have one read, so no answer replaces what the operator
/// marked after it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MarksRead {
    /// No read is on its way. After a reset, it starts when the save on its way has ended.
    #[default]
    Unread,
    /// Waits for the answer to the read with this number, and takes no other.
    Reading(u64),
    /// The server didn't send its marks, and the operator marked nothing since.
    Failed,
    Done,
}

/// The review marks of one walkthrough output.
#[derive(Clone, Debug, Default)]
pub struct WalkthroughMarks {
    pub read: MarksRead,
    /// Whether [`Self::state`] is compared with the content of the walkthrough.
    pub reconciled: bool,
    pub state: Option<WalkthroughReviewState>,
    pub persist_failed: bool,
    pub reset_sections: Vec<String>,
    pub reset_files: Vec<String>,
    pub reset_dismissed: bool,
    last_save: u64,
    saving: bool,
}

impl WalkthroughMarks {
    /// Marks that are read and compared with the walkthrough, for scenes and tests.
    pub fn loaded(state: WalkthroughReviewState) -> Self {
        Self {
            read: MarksRead::Done,
            reconciled: true,
            state: Some(state),
            ..Self::default()
        }
    }

    /// Whether the operator can change the marks.
    pub fn ready(&self) -> bool {
        matches!(self.read, MarksRead::Failed | MarksRead::Done)
    }

    /// Drops the marks of what changed since they were made. Returns the marks to save if any went.
    fn reconcile(&mut self, payload: &WalkthroughPayload) -> Option<WalkthroughReviewState> {
        self.reconciled = true;
        if self.read == MarksRead::Failed {
            self.state
                .get_or_insert_with(|| empty_review_state(payload));
            return None;
        }
        let kept = reconcile_review_state(payload, self.state.take());
        self.reset_sections = kept.reset_sections;
        self.reset_files = kept.reset_files;
        self.reset_dismissed = false;
        let changed = kept.changed.then(|| kept.state.clone());
        self.state = Some(kept.state);
        changed
    }
}

/// The content of a walkthrough, from a page that has it.
fn payload_of<'a>(
    mut pages: impl Iterator<Item = &'a TaskState>,
    key: &OutputKey,
) -> Option<&'a WalkthroughPayload> {
    pages.find_map(|page| {
        let decoded = page.outputs_cache.get(key)?.decoded_walkthrough.as_ref();
        decoded?.as_ref().ok()
    })
}

impl AppState {
    /// Reads the marks of a walkthrough, unless the app has them or waits for them.
    pub(crate) fn load_walkthrough_marks(&mut self, run_id: String, name: String) {
        let key = (run_id, name);
        let known = self.walkthrough_marks.get(&key);
        if known.is_some_and(|marks| marks.read != MarksRead::Failed) {
            return;
        }
        self.walkthrough_marks
            .insert(key.clone(), WalkthroughMarks::default());
        self.read_walkthrough_marks(key);
    }

    /// Starts a read under a new number, so no answer to an earlier read is taken for its own.
    fn read_walkthrough_marks(&mut self, key: OutputKey) {
        let Some(marks) = self.walkthrough_marks.get_mut(&key) else {
            return;
        };
        self.last_marks_read += 1;
        let read = self.last_marks_read;
        marks.read = MarksRead::Reading(read);
        let (run_id, name) = key;
        self.send(AppCommand::LoadWalkthroughReview { run_id, name, read });
    }

    pub(super) fn on_walkthrough_review_loaded(
        &mut self,
        run_id: String,
        name: String,
        read: u64,
        result: Result<Option<WalkthroughReviewState>, String>,
    ) {
        let key = (run_id, name);
        let waiting = |marks: &&mut WalkthroughMarks| marks.read == MarksRead::Reading(read);
        let Some(marks) = self.walkthrough_marks.get_mut(&key).filter(waiting) else {
            tracing::info!(output = ?key, read, "Dropped the review marks that nothing waits for");
            return;
        };
        match result {
            Ok(stored) => {
                marks.read = MarksRead::Done;
                marks.state = stored;
            }
            Err(_) => {
                marks.read = MarksRead::Failed;
                marks.state = None;
                marks.persist_failed = true;
            }
        }
        self.reconcile_walkthrough_marks(key);
    }

    /// Compares the marks of a walkthrough with its content, once the app has both.
    pub(super) fn reconcile_walkthrough_marks(&mut self, key: OutputKey) {
        let pending = |marks: &&mut WalkthroughMarks| marks.ready() && !marks.reconciled;
        let pages = self.active_task.iter().chain(self.recent.tasks());
        if let Some(marks) = self.walkthrough_marks.get_mut(&key).filter(pending)
            && let Some(payload) = payload_of(pages, &key)
            && let Some(changed) = marks.reconcile(payload)
        {
            self.save_walkthrough_marks(key, changed);
        }
    }

    /// Changes the marks of a walkthrough that is on screen, and saves them.
    pub(crate) fn change_walkthrough_marks(
        &mut self,
        key: OutputKey,
        change: impl FnOnce(&WalkthroughPayload, &WalkthroughReviewState) -> WalkthroughReviewState,
    ) {
        let marks = self.walkthrough_marks.get(&key);
        let Some(marks) = marks.filter(|marks| marks.ready()) else {
            return;
        };
        let Some(payload) = payload_of(self.active_task.iter(), &key) else {
            return;
        };
        let empty = || empty_review_state(payload);
        let current = marks.state.clone().unwrap_or_else(empty);
        let next = change(payload, &current);
        self.save_walkthrough_marks(key, next);
    }

    fn save_walkthrough_marks(&mut self, key: OutputKey, state: WalkthroughReviewState) {
        let Some(marks) = self.walkthrough_marks.get_mut(&key) else {
            return;
        };
        marks.read = MarksRead::Done;
        marks.state = Some(state.clone());
        marks.last_save += 1;
        marks.saving = true;
        let seq = marks.last_save;
        let (run_id, name) = key;
        self.send(AppCommand::SaveWalkthroughReview {
            run_id,
            name,
            seq,
            state,
        });
    }

    pub(super) fn on_walkthrough_review_saved(
        &mut self,
        run_id: String,
        name: String,
        seq: u64,
        error: Option<String>,
    ) {
        let key = (run_id, name);
        let latest = |marks: &&mut WalkthroughMarks| seq >= marks.last_save;
        let Some(marks) = self.walkthrough_marks.get_mut(&key).filter(latest) else {
            return;
        };
        marks.saving = false;
        marks.persist_failed = error.is_some();
        let unread = marks.read == MarksRead::Unread;
        self.trim_walkthrough_marks();
        if unread && self.walkthrough_marks.contains_key(&key) {
            tracing::info!(output = ?key, "Reading the review marks that a reset left unread");
            self.read_walkthrough_marks(key);
        }
    }

    /// Forgets the marks for a new read. Marks on their way to the server stay on screen, locked,
    /// and are read once their save has ended, because a read could overtake it.
    pub(super) fn reset_walkthrough_marks(&mut self) {
        self.walkthrough_marks.retain(|_, marks| marks.saving);
        for marks in self.walkthrough_marks.values_mut() {
            marks.read = MarksRead::Unread;
            marks.reconciled = false;
        }
    }

    /// Forgets the marks of the walkthroughs that no page has. Marks on their way to the server
    /// stay, because a read could overtake them.
    pub(super) fn trim_walkthrough_marks(&mut self) {
        let pages = self.active_task.iter().chain(self.recent.tasks());
        let shown: HashSet<_> = pages.flat_map(|page| page.outputs_cache.keys()).collect();
        self.walkthrough_marks
            .retain(|key, marks| marks.saving || shown.contains(key));
    }
}
