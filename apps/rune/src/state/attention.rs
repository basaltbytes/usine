use chrono::{DateTime, Utc};
use usine_rune_core::api::types::{
    FactoryOverview, InterventionTarget, NeedView, RunSummaryView, StallReasonView,
};
use usine_rune_core::commands::{AppCommand, AttentionTarget, InterveneKind, RunActionKind};

use super::{AppState, OperationCall};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NeedAction {
    Cancel(String),
    /// Returns the answer of the session `target`, which waits for background work.
    ReturnAnswer {
        run_id: String,
        attempt_id: String,
        target: InterventionTarget,
    },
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
            Self::Cancel(run) | Self::ReturnAnswer { run_id: run, .. } => Some(run),
            Self::Dismiss { run_id, .. } | Self::Undo { run_id, .. } => run_id.as_deref(),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Cancel(_) => "Cancelling…",
            Self::ReturnAnswer { .. } => "Returning…",
            Self::Dismiss { .. } => "Dismissing…",
            Self::Undo { .. } => "Undoing…",
        }
    }

    fn matches(&self, need: &NeedView) -> bool {
        match self {
            Self::Cancel(run) => need.tag() == "ApprovalNeed" && need.run_id() == Some(run),
            Self::ReturnAnswer {
                run_id,
                attempt_id,
                target,
            } => {
                need.background_wait_target()
                    == Some((run_id.as_str(), attempt_id.as_str(), target.clone()))
            }
            Self::Dismiss { id, revision, .. } | Self::Undo { id, revision, .. } => {
                need.attention_id() == *id && need.attention_revision() == *revision
            }
        }
    }

    fn command(&self) -> AppCommand {
        match self.clone() {
            Self::Cancel(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Cancel,
            },
            Self::ReturnAnswer {
                run_id,
                attempt_id,
                target,
            } => AppCommand::Intervene {
                run_id,
                attempt_id,
                target: Some(target),
                action: InterveneKind::ReturnAnswer,
            },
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
        self.close_details_of_removed_entry();
    }

    /// Closes **Details** when the lists no longer have its entry.
    fn close_details_of_removed_entry(&mut self) {
        let Some(id) = &self.need_details_id else {
            return;
        };
        if !self.needs().any(|need| need.attention_id() == *id) {
            self.need_details_id = None;
        }
    }

    /// The active entries, then the dismissed ones.
    pub(super) fn needs(&self) -> impl Iterator<Item = &NeedView> {
        let overview = self.overview.iter();
        overview.flat_map(|o| o.needs_you().iter().chain(o.dismissed_needs()))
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
        } else if need.run_id().is_some_and(|run| self.run_busy(run))
            || self.need_operation_pending(need)
        {
            NeedStatus::Locked
        } else {
            NeedStatus::Idle
        }
    }

    /// Whether an entry that `call` belongs to waits for the result of a [`NeedAction`].
    pub(super) fn need_action_pending(&self, call: &OperationCall) -> bool {
        let mut pending = self.pending_needs.iter();
        pending.any(|action| {
            self.needs()
                .any(|need| action.matches(need) && call.belongs_to(need))
        })
    }

    pub fn start_need_action(&mut self, action: NeedAction) {
        if self.pending_needs.contains(&action)
            || action.run_id().is_some_and(|run| self.run_busy(run))
            || self
                .needs()
                .any(|need| action.matches(need) && self.need_operation_pending(need))
        {
            return;
        }
        if self.send_attention_action(action.command(), action.label()) {
            self.pending_needs.push(action);
        }
    }

    /// Sends `action` on the run `run_id` and returns whether it was sent. It isn't while another
    /// action on the run waits for its result.
    pub fn start_run_action(
        &mut self,
        run_id: &str,
        action: RunActionKind,
        label: &'static str,
    ) -> bool {
        if self.run_busy(run_id) {
            return false;
        }
        let run_id = run_id.to_owned();
        self.send_attention_action(AppCommand::RunAction { run_id, action }, label)
    }

    /// Sends `command` and returns whether it was sent. One that acts on a run shows `label` and
    /// keeps the run busy until its result.
    pub(super) fn send_attention_action(&mut self, command: AppCommand, label: &str) -> bool {
        let run_id = match &command {
            AppCommand::RunAction { run_id, .. } | AppCommand::RunAgainUnchanged { run_id, .. } => {
                Some(run_id.clone())
            }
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
                (NeedAction::Cancel(run), AttentionTarget::Run(id)) => run == id,
                (NeedAction::ReturnAnswer { run_id, .. }, AttentionTarget::Answer(id)) => {
                    run_id == id
                }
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
        if let Some((active, dismissed)) = self.overview.as_mut().map(attention_lists) {
            let entries = if matches!(action, NeedAction::Undo { .. }) {
                dismissed
            } else {
                active
            };
            entries.retain(|need| !action.matches(need));
        }
        self.close_details_of_removed_entry();
        if let NeedAction::Cancel(id) = action {
            self.desk.not_moving.retain(|item| match &item.reason {
                StallReasonView::AwaitingApproval { run } => run.id != id,
                _ => true,
            });
        }
    }

    /// Drops the active and dismissed entries and the stalled items on the run or cycle-budget ask
    /// of `call`, which succeeded. Until the next refresh, they would still offer it.
    pub(super) fn drop_settled(&mut self, call: &OperationCall) {
        if let Some((active, dismissed)) = self.overview.as_mut().map(attention_lists) {
            for entries in [active, dismissed] {
                entries.retain(|need| !call.acts_on(need.run_id(), need.ask_id()));
            }
        }
        self.close_details_of_removed_entry();
        self.desk.not_moving.retain(|item| {
            let ask = match &item.reason {
                StallReasonView::CycleBudgetUsedUp { ask } => Some(ask.id.as_str()),
                _ => None,
            };
            !call.acts_on(item.run_id(), ask)
        });
    }
}

/// The active and the dismissed entries of `overview`.
fn attention_lists(overview: &mut FactoryOverview) -> (&mut Vec<NeedView>, &mut Vec<NeedView>) {
    match overview {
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
    }
}
