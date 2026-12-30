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
    /// The operator's check of whether the pull request can merge, by the number of the request.
    MergeCheck {
        pull: u64,
        request: u64,
    },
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

    /// Ends the operator's merge checks, for `reason`. A later answer to one of them doesn't end the
    /// progress of a new one.
    pub(in crate::state) fn forget_merge_checks(&mut self, reason: &str) {
        let task = &self.key;
        self.pending.retain(|asked| {
            let Pending::MergeCheck { pull, request } = asked else {
                return true;
            };
            tracing::info!(
                ?task,
                pull_request = pull,
                request,
                reason,
                "Stopped waiting for the operator's merge check"
            );
            false
        });
    }

    /// Whether the page waits for the operator's check of `pull`.
    pub fn checks_merge_of(&self, pull: u64) -> bool {
        let mut pending = self.pending.iter();
        pending
            .any(|asked| matches!(asked, Pending::MergeCheck { pull: asked, .. } if *asked == pull))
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
