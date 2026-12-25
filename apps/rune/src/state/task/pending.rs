//! What a task page waits for, which answers it takes, and how it goes on for a page that closes.

use usine_rune_core::commands::TaskKey;

use super::{PrFilesKey, TaskState};

/// What a page asked for beside its task. It waits for the answer as long as it holds the entry.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Pending {
    /// More runs, from this place in the list.
    Runs(u64),
    Files(PrFilesKey),
    /// The result of a run.
    RunText(String),
    /// An output, by its run and name.
    Output(String, String),
    /// The review marks of a walkthrough, by its run and name.
    ReviewMarks(String, String),
    /// A file, by its SHA.
    Blob(String),
    /// The merge of a pull request.
    Merge(u64),
}

impl TaskState {
    /// Notes a request. Returns `false` when the page waits for the same answer already.
    pub fn ask(&mut self, asked: Pending) -> bool {
        self.pending.insert(asked)
    }

    pub fn waits_for(&self, asked: &Pending) -> bool {
        self.pending.contains(asked)
    }

    /// Ends a request. Returns `false` when the page didn't wait for its answer.
    pub fn answered(&mut self, asked: &Pending) -> bool {
        self.pending.remove(asked)
    }

    pub fn waits_for_runs(&self) -> bool {
        let mut pending = self.pending.iter();
        pending.any(|asked| matches!(asked, Pending::Runs(_)))
    }

    /// The pull request whose merge the page waits for.
    pub fn merging(&self) -> Option<u64> {
        self.pending.iter().find_map(|asked| match asked {
            Pending::Merge(pull) => Some(*pull),
            _ => None,
        })
    }

    pub(in crate::state) fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// The number of the page, and those of the pages that it goes on for.
    pub(in crate::state) fn names(&self) -> Vec<&TaskKey> {
        std::iter::once(&self.key).chain(&self.addresses).collect()
    }

    /// Whether the answer to a request of the page `key` is for this page, and how closely: by its
    /// own number (`0`), by the number of a page it goes on for (`1`), or by an item of its task
    /// (`2`).
    pub(in crate::state) fn answers_to(&self, key: &TaskKey) -> Option<u8> {
        if self.key == *key {
            Some(0)
        } else if self.addresses.contains(key) {
            Some(1)
        } else {
            let same = self.key.repository.eq_ignore_ascii_case(&key.repository);
            (same && self.goes_by(key.number)).then_some(2)
        }
    }

    /// Goes on for `closed`, another page of the same task: takes its addresses, all that it waits
    /// for, and text that the operator typed there and not here.
    pub(in crate::state) fn go_on_for(&mut self, closed: Self) {
        self.addresses.insert(closed.key);
        self.addresses.extend(closed.addresses);
        self.addresses.remove(&self.key);
        self.pending.extend(closed.pending);
        self.review.take_draft(closed.review);
        self.step_editing = self.step_editing.take().or(closed.step_editing);
    }

    /// Makes this page the one of the task `key`, which has it as an item. Its choices stay.
    pub(in crate::state) fn renamed(mut self, key: &TaskKey) -> Self {
        let old = std::mem::replace(&mut self.key, key.clone());
        self.addresses.insert(old);
        self.addresses.remove(key);
        // The validator and the conversation belong to the old number.
        self.etag = None;
        self.review.leave();
        if let Some(item) = self.item.take_if(|item| item.number != key.number) {
            self.pr_item.get_or_insert(item);
        }
        self
    }
}
