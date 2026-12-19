use usine_rune_core::api::types::{FactoryOverview, NeedView, StallReasonView};
use usine_rune_core::commands::{AppCommand, AttentionTarget, RunActionKind};

use super::AppState;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NeedAction {
    Approve(String),
    Cancel(String),
    Retry(String),
    RetryWithCurrentAgent(String),
    Reset(String),
    Dismiss { id: String, revision: String },
    Undo { id: String, revision: String },
}

impl NeedAction {
    pub fn label(&self) -> &'static str {
        match self {
            Self::Approve(_) => "Approving…",
            Self::Cancel(_) => "Cancelling…",
            Self::Retry(_) | Self::RetryWithCurrentAgent(_) => "Retrying…",
            Self::Reset(_) => "Resetting…",
            Self::Dismiss { .. } => "Dismissing…",
            Self::Undo { .. } => "Undoing…",
        }
    }

    fn matches(&self, need: &NeedView) -> bool {
        match self {
            Self::Approve(run) | Self::Cancel(run) => {
                need.tag() == "ApprovalNeed" && need.run_id() == Some(run)
            }
            Self::Retry(run) | Self::RetryWithCurrentAgent(run) => {
                need.tag() == "RunFailureNeed" && need.run_id() == Some(run)
            }
            Self::Reset(ask) => need.ask_id() == Some(ask),
            Self::Dismiss { id, revision } | Self::Undo { id, revision } => {
                need.attention_id() == *id && need.attention_revision() == *revision
            }
        }
    }

    fn command(&self) -> AppCommand {
        match self.clone() {
            Self::Approve(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Approve,
            },
            Self::Cancel(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Cancel,
            },
            Self::RetryWithCurrentAgent(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::RetryWithCurrentAgent,
            },
            Self::Retry(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Retry,
            },
            Self::Reset(ask_id) => AppCommand::ResetCycleBudget { ask_id },
            Self::Dismiss { id, revision } => AppCommand::DismissNeed { id, revision },
            Self::Undo { id, revision } => AppCommand::UndoDismissNeed { id, revision },
        }
    }
}

impl AppState {
    pub fn pending_need(&self, need: &NeedView) -> Option<&NeedAction> {
        self.pending_needs
            .iter()
            .find(|action| action.matches(need))
    }

    pub fn start_need_action(&mut self, action: NeedAction) {
        if self.pending_needs.contains(&action) {
            return;
        }
        let command = action.command();
        if let AppCommand::RunAction { run_id, .. } = &command {
            self.board_ui
                .pending_run_actions
                .insert(run_id.clone(), action.label().into());
        }
        self.pending_needs.push(action);
        self.send(command);
    }

    pub(super) fn finish_need_action(&mut self, target: AttentionTarget, success: bool) {
        let Some(index) = self
            .pending_needs
            .iter()
            .position(|action| match (action, &target) {
                (
                    NeedAction::Approve(run)
                    | NeedAction::Cancel(run)
                    | NeedAction::Retry(run)
                    | NeedAction::RetryWithCurrentAgent(run),
                    AttentionTarget::Run(id),
                ) => run == id,
                (NeedAction::Reset(ask), AttentionTarget::CycleBudget(id)) => ask == id,
                (
                    NeedAction::Dismiss { id, revision } | NeedAction::Undo { id, revision },
                    AttentionTarget::Entry(entry),
                ) => id == &entry.id && revision == &entry.revision,
                _ => false,
            })
        else {
            return;
        };
        let action = self.pending_needs.swap_remove(index);
        if !success {
            return;
        }
        if let Some(overview) = self.overview.as_mut() {
            let (active, dismissed) = match overview {
                FactoryOverview::Ready {
                    needs_you,
                    dismissed_needs,
                    ..
                }
                | FactoryOverview::NeedsSetup {
                    needs_you,
                    dismissed_needs,
                    ..
                } => (needs_you, dismissed_needs),
            };
            let entries = if matches!(action, NeedAction::Undo { .. }) {
                dismissed
            } else {
                active
            };
            entries.retain(|need| !action.matches(need));
        }
        self.desk
            .not_moving
            .retain(|item| match (&action, &item.reason) {
                (NeedAction::Reset(id), StallReasonView::CycleBudgetUsedUp { ask }) => {
                    ask.id != *id
                }
                (
                    NeedAction::Approve(id) | NeedAction::Cancel(id),
                    StallReasonView::AwaitingApproval { run },
                )
                | (
                    NeedAction::Retry(id) | NeedAction::RetryWithCurrentAgent(id),
                    StallReasonView::RunFailed { run, .. }
                    | StallReasonView::ConfigurationHeld { run },
                ) => run.id != *id,
                _ => true,
            });
    }
}
