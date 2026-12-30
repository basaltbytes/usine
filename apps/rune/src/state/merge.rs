//! The merge check of each pull request on a Task page, and the confirmation that depends on it.

use usine_rune_core::api::types::{PullRequestMergeCheckView, TaskItemView};
use usine_rune_core::commands::AppCommand;

use super::{AppState, CardKind, Pending, TaskState};

const NO_HEAD: &str = "Head not recorded yet";
const NO_METHOD: &str = "No merge method allowed";
const CHECK_FAILED: &str = "Could not check the pull request";
const CANNOT_MERGE: &str = "Pull request cannot be merged right now.";

/// The outcome of the latest merge check of a pull request.
#[derive(Clone, Debug)]
pub enum MergeCheck {
    Checked(PullRequestMergeCheckView),
    /// The check failed with this error, so nobody knows whether the pull request can merge.
    Failed(String),
}

/// Why a pull request can't merge now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeRefusal {
    pub reason: String,
    /// The error of a check that failed.
    pub detail: Option<String>,
    /// The run that `reason` names.
    pub run: Option<String>,
}

impl MergeRefusal {
    fn new(reason: &str) -> Self {
        Self {
            reason: reason.to_owned(),
            detail: None,
            run: None,
        }
    }
}

/// What **Merge** of a pull request does now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MergeOffer {
    /// Nothing until the server has checked the head that the task names.
    Checking,
    Refused(MergeRefusal),
    Ready {
        head: String,
        method: String,
    },
}

/// The key of the **Merge** button of a pull request, which owns the card of its refusal.
pub fn merge_button_key(pull_number: u64) -> String {
    format!("task-merge-btn-{pull_number}")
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
fn merge_refusal(check: &PullRequestMergeCheckView) -> String {
    check
        .refusal_message()
        .unwrap_or_else(|| CANNOT_MERGE.to_owned())
}

pub(super) fn merge_head_moved(head: &str) -> String {
    format!("Head moved to {head:.7} while you confirmed")
}

impl TaskState {
    /// What **Merge** of `pull` does now. While the operator's check of a refused pull request runs,
    /// the refusal stays, so that its card shows the progress and then the answer.
    pub fn merge_offer(&self, pull: &TaskItemView) -> MergeOffer {
        let offer = self.checked_offer(pull);
        if matches!(offer, MergeOffer::Refused(_)) || !self.checks_merge_of(pull.number) {
            return offer;
        }
        let kept = self.rechecked_refusals.get(&pull.number);
        kept.map_or(offer, |refusal| MergeOffer::Refused(refusal.clone()))
    }

    /// What the latest check of `pull` allows.
    fn checked_offer(&self, pull: &TaskItemView) -> MergeOffer {
        let check = match self.merge_checks.get(&pull.number) {
            Some(MergeCheck::Failed(error)) => {
                return MergeOffer::Refused(MergeRefusal {
                    detail: Some(error.clone()),
                    ..MergeRefusal::new(CHECK_FAILED)
                });
            }
            Some(MergeCheck::Checked(check)) => Some(check),
            None => None,
        };
        if let Some(check) = check.filter(|check| !check.can.merge.allowed) {
            let data = check.can.merge.reason.as_deref().map(|reason| &reason.data);
            let run = data.and_then(|data| data["runId"].as_str());
            return MergeOffer::Refused(MergeRefusal {
                run: run.map(str::to_owned),
                ..MergeRefusal::new(&merge_refusal(check))
            });
        }
        let Some(recorded) = pull.pull_request.as_ref() else {
            return MergeOffer::Refused(MergeRefusal::new(NO_HEAD));
        };
        // After a push, the task names the new head before its check arrives.
        let current = check.filter(|check| {
            let head = check.head.as_ref();
            head.is_none_or(|head| *head == recorded.head)
        });
        let Some(check) = current else {
            return MergeOffer::Checking;
        };
        match (check.head.clone(), check.method.clone()) {
            (None, _) => MergeOffer::Refused(MergeRefusal::new(NO_HEAD)),
            (_, None) => MergeOffer::Refused(MergeRefusal::new(NO_METHOD)),
            (Some(head), Some(method)) => MergeOffer::Ready { head, method },
        }
    }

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
        if self.checks_merge_of(pull_number) {
            self.keep_refusal(pull_number);
        }
    }

    /// Keeps the refusal that the page shows for a pull request until the operator's check of it
    /// ends, or forgets the kept one when the page shows none.
    fn keep_refusal(&mut self, pull_number: u64) {
        let mut items = self.task.iter().flat_map(|task| &task.items);
        let pull = items.find(|item| item.is_pull_request() && item.number == pull_number);
        let Some((pull, MergeOffer::Refused(refusal))) =
            pull.map(|pull| (pull, self.merge_offer(pull)))
        else {
            self.rechecked_refusals.remove(&pull_number);
            return;
        };
        if !matches!(self.checked_offer(pull), MergeOffer::Refused(_)) {
            tracing::info!(
                task = ?self.key,
                pull_request = pull_number,
                reason = "The page waits for the operator's check",
                "Kept the refusal of a merge that another check no longer refuses"
            );
        }
        self.rechecked_refusals.insert(pull_number, refusal);
    }

    /// Whether the open pull request whose **Merge** button is `button` can't merge now.
    fn refuses_merge_of(&self, button: &str) -> bool {
        let items = self.task.iter().flat_map(|task| &task.items);
        let mut pulls = items.filter(|item| item.is_pull_request() && item.is_open());
        pulls.any(|pull| {
            merge_button_key(pull.number) == button
                && matches!(self.merge_offer(pull), MergeOffer::Refused(_))
        })
    }
}

impl AppState {
    /// Asks the server again whether the pull request `pull` of the task on screen can merge at
    /// `head`, unless the page waits for that already.
    pub fn check_merge_again(&mut self, pull: u64, head: Option<String>) {
        let Some(page) = self.active_task.as_mut() else {
            return;
        };
        let task = page.key.clone();
        if page.checks_merge_of(pull) {
            tracing::info!(
                ?task,
                pull_request = pull,
                reason = "The page waits for the operator's earlier check",
                "Skipped a merge check"
            );
            return;
        }
        let request = u64::from(self.merge_requests.next().0);
        page.keep_refusal(pull);
        page.ask(Pending::MergeCheck { pull, request });
        page.merge_error = None;
        self.send(AppCommand::CheckMerge {
            task,
            pull_number: pull,
            head,
            request,
        });
    }

    /// Closes the card of a refusal that no longer holds, so that a later one doesn't open it.
    pub(super) fn close_settled_refusal(&mut self) {
        let Some(button) = self.hover_cards.open(CardKind::MergeRefusal) else {
            return;
        };
        let page = self.active_task.as_ref();
        if !page.is_some_and(|page| page.refuses_merge_of(button)) {
            self.hover_cards.close();
        }
    }
}
