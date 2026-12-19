//! Shared stall reason note and action button (`StallAction`) reused across the Kanban Board,
//! Overview `Stalled` table, and `TaskDetail` screen.

use rune::{El, Span, Tx, col, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Spinner};
use usine_rune_core::api::types::{
    Action, AgentBrain, AttemptOutcomeView, FailureView, StallReasonView, StalledItemView,
};
use usine_rune_core::commands::{AppCommand, RunActionKind};

use crate::state::{AppState, OperationCall, OperationStatus};
use crate::theme::{UsineTheme, icons};

/// Controls sizing and key namespace for a rendered [`stall_action_button`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StallActionAppearance {
    /// Compact mini button placed inside a Kanban board card.
    Card,
    /// Small button placed in an Overview `Stalled` table row or `TaskDetail` banner.
    Row,
}

impl StallActionAppearance {
    fn control_size(self) -> ControlSize {
        match self {
            Self::Card => ControlSize::Mini,
            Self::Row => ControlSize::Small,
        }
    }

    fn key_prefix(self) -> &'static str {
        match self {
            Self::Card => "card-stall",
            Self::Row => "row-stall",
        }
    }
}

/// Resolves a harness display label strictly from `state.capabilities` (never hardcoded).
pub fn resolve_harness_label<'a>(state: &'a AppState, harness_id: &str) -> Option<&'a str> {
    state
        .capabilities
        .harness(harness_id)
        .map(|h| h.label.as_str())
        .filter(|label| !label.is_empty())
}

/// Formats the retry hover tooltip using the dynamically resolved harness label.
pub fn retry_description(brain: &AgentBrain, state: &AppState) -> String {
    let harness = resolve_harness_label(state, &brain.harness).unwrap_or(brain.harness.as_str());
    format!(
        "Retry uses {harness} · {} from the saved agent definition.",
        brain.model
    )
}

/// Renders the one-line stall explanation sentence with an optional bolded loop-name prefix and
/// optional inline action button.
pub fn stall_note_el(
    state: &AppState,
    item_key: &str,
    stalled: &StalledItemView,
    named: bool,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let harness_label = stalled
        .stall_run()
        .and_then(|run| resolve_harness_label(state, &run.agent_brain.harness));
    let sentence = stalled.stall_sentence(harness_label);
    let tip = format!("{}: {sentence}", stalled.loop_name);

    let line = if named {
        let full = format!("{} {sentence}", stalled.loop_name);
        let mut prefix_span = Span::new(0, stalled.loop_name.len());
        prefix_span.weight = Some(500.0);
        prefix_span.color = Some(theme.colors.text);
        rich(full, vec![prefix_span])
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .max_lines(3)
            .w_full()
            .help(tip)
    } else {
        text(sentence)
            .font(theme.kit.ty.small)
            .color(theme.colors.subtext0)
            .max_lines(3)
            .w_full()
            .help(tip)
    };

    let mut note = col()
        .key(format!("card-stall-note-{item_key}"))
        .w_full()
        .items_start()
        .gap(6.0)
        .child(line);

    if let Some(btn) = action {
        note = note.child(btn);
    }
    note
}

/// Renders the contextual operator action button for a [`StalledItemView`], matching
/// `apps/web/src/components/stall-action.tsx`.
pub fn stall_action_button(
    state: &AppState,
    item_key: &str,
    stalled: &StalledItemView,
    appearance: StallActionAppearance,
    read_only: bool,
    theme: &UsineTheme,
) -> Option<El> {
    if read_only {
        return None;
    }

    let size = appearance.control_size();
    let prefix = appearance.key_prefix();

    match &stalled.reason {
        StallReasonView::AwaitingApproval { run } if run.can.approve.allowed => {
            let pending = state.board_ui.pending_run_actions.contains_key(&run.id);
            let rid = run.id.clone();
            Some(
                Button::new(if pending { "Approving…" } else { "Approve" })
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .disabled(pending)
                    .on_press(move |s: &mut AppState| {
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Approving…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::Approve,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-approve-{}", run.id)),
            )
        }
        StallReasonView::SuppressedForOperator { run } if run.can.resolve_failure.allowed => {
            let attempt = run.attempts.last()?;
            let is_question = attempt
                .outcome
                .as_ref()
                .and_then(AttemptOutcomeView::failure)
                .is_some_and(FailureView::is_question);
            let pending = state.board_ui.pending_run_actions.contains_key(&run.id);
            let label = if pending {
                "Marking resolved…"
            } else if is_question {
                "Mark answered"
            } else {
                "Mark resolved"
            };
            let rid = run.id.clone();
            let aid = attempt.id.clone();
            Some(
                Button::new(label)
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .disabled(pending)
                    .on_press(move |s: &mut AppState| {
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Marking resolved…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::ResolveFailure {
                                attempt_id: aid.clone(),
                            },
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-resolve-{}", run.id)),
            )
        }
        StallReasonView::ConfigurationHeld { run } if run.can.retry.allowed => {
            let pending = state.board_ui.pending_run_actions.contains_key(&run.id);
            let rid = run.id.clone();
            let tip = retry_description(&run.agent_brain, state);
            Some(
                Button::new(if pending { "Retrying…" } else { "Retry" })
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .help(tip)
                    .disabled(pending)
                    .on_press(move |s: &mut AppState| {
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Retrying…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::Retry,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-retry-{}", run.id)),
            )
        }
        StallReasonView::CycleBudgetUsedUp { ask } => {
            let ask_id = ask.id.clone();
            Some(
                Button::new("Reset cycle budget")
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .on_press(move |s: &mut AppState| {
                        s.send(AppCommand::ResetCycleBudget {
                            ask_id: ask_id.clone(),
                        });
                    })
                    .build(&theme.kit)
                    .key(format!(
                        "{prefix}-reset-budget-{item_key}-{}-{}",
                        stalled.loop_name, ask.id
                    )),
            )
        }
        StallReasonView::RunFailed {
            run,
            agent_changed_since_configuration_failure,
        } if run.can.retry.allowed
            || (*agent_changed_since_configuration_failure
                && run.can.retry_with_current_agent.allowed) =>
        {
            let pending = state.board_ui.pending_run_actions.contains_key(&run.id);
            let rid = run.id.clone();
            if *agent_changed_since_configuration_failure {
                Some(
                    Button::new(if pending {
                        "Retrying…"
                    } else {
                        "Retry with current agent"
                    })
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .disabled(pending)
                    .on_press(move |s: &mut AppState| {
                        s.board_ui
                            .pending_run_actions
                            .insert(rid.clone(), "Retrying…".to_owned());
                        s.send(AppCommand::RunAction {
                            run_id: rid.clone(),
                            action: RunActionKind::RetryWithCurrentAgent,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-retry-{}", run.id)),
                )
            } else {
                let tip = retry_description(&run.agent_brain, state);
                Some(
                    Button::new(if pending { "Retrying…" } else { "Retry" })
                        .variant(ButtonVariant::Outline)
                        .control_size(size)
                        .help(tip)
                        .disabled(pending)
                        .on_press(move |s: &mut AppState| {
                            s.board_ui
                                .pending_run_actions
                                .insert(rid.clone(), "Retrying…".to_owned());
                            s.send(AppCommand::RunAction {
                                run_id: rid.clone(),
                                action: RunActionKind::Retry,
                            });
                        })
                        .build(&theme.kit)
                        .key(format!("{prefix}-retry-{}", run.id)),
                )
            }
        }
        StallReasonView::ClosedUnchanged { run } if run.can.run_again.allowed => {
            let pending = state.board_ui.pending_run_actions.contains_key(item_key);
            let rid = run.id.clone();
            let ik = item_key.to_owned();
            Some(
                Button::new(if pending { "Opening…" } else { "Run again" })
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .disabled(pending)
                    .on_press(move |s: &mut AppState| {
                        s.board_ui
                            .pending_run_actions
                            .insert(ik.clone(), "Opening a run…".to_owned());
                        s.send(AppCommand::RunAgainUnchanged {
                            item_key: Some(ik.clone()),
                            run_id: rid.clone(),
                            open_on_claim: true,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-run-again-{}", run.id)),
            )
        }
        StallReasonView::LoopPaused => {
            let loop_name = stalled.loop_name.clone();
            Some(
                Button::new("Resume")
                    .variant(ButtonVariant::Outline)
                    .control_size(size)
                    .on_press(move |s: &mut AppState| {
                        s.send(AppCommand::ToggleLoopPause {
                            loop_name: loop_name.clone(),
                            pause: false,
                        });
                    })
                    .build(&theme.kit)
                    .key(format!("{prefix}-resume-{item_key}-{}", stalled.loop_name)),
            )
        }
        _ => stalled.action.clone().and_then(|action| {
            render_notice_action_button(
                state,
                action,
                format!("{prefix}-action-{item_key}-{}", stalled.loop_name),
                size,
                theme,
            )
        }),
    }
}

/// Renders a server-declared [`Action`] (`Action::Open` or `Action::Operation`) as a button wired
/// to [`AppState::trigger_operation_action`].
pub(crate) fn render_notice_action_button(
    state: &AppState,
    action: Action,
    key: String,
    size: ControlSize,
    theme: &UsineTheme,
) -> Option<El> {
    match &action {
        Action::Open { label, .. } => {
            let label = label.clone();
            let action_c = action.clone();
            Some(
                Button::new(label)
                    .icon(&icons::EXTERNAL)
                    .variant(ButtonVariant::Neutral)
                    .control_size(size)
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        s.trigger_operation_action(action_c.clone(), tx);
                    })
                    .build(&theme.kit)
                    .key(key),
            )
        }
        Action::Operation {
            label,
            can,
            operation,
            parameters,
            repository,
            ..
        } => {
            let call = OperationCall {
                label: label.clone(),
                operation: operation.clone(),
                parameters: parameters.clone(),
                repository: repository.clone(),
            };
            let status = state.operations.status(&call);
            let disabled = !can.allowed || status.busy();
            let mut btn = Button::new(label.clone())
                .variant(ButtonVariant::Outline)
                .control_size(size)
                .disabled(disabled);
            if matches!(status, OperationStatus::Pending) {
                btn = btn.leading(Spinner::new().size(12.0).build(&theme.kit));
            }
            let refusal = (!can.allowed).then(|| {
                can.reason_plain()
                    .unwrap_or_else(|| "Action is not permitted".to_owned())
            });
            if !disabled {
                btn = btn.on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    s.trigger_operation_action(action.clone(), tx);
                });
            }
            let reason = match status {
                OperationStatus::Failed(message) => Some(message.to_owned()),
                _ => refusal,
            };
            if let Some(message) = reason {
                return Some(
                    row()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .shrink()
                        .min_w(0.0)
                        .child(btn.help(message.clone()).build(&theme.kit).key(key))
                        .child(
                            text(message)
                                .role("alert")
                                .font(theme.kit.ty.small)
                                .color(theme.colors.run_failed)
                                .wrap()
                                .shrink()
                                .min_w(0.0),
                        ),
                );
            }
            Some(btn.build(&theme.kit).key(key))
        }
        Action::Unknown => None,
    }
}
