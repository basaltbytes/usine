//! What the operator can do with a run (`ActionPlan`, `PlannedAction`): the buttons of its header,
//! and the entries of its menu.

use rune::{Chord, El, Tx, icon, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{
    AttemptOutcomeView, FailureView, RunCan, RunDetailView, RunView,
};
use usine_rune_core::commands::RunActionKind;

use crate::commands::page::{self, PageButton, Takes};
use crate::commands::{CommandCall, CommandId, ids};
use crate::state::{AppState, RunEditFormState, RunEditIntent};
use crate::ui::components::{item_state_icon, open_external_url, with_shortcut_help};

use super::header::RunHeader;
use super::{RUN_AGAIN_BLOCKED_NOTE, RunTarget, harness_label_for, inline_error_el};

// ---------------------------------------------------------------------------
// ContextualActions (exact parity with apps/web/src/lib/runs/intervention/action-plan.ts)
// ---------------------------------------------------------------------------

/// An operator action placed into primary, secondary, or overflow prominence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PlannedAction {
    Approve,
    Retry,
    RetryCurrentAgent,
    EditRetry,
    RunAgain,
    EditRunAgain,
    Resolve { attempt_id: String, question: bool },
    Cancel,
}

impl PlannedAction {
    fn tag(&self) -> &'static str {
        match self {
            Self::Approve => "Approve",
            Self::Retry => "Retry",
            Self::RetryCurrentAgent => "RetryCurrentAgent",
            Self::EditRetry => "EditRetry",
            Self::RunAgain => "RunAgain",
            Self::EditRunAgain => "EditRunAgain",
            Self::Resolve { .. } => "Resolve",
            Self::Cancel => "Cancel",
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Approve => "Approve",
            Self::Retry => "Retry",
            Self::RetryCurrentAgent => "Retry with current agent",
            Self::EditRetry => "Edit and retry",
            Self::RunAgain => "Run again",
            Self::EditRunAgain => "Edit and run again",
            Self::Resolve { question: true, .. } => "Mark answered",
            Self::Resolve {
                question: false, ..
            } => "Mark resolved",
            Self::Cancel => "Cancel run",
        }
    }

    /// Orders the entries of the menu. **Cancel run** is always the last.
    fn place_in_menu(&self) -> u8 {
        match self {
            Self::Approve => 0,
            Self::RetryCurrentAgent => 1,
            Self::Retry => 2,
            Self::EditRetry => 3,
            Self::Resolve { .. } => 4,
            Self::RunAgain => 5,
            Self::EditRunAgain => 6,
            Self::Cancel => 7,
        }
    }

    pub(super) fn command(&self) -> CommandId {
        match self {
            Self::Approve => ids::RUN_APPROVE,
            Self::Retry => ids::RUN_RETRY,
            Self::RetryCurrentAgent => ids::RUN_RETRY_WITH_CURRENT_AGENT,
            Self::EditRetry => ids::RUN_EDIT_AND_RETRY,
            Self::RunAgain => ids::RUN_AGAIN,
            Self::EditRunAgain => ids::RUN_EDIT_AND_RUN_AGAIN,
            Self::Resolve { .. } => ids::RUN_RESOLVE,
            Self::Cancel => ids::RUN_CANCEL,
        }
    }

    pub(super) fn key_slug(&self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Retry => "retry",
            Self::RetryCurrentAgent => "retry-current",
            Self::EditRetry => "edit-retry",
            Self::RunAgain => "run-again",
            Self::EditRunAgain => "edit-run-again",
            Self::Resolve { .. } => "resolve",
            Self::Cancel => "cancel",
        }
    }
}

/// The run's actions by prominence. The header can still put one of the first two in its menu.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionPlan {
    pub primary: Option<PlannedAction>,
    pub secondary: Option<PlannedAction>,
    pub more: Vec<PlannedAction>,
}

/// Computes the exact action plan from `apps/web/src/lib/runs/intervention/action-plan.ts`.
pub fn action_plan(detail: &RunDetailView) -> ActionPlan {
    let run = &detail.run;
    let latest = run.attempts.last();
    let failure = latest
        .and_then(|att| att.outcome.as_ref())
        .and_then(AttemptOutcomeView::failure);

    let mut allowed: Vec<PlannedAction> = Vec::new();
    if run.can.approve.allowed {
        allowed.push(PlannedAction::Approve);
    }
    if run.can.retry_with_current_agent.allowed && detail.agent_definition_changed {
        allowed.push(PlannedAction::RetryCurrentAgent);
    }
    if run.can.retry.allowed {
        allowed.push(PlannedAction::Retry);
    }
    if run.can.edit_and_retry.allowed {
        allowed.push(PlannedAction::EditRetry);
    }
    if run.can.run_again.allowed {
        allowed.push(PlannedAction::RunAgain);
        allowed.push(PlannedAction::EditRunAgain);
    }
    if run.can.resolve_failure.allowed
        && let Some(att) = latest
    {
        allowed.push(PlannedAction::Resolve {
            attempt_id: att.id.clone(),
            question: failure.is_some_and(FailureView::is_question),
        });
    }
    if run.can.cancel.allowed {
        allowed.push(PlannedAction::Cancel);
    }

    let pick = |tags: &[&str]| -> Vec<PlannedAction> {
        let mut picked = Vec::new();
        for tag in tags {
            for action in &allowed {
                if action.tag() == *tag {
                    picked.push(action.clone());
                }
            }
        }
        picked
    };

    let (primary, secondary, mut more) = if run.can.approve.allowed {
        let primary = pick(&["Approve"]).into_iter().next();
        let more = pick(&["Cancel"]);
        (primary, None, more)
    } else if run.state == "Failed" {
        let resolving = run.can.resolve_failure.allowed
            && failure.is_some_and(FailureView::is_operator_resolvable_tag);
        let order: &[&str] = if resolving {
            &["Resolve", "EditRetry", "Retry"]
        } else if detail.agent_definition_changed {
            &["RetryCurrentAgent", "EditRetry", "Retry", "Resolve"]
        } else {
            &["Retry", "EditRetry", "Resolve"]
        };
        let mut picked = pick(order).into_iter();
        let primary = picked.next();
        let secondary = picked.next();
        let more: Vec<PlannedAction> = picked.collect();
        (primary, secondary, more)
    } else {
        let order: &[&str] = if run.can.run_again.allowed {
            &["RunAgain", "EditRunAgain"]
        } else {
            &[]
        };
        let mut picked = pick(order).into_iter();
        let secondary = picked.next();
        let more: Vec<PlannedAction> = picked.collect();
        (None, secondary, more)
    };

    // Append any remaining allowed actions not already placed.
    for action in allowed {
        let already = primary.as_ref().is_some_and(|p| p == &action)
            || secondary.as_ref().is_some_and(|s| s == &action)
            || more.iter().any(|m| m == &action);
        if !already {
            more.push(action);
        }
    }

    ActionPlan {
        primary,
        secondary,
        more,
    }
}

fn access_refusal(can: &RunCan) -> Option<String> {
    [
        &can.approve,
        &can.retry,
        &can.retry_with_current_agent,
        &can.edit_and_retry,
        &can.resolve_failure,
        &can.apply_ci_labels,
        &can.pick_outcome,
        &can.cancel,
        &can.run_again,
        &can.intervene,
    ]
    .into_iter()
    .filter(|entry| {
        entry
            .reason
            .as_ref()
            .is_some_and(|reason| reason.code == "access.denied")
    })
    .find_map(|entry| entry.reason_plain())
}

/// What the header of a run offers the operator.
pub(super) struct RunActions {
    /// Why the operator can't act, when they can do nothing.
    pub(super) refusal: Option<String>,
    pub(super) buttons: Vec<El>,
    pub(super) menu: El,
    /// What goes under the facts, such as an error.
    pub(super) details: Vec<El>,
}

impl RunTarget {
    pub(super) fn action_size(self) -> ControlSize {
        match self {
            Self::Page => ControlSize::Large,
            Self::Drawer => ControlSize::Regular,
        }
    }

    /// The key that runs `command` on this run. While the drawer is open, the keys mean its run.
    pub(super) fn run_chord(
        self,
        state: &AppState,
        command: impl Into<CommandCall>,
    ) -> Option<Chord> {
        let in_reach = matches!(self, Self::Drawer) || state.run_drawer.is_none();
        in_reach.then(|| state.chord(command)).flatten()
    }
}

/// Where the header puts the actions of a plan.
struct Placed {
    /// From the left. The first one of the plan is the last.
    buttons: Vec<(PlannedAction, ButtonVariant)>,
    menu: Vec<PlannedAction>,
}

impl RunHeader<'_> {
    fn place(&self, plan: ActionPlan) -> Placed {
        let mut buttons = Vec::new();
        let mut menu = plan.more;
        let room = match self.target {
            RunTarget::Page => 2,
            RunTarget::Drawer => 1,
        };
        let planned = [
            (plan.primary, ButtonVariant::Contrast),
            (plan.secondary, ButtonVariant::Neutral),
        ];
        for (action, variant) in planned {
            let Some(action) = action else { continue };
            let replaced = action == PlannedAction::RunAgain && self.has_pull_request_button();
            if replaced || buttons.len() == room {
                menu.push(action);
            } else {
                buttons.push((action, variant));
            }
        }
        buttons.reverse();
        menu.sort_by_key(PlannedAction::place_in_menu);
        Placed { buttons, menu }
    }

    /// Builds the buttons and the menu of the header, and supplies the commands of both.
    pub(super) fn actions(&self, overlays: &mut Vec<El>) -> RunActions {
        let Self {
            detail,
            target,
            state,
            ..
        } = *self;
        let theme = &state.theme;
        let run = &detail.run;
        let latest_attempt_id = run.attempts.last().map(|a| a.id.clone());
        let ci_labels = latest_attempt_id
            .clone()
            .filter(|_| run.can.apply_ci_labels.allowed);
        let pickable = run
            .can
            .pick_outcome
            .allowed
            .then_some(run.pickable_outcomes.as_deref())
            .flatten()
            .filter(|list| !list.is_empty() && latest_attempt_id.is_some());
        let Placed { buttons, menu } = self.place(action_plan(detail));

        let offers_something =
            !buttons.is_empty() || !menu.is_empty() || ci_labels.is_some() || pickable.is_some();
        let refusal = (!offers_something)
            .then(|| access_refusal(&run.can))
            .flatten();

        let prefix = target.key_prefix();
        let busy = state.run_busy(&run.id);
        let asks = target.cancel_question(state).is_some() && menu.contains(&PlannedAction::Cancel);
        if !busy && !asks && page::collecting() {
            if let Some(reason) = &refusal {
                page::refusal("Run actions", reason.clone());
            }
            let from_the_first = buttons.iter().rev().map(|(action, _)| action);
            for action in from_the_first.chain(&menu) {
                page::command(
                    action.command(),
                    action.label(),
                    planned_handler(action, run, target),
                );
            }
        }

        let mut shown: Vec<El> = buttons
            .iter()
            .map(|(action, variant)| self.planned_button(action, *variant, busy))
            .collect();
        if let Some(attempt_id) = ci_labels {
            shown.insert(0, self.ci_labels_button(attempt_id, busy));
        }
        shown.extend(self.pull_request_button(busy));

        let mut details = Vec::new();
        if let Some(outcomes) = pickable
            && let Some(attempt_id) = latest_attempt_id
        {
            details.push(self.outcome_row(outcomes, &attempt_id, busy));
        }
        if target.cycle_blocked(state) {
            details.push(
                text(RUN_AGAIN_BLOCKED_NOTE)
                    .key(format!("{prefix}-cycle-blocked"))
                    .font(theme.kit.ty.small)
                    .color(theme.ink(theme.colors.needs_you))
                    .wrap()
                    .w_full(),
            );
        }
        if let Some(err) = target.action_error(state) {
            details.push(inline_error_el(err, theme));
        }
        RunActions {
            refusal,
            buttons: shown,
            menu: self.menu(&menu, busy, overlays),
            details,
        }
    }

    fn planned_button(&self, action: &PlannedAction, variant: ButtonVariant, busy: bool) -> El {
        let target = self.target;
        let mut button = Button::new(action.label())
            .variant(variant)
            .control_size(target.action_size())
            .disabled(busy || !page::runs(&action.command().into()))
            .on_press_tx(planned_press(action, &self.detail.run, target));
        if let Some(note) = self.note(action) {
            button = button.help(note);
        }
        button.build(&self.state.theme.kit).key(format!(
            "{}-action-{}",
            target.key_prefix(),
            action.key_slug()
        ))
    }

    /// Which definition of the agent a retry uses.
    pub(super) fn note(&self, action: &PlannedAction) -> Option<String> {
        let run = &self.detail.run;
        match action {
            PlannedAction::Retry => Some(format!(
                "Retry uses {} · {} from the saved agent definition.",
                harness_label_for(self.state, &run.agent_brain.harness),
                run.agent_brain.model
            )),
            PlannedAction::RetryCurrentAgent => Some(format!(
                "The loaded definition of {} has changed. Retry with current agent and edit and retry use the current definition.",
                run.agent
            )),
            _ => None,
        }
    }

    fn pull_request_button(&self, busy: bool) -> Option<El> {
        let theme = &self.state.theme;
        let pull = self.pull_request.as_ref()?;
        if !self.has_pull_request_button() {
            return None;
        }
        let url = pull.url.clone();
        let label = format!("Open pull request #{}", pull.number);
        let mark = icon(item_state_icon("pr", &pull.state), 14.0)
            .color(theme.colors.item_state_tone(&pull.state));
        Some(
            Button::new(format!("PR #{}", pull.number))
                .leading(mark.a11y_hidden())
                .variant(ButtonVariant::Neutral)
                .control_size(self.target.action_size())
                .disabled(busy)
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| open_external_url(s, &url, tx))
                .build(&theme.kit)
                .label(label)
                .key(format!("{}-action-pull-request", self.target.key_prefix())),
        )
    }

    fn ci_labels_button(&self, attempt_id: String, busy: bool) -> El {
        let target = self.target;
        let run_id = self.detail.run.id.clone();
        let button = Button::new("Apply CI labels")
            .variant(ButtonVariant::Neutral)
            .control_size(target.action_size())
            .help("After CI on the same head passes, apply the labels that the CI wait records and mark the failure resolved")
            .page_action(ids::RUN_APPLY_CI_LABELS, "Apply CI labels", Takes::unless(busy, true), move |s: &mut AppState| {
                let action = RunActionKind::ApplyCiLabels {
                    attempt_id: attempt_id.clone(),
                };
                target.start_action(s, &run_id, action, "Applying CI labels…");
            })
            .build(&self.state.theme.kit)
            .key(format!("{}-action-ci-labels", target.key_prefix()));
        with_shortcut_help(
            button,
            target.run_chord(self.state, ids::RUN_APPLY_CI_LABELS),
        )
    }

    /// The outcomes to pick from when the report of a run didn't name a declared one.
    fn outcome_row(&self, outcomes: &[String], attempt_id: &str, busy: bool) -> El {
        let theme = &self.state.theme;
        let target = self.target;
        let mut pick_row = row().w_full().gap(6.0).center_y().flex_wrap().child(
            text("Pick the outcome:")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
        for (idx, outcome) in outcomes.iter().enumerate() {
            let run_id = self.detail.run.id.clone();
            let picked = RunActionKind::PickOutcome {
                attempt_id: attempt_id.to_owned(),
                outcome: outcome.clone(),
            };
            let pick = ids::RUN_PICK_OUTCOME.on(outcome);
            let chord = target.run_chord(self.state, pick.clone());
            pick_row = pick_row.child(with_shortcut_help(
                Button::new(outcome.clone())
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Regular)
                    .help(format!(
                        "Apply the label changes of outcome {outcome}, record it, and close the run as succeeded"
                    ))
                    .page_action(pick, format!("Pick {outcome}"), Takes::unless(busy, true), move |s: &mut AppState| {
                        target.start_action(s, &run_id, picked.clone(), "Applying the outcome…");
                    })
                    .build(&theme.kit)
                    .key(format!("{}-action-pick-{idx}", target.key_prefix())),
                chord,
            ));
        }
        pick_row
    }
}

pub(super) fn planned_press(
    action: &PlannedAction,
    run: &RunView,
    target: RunTarget,
) -> impl Fn(&mut AppState, &mut Tx) + Clone + use<> {
    page::press(action.command(), planned_handler(action, run, target))
}

fn planned_handler(
    action: &PlannedAction,
    run: &RunView,
    target: RunTarget,
) -> impl Fn(&mut AppState, &mut Tx) + Clone + use<> {
    let action = action.clone();
    let id = run.id.clone();
    let task = run.task.clone();
    let agent = run.agent.clone();
    move |state, tx| {
        if action == PlannedAction::Cancel {
            target.ask_to_cancel(state, tx);
            return;
        }
        target.set_actions_more_open(state, false);
        dispatch_planned_action(state, &action, &id, &task, &agent, target);
    }
}

fn dispatch_planned_action(
    state: &mut AppState,
    action: &PlannedAction,
    run_id: &str,
    task: &str,
    agent: &str,
    target: RunTarget,
) {
    match action {
        PlannedAction::Approve => {
            target.start_action(state, run_id, RunActionKind::Approve, "Approving…");
        }
        PlannedAction::Retry => {
            target.start_action(state, run_id, RunActionKind::Retry, "Retrying…");
        }
        PlannedAction::RetryCurrentAgent => {
            target.start_action(
                state,
                run_id,
                RunActionKind::RetryWithCurrentAgent,
                "Retrying…",
            );
        }
        PlannedAction::EditRetry => {
            target.clear_cycle_blocked(state);
            target.set_editing(
                state,
                Some(RunEditFormState::new(RunEditIntent::Retry, task, agent)),
            );
        }
        PlannedAction::RunAgain => {
            let action = RunActionKind::RunAgain {
                task: task.to_owned(),
                agent: agent.to_owned(),
                project: target.project(state),
            };
            target.start_action(state, run_id, action, "Opening a run…");
        }
        PlannedAction::EditRunAgain => {
            target.clear_cycle_blocked(state);
            target.set_editing(
                state,
                Some(RunEditFormState::new(RunEditIntent::RunAgain, task, agent)),
            );
        }
        PlannedAction::Resolve { attempt_id, .. } => {
            let action = RunActionKind::ResolveFailure {
                attempt_id: attempt_id.clone(),
            };
            target.start_action(state, run_id, action, "Marking resolved…");
        }
        // The menu asks first.
        PlannedAction::Cancel => {}
    }
}
