//! The merge check of each pull request on a Task page, and the confirmation that depends on it.

use usine_rune_core::api::types::PullRequestMergeCheckView;

use super::TaskState;

pub const NO_HEAD: &str = "Head not recorded yet";
pub const NO_METHOD: &str = "No merge method allowed";
const CANNOT_MERGE: &str = "Pull request cannot be merged right now.";

/// The outcome of the latest merge check of a pull request.
#[derive(Clone, Debug)]
pub enum MergeCheck {
    Checked(PullRequestMergeCheckView),
    /// The check failed with this error, so nobody knows whether the pull request can merge.
    Failed(String),
}

/// The merge that the open dialog asks the operator to confirm.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeConfirmation {
    pub pull_number: u64,
    pub title: String,
    pub head: String,
    pub method: String,
}

impl MergeConfirmation {
    /// Returns why `check` no longer allows the merge that the dialog describes.
    fn invalidated_by(&self, check: &PullRequestMergeCheckView) -> Option<String> {
        if !check.can.merge.allowed {
            return Some(merge_refusal(check));
        }
        match (check.head.as_deref(), check.method.as_deref()) {
            (None, _) => Some(NO_HEAD.to_owned()),
            (Some(head), _) if head != self.head => Some(merge_head_moved(head)),
            (_, None) => Some(NO_METHOD.to_owned()),
            (_, Some(method)) if method != self.method => Some(format!(
                "Merge method changed to {method} while you confirmed"
            )),
            _ => None,
        }
    }
}

/// The server's reason for a refused merge.
pub fn merge_refusal(check: &PullRequestMergeCheckView) -> String {
    check
        .refusal_message()
        .unwrap_or_else(|| CANNOT_MERGE.to_owned())
}

pub(super) fn merge_head_moved(head: &str) -> String {
    format!("Head moved to {head:.7} while you confirmed")
}

impl TaskState {
    /// Replaces the merge check of a pull request, and closes its confirmation when the new
    /// outcome no longer supports it.
    pub(super) fn record_merge_check(&mut self, pull_number: u64, check: MergeCheck) {
        if let Some(confirmation) = self
            .confirm_merge_pr
            .as_ref()
            .filter(|confirmation| confirmation.pull_number == pull_number)
        {
            match &check {
                MergeCheck::Failed(_) => self.confirm_merge_pr = None,
                MergeCheck::Checked(view) => {
                    if let Some(reason) = confirmation.invalidated_by(view) {
                        self.confirm_merge_pr = None;
                        self.merge_error = Some(reason);
                    }
                }
            }
        }
        self.merge_checks.insert(pull_number, check);
    }
}
