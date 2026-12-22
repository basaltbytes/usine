use chrono::{DateTime, Utc};
use usine_rune_core::api::types::{FactoryOverview, NeedView, RunSummaryView, StallReasonView};
use usine_rune_core::commands::{AppCommand, AttentionTarget, RunActionKind};

use super::AppState;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NeedAction {
    Approve(String),
    Cancel(String),
    Retry(String),
    RetryWithCurrentAgent(String),
    Reset(String),
    Dismiss {
        id: String,
        revision: String,
        run_id: Option<String>,
    },
    Undo {
        id: String,
        revision: String,
        run_id: Option<String>,
    },
}

#[derive(Clone, Copy)]
pub enum NeedStatus<'a> {
    Idle,
    Pending(&'a NeedAction),
    Locked,
}

impl<'a> NeedStatus<'a> {
    pub fn busy(self) -> bool {
        !matches!(self, Self::Idle)
    }

    pub fn pending(self) -> Option<&'a NeedAction> {
        match self {
            Self::Pending(action) => Some(action),
            _ => None,
        }
    }
}

impl NeedAction {
    pub(super) fn run_id(&self) -> Option<&str> {
        match self {
            Self::Approve(run)
            | Self::Cancel(run)
            | Self::Retry(run)
            | Self::RetryWithCurrentAgent(run) => Some(run),
            Self::Dismiss { run_id, .. } | Self::Undo { run_id, .. } => run_id.as_deref(),
            Self::Reset(_) => None,
        }
    }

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
            Self::Dismiss { id, revision, .. } | Self::Undo { id, revision, .. } => {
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
            Self::Dismiss { id, revision, .. } => AppCommand::DismissNeed { id, revision },
            Self::Undo { id, revision, .. } => AppCommand::UndoDismissNeed { id, revision },
        }
    }
}

impl AppState {
    /// Retains the first observation of each active or dismissed need across refreshes.
    pub(crate) fn sync_attention(&mut self) {
        let Some(overview) = &self.overview else {
            return;
        };
        let now = self
            .deterministic_now_ms
            .and_then(DateTime::from_timestamp_millis)
            .unwrap_or_else(|| DateTime::<Utc>::from(rune::time::system_now()))
            .to_rfc3339();
        self.attention_first_seen = overview
            .needs_you()
            .iter()
            .chain(overview.dismissed_needs())
            .map(|need| {
                let id = need.attention_id();
                let first = self
                    .attention_first_seen
                    .remove(&id)
                    .unwrap_or_else(|| now.clone());
                (id, first)
            })
            .collect();
        if self
            .need_details_id
            .as_ref()
            .is_some_and(|id| !self.attention_first_seen.contains_key(id))
        {
            self.need_details_id = None;
        }
    }

    /// Finds a run in the reads that every page keeps: projects, their boards, and the desk.
    pub(crate) fn run_summary(&self, id: &str) -> Option<&RunSummaryView> {
        self.overview
            .iter()
            .flat_map(|o| o.projects())
            .chain(self.projects.values())
            .flat_map(|project| {
                let cards = project.board.lanes.iter().flat_map(|lane| lane.items());
                let carded = cards.filter_map(|card| card.run.as_ref());
                project.runs.iter().flatten().chain(carded)
            })
            .chain(self.desk.running.iter().map(|entry| &entry.run))
            .chain(self.desk.last_outcomes.iter().map(|entry| &entry.run))
            .chain(
                self.desk
                    .not_moving
                    .iter()
                    .filter_map(|entry| entry.stall_run()),
            )
            .find(|run| run.id == id)
    }

    pub(crate) fn need_time<'a>(
        &'a self,
        need: &'a NeedView,
    ) -> Option<(Option<&'static str>, &'a str)> {
        if let Some(since) = need.str_field("since") {
            return Some((None, since));
        }
        if let Some(last) = need.last_answered_at() {
            return Some((Some("Last answered"), last));
        }
        if let Some(run) = need.run_id().and_then(|id| self.run_summary(id)) {
            return Some((None, run.closed_at.as_deref().unwrap_or(&run.opened_at)));
        }
        self.attention_first_seen
            .get(&need.attention_id())
            .map(|at| (Some("First seen"), at.as_str()))
    }

    pub fn need_status(&self, need: &NeedView) -> NeedStatus<'_> {
        if let Some(action) = self
            .pending_needs
            .iter()
            .find(|action| action.matches(need))
        {
            NeedStatus::Pending(action)
        } else if need.run_id().is_some_and(|run| self.run_busy(run)) {
            NeedStatus::Locked
        } else {
            NeedStatus::Idle
        }
    }

    pub fn start_need_action(&mut self, action: NeedAction) {
        if self.pending_needs.contains(&action)
            || action.run_id().is_some_and(|run| self.run_busy(run))
        {
            return;
        }
        if self.send_attention_action(action.command(), action.label()) {
            self.pending_needs.push(action);
        }
    }

    pub fn start_run_action(&mut self, run_id: &str, action: RunActionKind, label: &'static str) {
        if !self.run_busy(run_id) {
            self.send_attention_action(
                AppCommand::RunAction {
                    run_id: run_id.to_owned(),
                    action,
                },
                label,
            );
        }
    }

    fn send_attention_action(&mut self, command: AppCommand, label: &str) -> bool {
        let run_id = match &command {
            AppCommand::RunAction { run_id, .. } => Some(run_id.clone()),
            _ => None,
        };
        if !self
            .cmd_tx
            .as_ref()
            .is_some_and(|tx| tx.send(command).is_ok())
        {
            self.push_toast("The desktop app is disconnected.", true);
            return false;
        }
        if let Some(run_id) = run_id {
            self.board_ui
                .pending_run_actions
                .insert(run_id, label.into());
        }
        true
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
                    NeedAction::Dismiss { id, revision, .. }
                    | NeedAction::Undo { id, revision, .. },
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
