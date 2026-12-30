//! What a task page waits for.

use super::{PrFilesKey, TaskState};

/// What a page asked for beside its task. The request and its answer carry the address of the page. It waits for the answer as long as it holds the entry.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Pending {
    /// More runs, from this place in the list.
    Runs(u64),
    Files(PrFilesKey),
    /// The result of a run.
    RunText(String),
    /// An output, by its run and name.
    Output(String, String),
    /// A file, by its SHA.
    Blob(String),
    /// The merge of a pull request.
    Merge(u64),
    /// The check that the operator asked for, whether a pull request can merge.
    MergeCheck(u64),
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

    pub(in crate::state) fn forget_unread_results(&mut self) {
        self.pending
            .retain(|asked| !matches!(asked, Pending::RunText(_)));
        self.run_texts.retain(|_, result| result.text.is_some());
    }

    /// Ends the operator's merge checks. The actor drops one that is queued when its page closes, so
    /// the answer may never come.
    pub(in crate::state) fn forget_merge_checks(&mut self) {
        self.pending
            .retain(|asked| !matches!(asked, Pending::MergeCheck(_)));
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
}
