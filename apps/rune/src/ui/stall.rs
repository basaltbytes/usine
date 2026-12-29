//! Shared stall reason note and action button (`StallAction`) reused across the Kanban Board,
//! Overview `Stalled` table, and `TaskDetail` screen.

use rune::{Cursor, El, Span, Tx, col, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize};
use usine_rune_core::api::types::{Action, AgentBrain, StalledItemView};

use crate::commands::page::{self, PageControl, Takes};
use crate::state::{AppState, OperationCall, OperationStatus};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_running_el;

/// Where a [`stall_action_button`] is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StallActionAppearance {
    /// Inside a Kanban board card.
    Card,
    /// In a row of Overview's `Stalled` table.
    Row,
}

impl StallActionAppearance {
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
            .color(theme.colors.text_muted)
            .max_lines(3)
            .w_full()
            .help(tip)
    } else {
        text(sentence)
            .font(theme.kit.ty.small)
            .color(theme.colors.text_muted)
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

/// Renders the action that the server picked to unblock a [`StalledItemView`], matching
/// `apps/web/src/components/stall/action.tsx`. Returns `None` when no click unblocks the item.
/// Both appearances sit on a surface that opens the item, and a press on a disabled button goes to
/// what is under it, so the button is wrapped in an element that keeps the press.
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
    let prefix = appearance.key_prefix();
    let button = render_notice_action_button(
        state,
        stalled.action.clone()?,
        format!("{prefix}-action-{item_key}-{}", stalled.loop_name),
        NoticeContext::Standalone { held: false },
        ButtonVariant::Outline,
        theme,
    )?;
    Some(
        row()
            .shrink()
            .min_w(0.0)
            .role("none")
            .cursor(Cursor::Default)
            .on_press(|_: &mut AppState, tx: &mut Tx| tx.live_only())
            .focusable(false)
            .child(button),
    )
}

/// What a button of a notice belongs to. A `held` one waits for another action on the same entry.
#[derive(Clone, Copy)]
pub(crate) enum NoticeContext<'a> {
    Standalone {
        held: bool,
    },
    /// An entry that needs attention, whose buttons are also commands of the page.
    Need {
        id: &'a str,
        /// What the title of each command says after the label of its button.
        subject: &'a str,
        held: bool,
    },
}

/// Renders a server-declared [`Action`] (`Action::Open` or `Action::Operation`) as a button wired
/// to [`AppState::trigger_operation_action`]. `variant` styles an operation. One that the server
/// refuses is disabled, with the reason as its tooltip.
pub(crate) fn render_notice_action_button(
    state: &AppState,
    action: Action,
    key: String,
    context: NoticeContext<'_>,
    variant: ButtonVariant,
    theme: &UsineTheme,
) -> Option<El> {
    let (NoticeContext::Standalone { held } | NoticeContext::Need { held, .. }) = context;
    match &action {
        Action::Open { label, .. } => {
            let label = label.clone();
            Some(
                Button::new(label)
                    .disabled(held)
                    .icon(&icons::EXTERNAL)
                    .variant(ButtonVariant::Neutral)
                    .control_size(ControlSize::Small)
                    .on_press(move |s: &mut AppState, tx: &mut Tx| {
                        s.trigger_operation_action(action.clone(), tx);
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
            let status = state.operation_status(&call);
            let held = held || status.busy();
            let mut btn = Button::new(label.clone())
                .variant(variant)
                .control_size(ControlSize::Small);
            if matches!(status, OperationStatus::Pending) {
                btn = btn.leading(usine_mark_running_el(12.0, theme));
            }
            if !can.allowed {
                btn = btn.help(
                    can.reason_plain()
                        .unwrap_or_else(|| "Action is not permitted".to_owned()),
                );
            }
            let command = match context {
                NoticeContext::Need { id, subject, .. } => {
                    Some((call.need_command(id), format!("{label} · {subject}")))
                }
                NoticeContext::Standalone { .. } => None,
            };
            let takes = match &command {
                Some((command, title)) => page::takes(command.clone(), title, held, Some(can)),
                None => Takes::unless(held, can.allowed),
            };
            let press = {
                let action = action.clone();
                move |s: &mut AppState, tx: &mut Tx| {
                    s.trigger_operation_action(action.clone(), tx);
                }
            };
            btn = match (takes, command) {
                (Takes::Yes, Some((command, title))) => btn.page_press(command, title, press),
                (Takes::Yes, None) => btn.on_press(press),
                (Takes::Held, Some((command, _))) => {
                    page::held(command);
                    btn.disabled(true)
                }
                (Takes::Held | Takes::No, _) => btn.disabled(true),
            };
            if let OperationStatus::Failed(message) = status {
                return Some(
                    row()
                        .gap(6.0)
                        .center_y()
                        .flex_wrap()
                        .shrink()
                        .min_w(0.0)
                        .child(btn.build(&theme.kit).key(key))
                        .child(
                            text(message.to_owned())
                                .role("alert")
                                .font(theme.kit.ty.small)
                                .color(theme.ink(theme.colors.run_failed))
                                .wrap_anywhere()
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

#[cfg(test)]
mod tests {
    use serde_json::json;
    use usine_rune_core::api::types::StallReasonView;
    use usine_rune_core::commands::AppCommand;

    use crate::ui::tests::build_scene_runtime;
    use crate::ui::tests_design::{is_disabled, keyed};

    /// Catches a stalled item that offers an action to a member whom the server refuses it, and a
    /// press on the disabled button that opens the item under it.
    #[test]
    fn a_refused_action_shows_the_reason_and_opens_nothing_on_overview_and_the_board() {
        let refusal = "You need the operate permission on main.";
        let resume = ("Resume", "usine.unpause", json!({"loop": "core/review"}));
        let reset = (
            "Reset cycle budget",
            "usine.reset_cycle_budget",
            json!({"askId": "ask-budget-9"}),
        );
        for (scene, look) in [("overview", "row"), ("board", "card")] {
            for (label, operation, parameters) in [&resume, &reset] {
                let (mut rt, mut rx) = build_scene_runtime(scene);
                // Tall enough for the last table of Overview.
                rt.set_viewport((1360.0, 2400.0), 1.0);
                let stalled = &mut rt.state.desk.not_moving[0];
                if *label == "Resume" {
                    stalled.reason = StallReasonView::LoopPaused;
                }
                let action = json!({"_tag": "Operation", "label": label, "operation": operation,
                    "parameters": parameters, "can": {"allowed": false,
                        "reason": {"code": "access.denied", "message": refusal}}});
                stalled.action = Some(serde_json::from_value(action).expect("action"));
                rt.invalidate();
                rt.frame(1.0 / 60.0);
                rt.settle_all();
                while rx.try_recv().is_ok() {}

                let route = rt.state.route.clone();
                let key = format!("{look}-stall-action-acme/core#139-core/review");
                let button = keyed(&rt.elements(), &key).clone();
                assert_eq!(button.label.as_deref(), Some(*label), "{scene}");
                assert_eq!(button.help.as_deref(), Some(refusal), "{scene}: {label}");
                assert!(is_disabled(&rt, &key), "{scene}: {label}");
                let (x, y) = rt.find(&key).expect("the button");
                rt.pointer_move(x, y);
                rt.pointer_down(x, y);
                rt.pointer_up(x, y);
                rt.frame(1.0 / 60.0);
                assert_eq!(rt.state.route, route, "{scene}: {label}");
                assert!(rt.state.run_drawer.is_none(), "{scene}: {label}");
                let sent = std::iter::from_fn(|| rx.try_recv().ok());
                let sent: Vec<_> = sent
                    .filter(|cmd| !matches!(cmd, AppCommand::HoverDetail { .. }))
                    .collect();
                assert!(sent.is_empty(), "{scene}: {label}: {sent:?}");
            }
        }
    }
}
