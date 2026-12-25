//! The comments of a page whose task gets another number. They go on under that number, with the
//! page.

use usine_rune_core::commands::TaskKey;
use usine_rune_core::config::ReviewKey;

use super::DraftTarget;
use super::comments::{DiffComment, PullComments};
use crate::state::AppState;

impl AppState {
    /// The numbers in the comments that wait on this instance.
    pub(in crate::state) fn commented_tasks(&self) -> Vec<TaskKey> {
        let instance = self.server.instance();
        let reviews = self.diff_comments.reviews.keys();
        reviews
            .filter(|key| Some(&key.task.instance) == instance.as_ref())
            .map(|key| TaskKey {
                repository: key.task.repository.clone(),
                number: key.task.number,
            })
            .collect()
    }

    /// Gives `task` the comments that the operator wrote on the page `closing`, with their messages
    /// on the way and the destination last used there.
    pub(in crate::state) fn join_comments(&mut self, closing: &TaskKey, task: &TaskKey) {
        let Some(instance) = self.server.instance() else {
            return;
        };
        let renamed = |key: &ReviewKey| {
            let old = &key.task;
            let closes = old.instance == instance
                && old.repository == closing.repository
                && old.number == closing.number;
            closes.then(|| {
                let mut key = key.clone();
                key.task.repository.clone_from(&task.repository);
                key.task.number = task.number;
                key
            })
        };
        let store = &mut self.diff_comments;
        for batch in &mut store.batches {
            if let Some(key) = renamed(&batch.key) {
                batch.key = key;
            }
        }
        let moved = store.reviews.extract_if(|key, _| renamed(key).is_some());
        let moved: Vec<_> = moved.collect();
        if moved.is_empty() {
            return;
        }
        tracing::info!(
            ?closing,
            ?task,
            reviews = moved.len(),
            "Moved the comments to their task"
        );
        for (old, review) in moved {
            let Some(key) = renamed(&old) else {
                continue;
            };
            if let Some(used) = store.last_used.remove(&old.task) {
                store.last_used.entry(key.task.clone()).or_insert(used);
            }
            store.reviews.entry(key).or_default().take_over(review);
        }
        self.save_comments();
    }
}

impl PullComments {
    /// Takes the comments of the same pull request from another page. There is one box, so the text
    /// of a second one becomes a comment that waits.
    fn take_over(&mut self, closed: Self) {
        let typed = closed.unsaved_box();
        self.comments.extend(closed.comments);
        if self.draft.is_none() {
            self.draft = closed.draft;
        } else {
            self.comments.extend(typed);
        }
        if self.deleted.is_none() {
            self.deleted = closed.deleted;
        }
    }

    /// The text of the open box as a comment, unless it has none or its lines can't have one.
    fn unsaved_box(&self) -> Option<DiffComment> {
        let draft = self.draft.as_ref().filter(|_| !self.box_is_unchanged())?;
        let quote = match &draft.target {
            DraftTarget::Lines(quote) => quote.as_ref().ok()?,
            DraftTarget::Comment(id) => &self.get(*id)?.quote,
        };
        let text = draft.input.text.trim();
        Some(DiffComment::new(
            draft.destination.clone(),
            quote.clone(),
            text,
        ))
    }
}
