//! Shared stall reason note and action button (`StallAction`) reused across the Kanban Board,
//! Overview `Stalled` table, and `TaskDetail` screen.

use rune::{El, Span, Tx, col, rich, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Loader};
use usine_rune_core::api::types::{Action, AgentBrain, StalledItemView};

use crate::commands::page::{self, PageControl, Takes};
use crate::state::{AppState, OperationCall, OperationStatus};
use crate::theme::{UsineTheme, icons};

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
    render_notice_action_button(
        state,
        stalled.action.clone()?,
        format!("{prefix}-action-{item_key}-{}", stalled.loop_name),
        NoticeContext::Standalone { held: false },
        ButtonVariant::Outline,
        theme,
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
        title: &'a str,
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
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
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
                btn = btn.leading(Loader::new().size(12.0).build(&theme.kit));
            }
            if !can.allowed {
                btn = btn.help(
                    can.reason_plain()
                        .unwrap_or_else(|| "Action is not permitted".to_owned()),
                );
            }
            let command = match context {
                NoticeContext::Need { id, title, .. } => {
                    Some((call.need_command(id), format!("{label} · {title}")))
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
                (Takes::Yes, None) => btn.on_press_tx(press),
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
                                .color(theme.colors.run_failed)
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
    use rune::{Cx, Env, Runtime, col};
    use serde_json::json;
    use tokio::sync::mpsc;

    use super::*;
    use crate::ui::tests_design::keyed;

    fn view(state: &AppState, _: &mut Cx<AppState>) -> El {
        let looks = [StallActionAppearance::Row, StallActionAppearance::Card];
        let buttons = state.desk.not_moving.iter().flat_map(|stalled| {
            let key = &stalled.item.item_key;
            looks.map(|look| stall_action_button(state, key, stalled, look, false, &state.theme))
        });
        col().w(400.0).children(buttons.flatten())
    }

    /// Catches a stalled item that offers an action to a member whom the server refuses it.
    #[test]
    fn a_viewer_sees_resume_and_reset_cycle_budget_disabled_with_the_reason() {
        let refusal = "You need the operate permission on main.";
        let paused = json!({"_tag": "LoopPaused"});
        let budget = json!({"_tag": "CycleBudgetUsedUp", "ask": {"id": "ask", "itemKey": "reset",
            "repository": "acme/repo", "loop": "main/work", "limit": 3}});
        let actions = [
            ("resume", "Resume", "usine.unpause", paused),
            (
                "reset",
                "Reset cycle budget",
                "usine.reset_cycle_budget",
                budget,
            ),
        ];
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(Default::default(), Some(tx));
        for (item, label, operation, reason) in &actions {
            let stalled = serde_json::from_value(json!({
                "repository": "acme/repo", "loop": "main/work", "reason": reason,
                "item": {"itemKey": item, "kind": "issue", "number": 1, "title": "Item",
                    "url": "https://github.com/acme/repo/issues/1", "state": "issue-open",
                    "labels": [], "conflicting": false},
                "action": {"_tag": "Operation", "label": label, "operation": operation,
                    "parameters": {}, "can": {"allowed": false,
                        "reason": {"code": "access.denied", "message": refusal}}}
            }));
            state.desk.not_moving.push(stalled.expect("stalled item"));
        }
        let mut rt = Runtime::new(state, view, (400.0, 300.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let tree = rt.accessibility_tree();
        for (item, label, ..) in &actions {
            let refused = tree
                .nodes
                .iter()
                .filter(|(_, node)| node.label() == Some(*label) && node.is_disabled());
            assert_eq!(refused.count(), 2, "{label} should be disabled");
            for look in ["row", "card"] {
                let key = format!("{look}-stall-action-{item}-main/work");
                let help = keyed(&rt.elements(), &key).help.clone();
                assert_eq!(help.as_deref(), Some(refusal), "{key}");
                rt.click(&key);
            }
        }
        assert!(rx.try_recv().is_err());
    }
}
