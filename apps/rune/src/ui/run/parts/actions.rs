//! Contextual Run actions (`ActionPlan`, `PlannedAction`, primary/secondary/overflow bar).

use rune::{Chord, Cursor, El, TextEdit, Tx, col, row, text};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Placement, Popover,
    SelectState,
};
use usine_rune_core::api::types::{
    AttemptOutcomeView, FailureView, RunCan, RunDetailView, RunView,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::commands::page::{self, PageButton, Takes};
use crate::commands::{CommandCall, CommandId, ids};
use crate::state::{AppState, RunEditFormState, RunEditIntent};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{MENU_MAX_WIDTH, with_menu_shortcut, with_shortcut_help};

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

    fn command(&self) -> CommandId {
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

    fn key_slug(&self) -> &'static str {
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

/// Placed run actions by prominence: at most one primary button, one secondary button, and an
/// overflow menu.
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
            &["Cancel"]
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

pub struct RunActions {
    pub bar: El,
    pub details: Vec<El>,
}

impl RunTarget {
    fn action_size(self) -> ControlSize {
        match self {
            Self::Page => ControlSize::Regular,
            Self::Drawer => ControlSize::Small,
        }
    }

    /// The key that runs `command` on this run. While the drawer is open, the keys mean its run.
    fn run_chord(self, state: &AppState, command: impl Into<CommandCall>) -> Option<Chord> {
        let in_reach = matches!(self, Self::Drawer) || state.run_drawer.is_none();
        in_reach.then(|| state.chord(command)).flatten()
    }
}

/// Renders the contextual action bar (`Approve`, `Retry`, `Retry with current agent`, `Edit and
/// retry`, `Edit and run again`, `Run again`, `Mark answered`/`Mark resolved`, `Cancel run` with
/// inline confirmation, `Apply CI labels`, `Pick outcome`, overflow `⋯` menu, retry notes, and
/// inline error/cycle-blocked status).
pub fn contextual_actions_el(
    detail: &RunDetailView,
    target: RunTarget,
    state: &AppState,
    theme: &UsineTheme,
    overlays: Option<&mut Vec<El>>,
) -> Option<RunActions> {
    let run = &detail.run;
    let plan = action_plan(detail);
    let latest_attempt_id = run.attempts.last().map(|a| a.id.clone());
    let has_ci_labels = run.can.apply_ci_labels.allowed && latest_attempt_id.is_some();
    let pickable = run
        .can
        .pick_outcome
        .allowed
        .then_some(run.pickable_outcomes.as_deref())
        .flatten()
        .filter(|list| !list.is_empty() && latest_attempt_id.is_some());

    let has_any_action = plan.primary.is_some()
        || plan.secondary.is_some()
        || !plan.more.is_empty()
        || has_ci_labels
        || pickable.is_some();

    let cycle_blocked = target.cycle_blocked(state);
    let action_error = target.action_error(state);
    let refusal = if has_any_action {
        None
    } else {
        access_refusal(&run.can)
    };
    if !has_any_action && refusal.is_none() && !cycle_blocked && action_error.is_none() {
        return None;
    }

    let prefix = target.key_prefix();
    let has_overlays = overlays.is_some();
    let busy = target.pending_action(state).is_some();
    let confirm_cancel = target.confirm_cancel(state);
    if !busy && !confirm_cancel && page::collecting() {
        if let Some(reason) = &refusal {
            page::refusal("Run actions", reason.clone());
        }
        for action in plan.primary.iter().chain(&plan.secondary).chain(&plan.more) {
            page::command(
                action.command(),
                action.label(),
                planned_handler(action, run, target),
            );
        }
    }
    let more_open = target.actions_more_open(state);
    let mut details = Vec::new();

    let mut bar = row().gap(6.0).center_y().flex_wrap();
    if let Some(reason) = refusal {
        bar = text(reason)
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
            .wrap()
            .shrink()
            .min_w(0.0)
            .max_w(380.0);
    } else if confirm_cancel && run.can.cancel.allowed {
        let rid = run.id.clone();
        bar = bar
            .child(
                Button::new("Confirm cancel")
                    .icon(&icons::CLOSE)
                    .variant(ButtonVariant::Danger)
                    .control_size(target.action_size())
                    .disabled(busy)
                    .on_press(move |s: &mut AppState| {
                        let Some(detail) =
                            s.active_run.as_ref().and_then(|run| run.detail.as_ref())
                        else {
                            return;
                        };
                        if detail.run.id != rid || !detail.run.can.cancel.allowed {
                            return;
                        }
                        target.begin_action(s, "Canceling…");
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::Cancel,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-confirm-cancel")),
            )
            .child(
                Button::new("Keep running")
                    .variant(ButtonVariant::GhostMuted)
                    .control_size(target.action_size())
                    .disabled(busy)
                    .on_press(move |s: &mut AppState| target.set_confirm_cancel(s, false))
                    .build(&theme.kit)
                    .key(format!("{prefix}-keep-running")),
            );
    } else {
        if let Some(primary) = &plan.primary {
            bar = bar.child(build_planned_button(
                primary,
                ButtonVariant::Contrast,
                run,
                target,
                busy,
                theme,
            ));
        }
        if let Some(secondary) = &plan.secondary {
            let variant = if matches!(secondary, PlannedAction::Cancel) {
                ButtonVariant::GhostMuted
            } else {
                ButtonVariant::Neutral
            };
            bar = bar.child(build_planned_button(
                secondary, variant, run, target, busy, theme,
            ));
        }
        if has_ci_labels && let Some(aid) = latest_attempt_id.clone() {
            let rid = run.id.clone();
            let chord = target.run_chord(state, ids::RUN_APPLY_CI_LABELS);
            bar = bar.child(with_shortcut_help(
                Button::new("Apply CI labels")
                    .variant(ButtonVariant::Neutral)
                    .control_size(target.action_size())
                    .help("After CI on the same head passes, apply the labels that the CI wait records and mark the failure resolved")
                    .page_action(ids::RUN_APPLY_CI_LABELS, "Apply CI labels", Takes::unless(busy, true), move |s: &mut AppState| {
                        target.begin_action(s, "Applying CI labels…");
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::ApplyCiLabels {
                                attempt_id: aid.clone(),
                            },
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-action-ci-labels")),
                chord,
            ));
        }
        if !plan.more.is_empty() {
            let more_key = format!("{prefix}-actions-more");
            bar = bar.child(
                IconButton::new(&icons::DOTS_THREE)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(target.action_size())
                    .label("More actions")
                    .help("More actions")
                    .disabled(busy)
                    .on_press(move |s: &mut AppState| target.toggle_actions_more_open(s))
                    .build(&theme.kit)
                    .key(more_key.clone()),
            );

            if let Some(layer) = overlays
                && more_open
            {
                let mut menu = col().w_full().gap(2.0);
                for action in &plan.more {
                    menu = menu.child(build_overflow_menu_item(
                        action, run, target, busy, state, theme,
                    ));
                }
                Popover::new(format!("{prefix}-actions-more-popover"))
                    .anchor_key(more_key)
                    .placement(Placement::BottomEnd)
                    .gutter(4.0)
                    .min_width(184.0)
                    .max_width(MENU_MAX_WIDTH)
                    .padding(4.0)
                    .open(true)
                    .on_close(move |s: &mut AppState| target.set_actions_more_open(s, false))
                    .child(menu)
                    .mount(theme, layer);
            }
        }
    }

    if let Some(pending) = target.pending_action(state) {
        bar = bar.child(
            text(pending.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    // Inline overflow menu fallback when rendered without a root overlay layer (RunDetail).
    if !confirm_cancel && more_open && !has_overlays && !plan.more.is_empty() {
        let mut inline_menu = row()
            .key(format!("{prefix}-actions-more-inline"))
            .w_full()
            .gap(6.0)
            .flex_wrap()
            .padding(8.0)
            .radius(theme.kit.radius.sm)
            .fill(theme.colors.surface)
            .border(1.0, theme.colors.border_subtle);
        for action in &plan.more {
            let variant = if matches!(action, PlannedAction::Cancel) {
                ButtonVariant::Danger
            } else {
                ButtonVariant::GhostMuted
            };
            inline_menu = inline_menu.child(build_planned_button(
                action, variant, run, target, busy, theme,
            ));
        }
        details.push(inline_menu);
    }

    // Pickable outcomes row when a run report didn't name a declared outcome.
    if let Some(outcomes) = pickable
        && let Some(aid) = latest_attempt_id
    {
        let mut pick_row = row().w_full().gap(6.0).center_y().flex_wrap().child(
            text("Pick the outcome:")
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
        for (idx, outcome) in outcomes.iter().enumerate() {
            let rid = run.id.clone();
            let aid_c = aid.clone();
            let out_c = outcome.clone();
            let pick = ids::RUN_PICK_OUTCOME.on(outcome);
            let chord = target.run_chord(state, pick.clone());
            pick_row = pick_row.child(with_shortcut_help(
                Button::new(outcome.clone())
                    .variant(ButtonVariant::Neutral)
                    .control_size(target.action_size())
                    .help(format!(
                        "Apply the label changes of outcome {outcome}, record it, and close the run as succeeded"
                    ))
                    .page_action(pick, format!("Pick {outcome}"), Takes::unless(busy, true), move |s: &mut AppState| {
                        target.begin_action(s, "Applying the outcome…");
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::PickOutcome {
                                attempt_id: aid_c.clone(),
                                outcome: out_c.clone(),
                            },
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-action-pick-{idx}")),
                chord,
            ));
        }
        details.push(pick_row);
    }

    // Retry definition helper notes.
    if run.can.retry.allowed
        || (run.can.retry_with_current_agent.allowed && detail.agent_definition_changed)
        || run.can.edit_and_retry.allowed
    {
        let harness_label = harness_label_for(state, &run.agent_brain.harness);
        let retry_desc = format!(
            "Retry uses {harness_label} · {} from the saved agent definition.",
            run.agent_brain.model
        );
        let mut notes = col().w_full().gap(2.0).child(
            text(retry_desc)
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
        );
        if detail.agent_definition_changed {
            notes = notes.child(
                text(format!(
                    "The loaded definition of {} has changed. Retry with current agent and edit and retry use the current definition.",
                    run.agent
                ))
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap()
                .w_full(),
            );
        }
        details.push(notes);
    }

    if cycle_blocked {
        details.push(
            text(RUN_AGAIN_BLOCKED_NOTE)
                .font(theme.kit.ty.small)
                .color(theme.ink(theme.colors.needs_you))
                .wrap()
                .w_full(),
        );
    }

    if let Some(err) = action_error {
        details.push(inline_error_el(err, theme));
    }

    Some(RunActions { bar, details })
}

fn build_planned_button(
    action: &PlannedAction,
    variant: ButtonVariant,
    run: &RunView,
    target: RunTarget,
    busy: bool,
    theme: &UsineTheme,
) -> El {
    let prefix = target.key_prefix();
    let key = format!("{prefix}-action-{}", action.key_slug());

    let mut btn = Button::new(action.label())
        .variant(variant)
        .control_size(target.action_size())
        .disabled(busy || !page::runs(&action.command().into()))
        .on_press_tx(planned_press(action, run, target));
    if matches!(action, PlannedAction::Approve) {
        btn = btn.icon(&icons::CHECK);
    }
    btn.build(&theme.kit).key(key)
}

fn build_overflow_menu_item(
    action: &PlannedAction,
    run: &RunView,
    target: RunTarget,
    busy: bool,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let prefix = target.key_prefix();
    let key = format!("{prefix}-more-{}", action.key_slug());
    let refused = busy || !page::runs(&action.command().into());
    let is_danger = matches!(action, PlannedAction::Cancel);
    let ink = if is_danger {
        theme.ink(theme.colors.run_failed)
    } else {
        theme.colors.text
    };
    let hover_bg = if is_danger {
        theme.colors.run_failed.alpha(0.14)
    } else {
        theme.colors.surface
    };

    let mut item = row()
        .key(key)
        .w_full()
        .px(8.0)
        .py(6.0)
        .center_y()
        .radius(theme.kit.radius.sm)
        .hover(hover_bg)
        .cursor(if refused {
            Cursor::Default
        } else {
            Cursor::Pointer
        })
        .child(
            text(action.label())
                .font(theme.kit.ty.small_medium)
                .color(ink)
                .nowrap()
                .shrink_by(0.0),
        );

    if !refused {
        item = item.on_press_tx(planned_press(action, run, target));
    }
    let chord = target.run_chord(state, action.command());
    with_menu_shortcut(item, chord, theme)
}

fn planned_press(
    action: &PlannedAction,
    run: &RunView,
    target: RunTarget,
) -> impl Fn(&mut AppState, &mut Tx) + Clone + use<> {
    let handler = planned_handler(action, run, target);
    page::press(action.command(), move |s: &mut AppState, _: &mut Tx| {
        handler(s);
    })
}

fn planned_handler(
    action: &PlannedAction,
    run: &RunView,
    target: RunTarget,
) -> impl Fn(&mut AppState) + Clone + use<> {
    let action = action.clone();
    let id = run.id.clone();
    let task = run.task.clone();
    let agent = run.agent.clone();
    move |state| {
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
            target.begin_action(state, "Approving…");
            state.send(AppCommand::RunAction {
                run_id: run_id.to_owned(),
                action: RunActionKind::Approve,
            });
        }
        PlannedAction::Retry => {
            target.begin_action(state, "Retrying…");
            state.send(AppCommand::RunAction {
                run_id: run_id.to_owned(),
                action: RunActionKind::Retry,
            });
        }
        PlannedAction::RetryCurrentAgent => {
            target.begin_action(state, "Retrying…");
            state.send(AppCommand::RunAction {
                run_id: run_id.to_owned(),
                action: RunActionKind::RetryWithCurrentAgent,
            });
        }
        PlannedAction::EditRetry => {
            target.clear_cycle_blocked(state);
            target.set_editing(
                state,
                Some(RunEditFormState {
                    intent: RunEditIntent::Retry,
                    task_edit: TextEdit::new(task.to_owned()),
                    agent: agent.to_owned(),
                    agent_select: SelectState::default(),
                    submitting: false,
                    error: None,
                }),
            );
        }
        PlannedAction::RunAgain => {
            target.begin_action(state, "Opening a run…");
            state.send(AppCommand::RunAction {
                run_id: run_id.to_owned(),
                action: RunActionKind::RunAgain {
                    task: task.to_owned(),
                    agent: agent.to_owned(),
                    project: target.project(state),
                },
            });
        }
        PlannedAction::EditRunAgain => {
            target.clear_cycle_blocked(state);
            target.set_editing(
                state,
                Some(RunEditFormState {
                    intent: RunEditIntent::RunAgain,
                    task_edit: TextEdit::new(task.to_owned()),
                    agent: agent.to_owned(),
                    agent_select: SelectState::default(),
                    submitting: false,
                    error: None,
                }),
            );
        }
        PlannedAction::Resolve { attempt_id, .. } => {
            target.begin_action(state, "Marking resolved…");
            state.send(AppCommand::RunAction {
                run_id: run_id.to_owned(),
                action: RunActionKind::ResolveFailure {
                    attempt_id: attempt_id.clone(),
                },
            });
        }
        PlannedAction::Cancel => {
            target.set_confirm_cancel(state, true);
        }
    }
}
