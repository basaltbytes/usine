use chrono::{DateTime, Utc};
use tracing::{info, warn};
use usine_rune_core::api::types::{
    Action, Can, InterventionTarget, NeedView, RunSummaryView, StallReasonView,
};
use usine_rune_core::commands::{AppCommand, AttentionTarget, InterveneKind, RunActionKind};

use super::run::repeated_run;
use super::{AppState, OperationCall};
use crate::ui::overview_needs::asks_to_cancel_run_of;

pub(super) const DISCONNECTED: &str = "The desktop app is disconnected.";

/// Names an entry of **Needs attention** in the commands that act on it.
pub(crate) fn need_key(need: &NeedView) -> String {
    if need.id().is_empty() {
        need.attention_id()
    } else {
        need.id().to_owned()
    }
}

/// The number of the issue or pull request that an entry is about.
pub(crate) fn need_number(need: &NeedView) -> Option<u64> {
    let item = need.raw.get("item").and_then(|item| item.get("number"));
    item.and_then(serde_json::Value::as_u64).or_else(|| {
        let (_, number) = need.item_label()?.rsplit_once('#')?;
        number.parse().ok()
    })
}

fn last_attempt(run: &RunSummaryView) -> Option<u64> {
    run.attempts.last().map(|attempt| attempt.number)
}

/// Whether the member may do what an entry has a button of its own for. `can` is what the entry
/// allows, and its notice can refuse the same as `operation`.
fn permission(can: Option<Can>, notice: &[Action], operation: &str) -> Can {
    let mut permission = can.unwrap_or_else(Can::denied);
    for action in notice {
        if let Action::Operation {
            operation: name,
            can,
            ..
        } = action
            && name == operation
            && !can.allowed
            && (permission.allowed || permission.reason.is_none())
        {
            permission = can.clone();
        }
    }
    permission
}

/// Whether the member may approve the run that an entry waits for.
pub(crate) fn may_approve(need: &NeedView) -> bool {
    let can = need.can_entry("approve");
    need.tag() == "ApprovalNeed" && permission(can, &need.actions(), "usine.approve").allowed
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NeedAction {
    Approve(String),
    Cancel(String),
    Retry(String),
    RetryWithCurrentAgent(String),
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
    /// The action on the entry that waits for `run_id`, when `action` ends such an entry.
    fn on_run(run_id: &str, action: &RunActionKind) -> Option<Self> {
        let run = run_id.to_owned();
        match action {
            RunActionKind::Approve => Some(Self::Approve(run)),
            RunActionKind::Cancel => Some(Self::Cancel(run)),
            RunActionKind::Retry => Some(Self::Retry(run)),
            RunActionKind::RetryWithCurrentAgent => Some(Self::RetryWithCurrentAgent(run)),
            _ => None,
        }
    }

    pub(super) fn run_id(&self) -> Option<&str> {
        match self {
            Self::Approve(run)
            | Self::Cancel(run)
            | Self::Retry(run)
            | Self::RetryWithCurrentAgent(run)
            | Self::ReturnAnswer { run_id: run, .. } => Some(run),
            Self::Dismiss { run_id, .. } | Self::Undo { run_id, .. } => run_id.as_deref(),
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Approve(_) => "Approving…",
            Self::Cancel(_) => "Cancelling…",
            Self::Retry(_) | Self::RetryWithCurrentAgent(_) => "Retrying…",
            Self::ReturnAnswer { .. } => "Returning…",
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
            Self::Approve(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Approve,
            },
            Self::Cancel(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Cancel,
            },
            Self::Retry(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::Retry,
            },
            Self::RetryWithCurrentAgent(run_id) => AppCommand::RunAction {
                run_id,
                action: RunActionKind::RetryWithCurrentAgent,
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
                review_request: None,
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
        self.close_old_dialogs();
        self.drop_old_refusals();
    }

    /// Shows the entries of a read, or keeps them until the first Overview arrives.
    pub(super) fn show_attention(&mut self, active: Vec<NeedView>, dismissed: Vec<NeedView>) {
        if let Some(overview) = self.overview.as_mut() {
            overview.set_attention(active, dismissed);
            self.hide_approved_entries();
            self.process_attention_notifications();
        } else {
            info!(
                active = active.len(),
                dismissed = dismissed.len(),
                "Keeping the entries that need attention until Overview arrives"
            );
            self.early_attention = Some((active, dismissed));
        }
    }

    /// The active and the dismissed entries, also before the first Overview.
    fn attention_lists(&mut self) -> Option<(&mut Vec<NeedView>, &mut Vec<NeedView>)> {
        match (&mut self.overview, &mut self.early_attention) {
            (Some(overview), _) => Some(overview.attention_mut()),
            (None, Some((active, dismissed))) => Some((active, dismissed)),
            (None, None) => None,
        }
    }

    /// Takes the approval entries of the runs in `approved_runs` out of the lists. A run waits for
    /// approval only once, so such an entry comes from an old read.
    pub(super) fn hide_approved_entries(&mut self) {
        let approved = std::mem::take(&mut self.approved_runs);
        let waits = |need: &NeedView| {
            let hidden = need.tag() == "ApprovalNeed"
                && need.run_id().is_some_and(|run| approved.contains(run));
            if hidden {
                info!(entry = need_key(need), "Hid the entry of an approved run");
            }
            !hidden
        };
        if let Some((active, dismissed)) = self.attention_lists() {
            active.retain(waits);
            dismissed.retain(waits);
        }
        self.approved_runs = approved;
    }

    /// Closes **Details** and the confirmation of an operation once the lists no longer have the
    /// entry that opened them.
    fn close_old_dialogs(&mut self) {
        if let Some(id) = &self.need_details_id
            && !self.needs().any(|need| need.attention_id() == *id)
        {
            self.need_details_id = None;
        }
        if let Some(call) = &self.pending_operation_confirm
            && self.confirms_need
            && !self.offered_by_a_need(call)
        {
            info!(
                operation = call.operation,
                "Closed the confirmation: no entry offers the operation any more"
            );
            self.pending_operation_confirm = None;
        }
    }

    /// Whether `call` is a button of an active or a dismissed entry.
    pub(super) fn offered_by_a_need(&self, call: &OperationCall) -> bool {
        self.needs().any(|need| call.is_button_of(need))
    }

    /// Forgets why an approval was refused once its entry is gone.
    fn drop_old_refusals(&mut self) {
        let needs = self.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        self.approval_refusals
            .retain(|entry, _| needs.iter().any(|need| need_key(need) == *entry));
    }

    /// The active entry of **Needs attention** that `key` names. See [`need_key`].
    pub(crate) fn active_need(&self, key: &str) -> Option<&NeedView> {
        let needs = self.overview.as_ref()?.needs_you();
        needs.iter().find(|need| need_key(need) == key)
    }

    /// Why the last try to approve the run of an entry failed.
    pub(crate) fn approval_refusal(&self, entry: &str) -> Option<&str> {
        self.approval_refusals.get(entry).map(String::as_str)
    }

    /// Approves the run that `entry` waits for, and tells whether it sent the approval. It sends
    /// none for an entry that is gone or isn't an approval, when the member may not approve, while
    /// the run is busy, and while the window asks whether to cancel it.
    pub fn approve_need(&mut self, entry: &str) -> bool {
        let ready = |need: &&NeedView| {
            may_approve(need)
                && !self.need_status(need).busy()
                && !asks_to_cancel_run_of(self, need)
        };
        let need = self.active_need(entry).filter(ready);
        let Some(run) = need.and_then(NeedView::run_id).map(str::to_owned) else {
            info!(
                entry,
                "Sent no approval: the entry is gone, busy, not allowed, or asks whether to cancel"
            );
            return false;
        };
        let sent = self.start_need_action(NeedAction::Approve(run));
        if sent {
            info!(entry, "Sent an approval");
        } else {
            self.refuse_approval(entry.to_owned(), DISCONNECTED.to_owned());
            self.sync_presence();
        }
        sent
    }

    /// Keeps why an approval failed for the menu of the icon, and tells an operator who is in
    /// another app.
    fn refuse_approval(&mut self, entry: String, reason: String) {
        warn!(%entry, %reason, "An approval failed");
        if let Some(need) = self.active_need(&entry) {
            self.post_notifications(&[self.refusal_notification(need, &reason)]);
        }
        self.approval_refusals.insert(entry, reason);
    }

    /// The active entries, then the dismissed ones.
    pub(crate) fn needs(&self) -> impl Iterator<Item = &NeedView> {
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

    /// The project of a loop. Its name starts with the project, and the repository decides only when
    /// that project is gone.
    pub(crate) fn project_of(
        &self,
        loop_name: Option<&str>,
        repository: Option<&str>,
    ) -> Option<String> {
        loop_name
            .and_then(|name| name.split_once('/'))
            .map(|(project, _)| project)
            .filter(|project| self.lists_project(project))
            .map(ToOwned::to_owned)
            .or_else(|| self.project_for_repository(repository?))
    }

    pub(crate) fn project_of_run(&self, run: &RunSummaryView) -> Option<String> {
        self.project_of(Some(&run.loop_name), Some(&run.repository))
    }

    /// Finds a run as [`Self::run_summary`] does, but in the desk first, which other reads can be
    /// behind.
    pub(crate) fn current_run(&self, id: &str) -> Option<&RunSummaryView> {
        let mut running = self.desk.running.iter().map(|entry| &entry.run);
        running.find(|run| run.id == id).or_else(|| {
            let run = self.run_summary(id)?;
            Some(self.ended_on_desk(run).unwrap_or(run))
        })
    }

    /// The run after its end, if the desk has it. `run` can be from an older read, which shows it
    /// in progress. A read with a later attempt is newer than the desk.
    fn ended_on_desk(&self, run: &RunSummaryView) -> Option<&RunSummaryView> {
        let mut ended = self.desk.last_outcomes.iter().map(|entry| &entry.run);
        ended.find(|ended| ended.id == run.id && last_attempt(ended) >= last_attempt(run))
    }

    /// Whether the member can still cancel `run`, which can be from an older read than the desk.
    pub(crate) fn can_cancel(&self, run: &RunSummaryView) -> bool {
        let mut running = self.desk.running.iter().map(|entry| &entry.run);
        let refused = running.any(|running| {
            running.id == run.id
                && last_attempt(running) >= last_attempt(run)
                && !running.can.cancel.allowed
        });
        run.can.cancel.allowed && !refused && self.ended_on_desk(run).is_none()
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

    /// Sends an action on an entry, and tells whether it did. It sends none while the run is busy.
    pub fn start_need_action(&mut self, action: NeedAction) -> bool {
        let label = action.label();
        self.start_labeled(action, label)
    }

    /// Sends an action on a run, and tells whether it did. It sends none while the run is busy.
    /// `label` shows until the action ends.
    pub fn start_run_action(
        &mut self,
        run_id: &str,
        action: RunActionKind,
        label: &'static str,
    ) -> bool {
        if let Some(action) = NeedAction::on_run(run_id, &action) {
            return self.start_labeled(action, label);
        }
        if self.run_busy(run_id) {
            info!(run_id, "Sent no action: the run is busy");
            return false;
        }
        let run_id = run_id.to_owned();
        let sent = self.send_attention_action(AppCommand::RunAction { run_id, action }, label);
        self.sync_presence();
        sent
    }

    fn start_labeled(&mut self, action: NeedAction, label: &'static str) -> bool {
        if self.pending_needs.contains(&action)
            || action.run_id().is_some_and(|run| self.run_busy(run))
            || self
                .needs()
                .any(|need| action.matches(need) && self.need_operation_pending(need))
        {
            info!(?action, "Sent no action: the entry or its run is busy");
            return false;
        }
        if !self.send_attention_action(action.command(), label) {
            return false;
        }
        if let NeedAction::Approve(run) = &action {
            self.forget_refusal(run);
        }
        self.pending_needs.push(action);
        self.sync_presence();
        true
    }

    /// Names the active entry that waits for the approval of `run`. See [`need_key`].
    fn approval_entry(&self, run: &str) -> Option<String> {
        let mut needs = self.overview.as_ref()?.needs_you().iter();
        let waits = |need: &&NeedView| need.tag() == "ApprovalNeed" && need.run_id() == Some(run);
        needs.find(waits).map(need_key)
    }

    /// Forgets why the last approval of `run` failed, once another one is on its way.
    pub(super) fn forget_refusal(&mut self, run: &str) {
        if let Some(entry) = self.approval_entry(run) {
            self.approval_refusals.remove(&entry);
        }
    }

    /// Whether an approval of `run` waits for its result.
    pub(crate) fn approving(&self, run: &str) -> bool {
        let mut pending = self.pending_needs.iter();
        pending.any(|action| matches!(action, NeedAction::Approve(id) if id == run))
            || self.approval_operation_pending(run)
    }

    /// Ends an approval of `run` that failed for `reason`.
    pub(super) fn approval_failed(&mut self, run: &str, reason: String) {
        if let Some(entry) = self.approval_entry(run) {
            self.refuse_approval(entry, reason);
        }
    }

    /// Sends `command`, and tells whether it did. `label` shows on its run, and on the item that
    /// it names, until the action ends.
    pub(super) fn send_attention_action(&mut self, command: AppCommand, label: &str) -> bool {
        let (run_id, item_key) = match &command {
            AppCommand::RunAction { run_id, .. } => (Some(run_id.clone()), None),
            AppCommand::RunAgainUnchanged {
                run_id, item_key, ..
            } => (Some(run_id.clone()), item_key.clone()),
            _ => (None, None),
        };
        let repeated = repeated_run(&command).map(str::to_owned);
        if !self
            .cmd_tx
            .as_ref()
            .is_some_and(|tx| tx.send(command).is_ok())
        {
            self.push_toast(DISCONNECTED, true);
            return false;
        }
        if let Some(run) = repeated {
            let asked = self.asked_from();
            self.board_ui.run_again_from.insert(run, asked);
        }
        for key in run_id.into_iter().chain(item_key) {
            self.board_ui.pending_run_actions.insert(key, label.into());
        }
        true
    }

    /// Ends an action on an entry. `error` tells why it failed.
    pub(super) fn finish_need_action(&mut self, target: AttentionTarget, error: Option<String>) {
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
        if let Some(reason) = error {
            if let NeedAction::Approve(run) = &action {
                self.approval_failed(run, reason);
            }
            return;
        }
        if let NeedAction::Approve(run) = &action {
            self.approved_runs.insert(run.clone());
        }
        if let Some((active, dismissed)) = self.attention_lists() {
            // A read can show the entry on its new side before **Dismiss** or **Undo** ends.
            if !matches!(action, NeedAction::Undo { .. }) {
                active.retain(|need| !action.matches(need));
            }
            if !matches!(action, NeedAction::Dismiss { .. }) {
                dismissed.retain(|need| !action.matches(need));
            }
        }
        self.close_old_dialogs();
        self.desk
            .not_moving
            .retain(|item| match (&action, &item.reason) {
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
        self.drop_old_refusals();
    }

    /// Drops the active and dismissed entries and the stalled items on the run or cycle-budget ask
    /// of `call`, which succeeded. Until the next refresh, they would still offer it.
    pub(super) fn drop_settled(&mut self, call: &OperationCall) {
        if let Some(run) = call.approved_run() {
            self.approved_runs.insert(run.to_owned());
        }
        if let Some((active, dismissed)) = self.attention_lists() {
            for entries in [active, dismissed] {
                entries.retain(|need| !call.acts_on(need.run_id(), need.ask_id()));
            }
        }
        self.close_old_dialogs();
        self.desk.not_moving.retain(|item| {
            let ask = match &item.reason {
                StallReasonView::CycleBudgetUsedUp { ask } => Some(ask.id.as_str()),
                _ => None,
            };
            !call.acts_on(item.run_id(), ask)
        });
        self.drop_old_refusals();
    }
}
