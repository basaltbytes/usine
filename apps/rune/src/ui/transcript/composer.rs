//! Full-page `RunWorkspace` `SessionComposer` (ADR 0018): always sends
//! `InterveneKind::OperatorMessage` with an explicit `Parent` or `Child` target, plus
//! `Interrupt` and `Release` session controls.

use rune::{El, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::{AgentSessionView, InterventionTarget};
use usine_rune_core::commands::{AppCommand, InterveneKind};
use usine_rune_core::transcript::{ReaderDocument, SessionStatus, TranscriptSession};

use crate::state::{AppState, OutlineSelection, RunState};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::run::parts::inline_error_el;
use crate::ui::transcript::session_display_name;

/// Parameters for rendering [`session_composer_view`].
pub struct SessionComposerParams<'a> {
    pub run_id: &'a str,
    pub session: &'a TranscriptSession,
    pub run_state: &'a RunState,
    pub theme: &'a UsineTheme,
}

/// Resolves the live [`TranscriptSession`] that `SessionComposer` should target for `selection`,
/// or `None` when no live session can accept operator messages.
pub fn active_composer_session<'a>(
    document: &'a ReaderDocument,
    selection: &OutlineSelection,
) -> Option<&'a TranscriptSession> {
    let selected_attempt_id = match selection {
        OutlineSelection::Attempt { attempt_id, .. }
        | OutlineSelection::Session { attempt_id, .. } => Some(attempt_id.as_str()),
        OutlineSelection::Task | OutlineSelection::Event => return None,
    };

    let live_chapter = selected_attempt_id
        .and_then(|aid| {
            document
                .chapters
                .iter()
                .find(|c| c.attempt_id == aid && c.live)
        })
        .or_else(|| document.chapters.iter().rev().find(|c| c.live))?;

    let live_sessions: Vec<&TranscriptSession> = live_chapter
        .sessions
        .iter()
        .filter(|s| {
            s.status == SessionStatus::Live
                && !matches!(s.session, AgentSessionView::RoleSession { .. })
        })
        .collect();

    if let OutlineSelection::Session {
        attempt_id,
        session_key,
        ..
    } = selection
        && attempt_id == &live_chapter.attempt_id
        && let Some(chosen) = live_sessions
            .iter()
            .copied()
            .find(|s| s.key == *session_key)
    {
        return Some(chosen);
    }

    live_sessions
        .iter()
        .copied()
        .find(|s| s.session.is_parent())
        .or_else(|| {
            live_sessions
                .iter()
                .copied()
                .filter(|s| s.session.is_child())
                .max_by_key(|s| s.latest_sequence)
        })
        .or_else(|| live_sessions.first().copied())
}

/// Builds the explicit [`InterventionTarget`] for `session`.
pub fn intervention_target_for(session: &TranscriptSession) -> InterventionTarget {
    match &session.session {
        AgentSessionView::ParentSession { .. } | AgentSessionView::Unknown => {
            InterventionTarget::Parent
        }
        AgentSessionView::ChildSession { id, .. } | AgentSessionView::RoleSession { id, .. } => {
            InterventionTarget::Child {
                session_id: id.clone(),
            }
        }
    }
}

/// Renders the pinned `SessionComposer` footer for a live session inside `RunWorkspace`.
pub fn session_composer_view(params: SessionComposerParams<'_>) -> El {
    let theme = params.theme;
    let session = params.session;
    let run_state = params.run_state;
    let target = intervention_target_for(session);
    let is_child = matches!(target, InterventionTarget::Child { .. });
    let paused = session.paused;
    let held = session.held;
    let sending = run_state.composer_sending;
    let draft_empty = run_state.composer_input.text.trim().is_empty();
    let releasable = is_child || paused || held;

    let heading = if is_child {
        format!("Message {}", session_display_name(session))
    } else {
        "Message the parent".to_owned()
    };

    let placeholder = if paused {
        "Send guidance to resume…"
    } else {
        "Add guidance or ask a question…"
    };

    let rid_submit = params.run_id.to_owned();
    let aid_submit = session.attempt_id.clone();
    let target_submit = target.clone();

    let rid_send = params.run_id.to_owned();
    let aid_send = session.attempt_id.clone();
    let target_send = target.clone();

    let rid_int = params.run_id.to_owned();
    let aid_int = session.attempt_id.clone();
    let target_int = target.clone();

    let rid_rel = params.run_id.to_owned();
    let aid_rel = session.attempt_id.clone();
    let target_rel = target;

    let input = TextArea::new(&run_state.composer_input)
        .placeholder(placeholder)
        .width(None)
        .auto_grow(2, 5)
        .read_only(sending)
        .on_edit_opt(|s: &mut AppState| s.active_run.as_mut().map(|r| &mut r.composer_input))
        .on_change(|s: &mut AppState, _| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.composer_error = None;
            }
        })
        .on_submit(move |s: &mut AppState, _| {
            submit_operator_message(s, &rid_submit, &aid_submit, target_submit.clone());
        })
        .build(&theme.kit)
        .key("session-composer-input");

    let send_label = if paused { "Send and resume" } else { "Send" };
    let send_btn = Button::new(send_label)
        .icon(&icons::SEND)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .disabled(sending || draft_empty)
        .on_press(move |s: &mut AppState| {
            submit_operator_message(s, &rid_send, &aid_send, target_send.clone());
        })
        .build(&theme.kit)
        .key("session-composer-send");

    let mut controls = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(send_btn);

    if !paused {
        controls = controls.child(
            Button::new("Interrupt")
                .icon(&icons::PAUSE)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .disabled(sending)
                .help("Pause the running session")
                .on_press(move |s: &mut AppState| {
                    dispatch_control_action(
                        s,
                        &rid_int,
                        &aid_int,
                        target_int.clone(),
                        InterveneKind::Interrupt,
                    );
                })
                .build(&theme.kit)
                .key("session-composer-interrupt"),
        );
    }

    if releasable {
        let release_variant = if held || paused {
            ButtonVariant::Warning
        } else {
            ButtonVariant::Neutral
        };
        let release_help = if is_child {
            "Release child to return the result to the parent"
        } else {
            "Release parent to continue the task"
        };
        controls = controls.child(
            Button::new("Release")
                .icon(&icons::PLAY)
                .variant(release_variant)
                .control_size(ControlSize::Small)
                .disabled(sending)
                .help(release_help)
                .on_press(move |s: &mut AppState| {
                    dispatch_control_action(
                        s,
                        &rid_rel,
                        &aid_rel,
                        target_rel.clone(),
                        InterveneKind::Release,
                    );
                })
                .build(&theme.kit)
                .key("session-composer-release"),
        );
    }

    let hold_notice = if held || paused {
        if is_child {
            "This child session is held. Release it to return the result to the parent."
        } else {
            "This session is paused/held. Release it to continue the task."
        }
    } else {
        "Sending a message pauses the session until you release it."
    };

    let mut card = col()
        .key("session-composer")
        .w_full()
        .gap(8.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .justify_between()
                .child(
                    text(heading)
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.text),
                )
                .children((held || paused).then(|| {
                    row()
                        .h(18.0)
                        .px(6.0)
                        .center_y()
                        .radius(999.0)
                        .fill(theme.colors.needs_you.alpha(0.14))
                        .border(1.0, tone_border(theme.colors.needs_you))
                        .child(
                            text(if paused { "Paused" } else { "Held" })
                                .font(theme.kit.ty.small_medium)
                                .color(theme.colors.needs_you),
                        )
                })),
        )
        .child(input)
        .child(shortcut_hint(theme))
        .child(controls)
        .child(
            text(hold_notice)
                .font(theme.kit.ty.small)
                .color(if held || paused {
                    theme.colors.needs_you
                } else {
                    theme.colors.subtext0
                })
                .wrap()
                .w_full(),
        );

    if let Some(err) = &run_state.composer_error {
        card = card.child(inline_error_el(err, theme));
    }

    card
}

fn submit_operator_message(
    state: &mut AppState,
    run_id: &str,
    attempt_id: &str,
    target: InterventionTarget,
) {
    let body = {
        let Some(rs) = state.active_run.as_mut() else {
            return;
        };
        if rs.composer_sending {
            return;
        }
        let trimmed = rs.composer_input.text.trim().to_owned();
        if trimmed.is_empty() {
            return;
        }
        rs.composer_sending = true;
        rs.composer_error = None;
        trimmed
    };

    state.send(AppCommand::Intervene {
        run_id: run_id.to_owned(),
        attempt_id: attempt_id.to_owned(),
        target: Some(target),
        action: InterveneKind::OperatorMessage(body),
    });
}

fn dispatch_control_action(
    state: &mut AppState,
    run_id: &str,
    attempt_id: &str,
    target: InterventionTarget,
    action: InterveneKind,
) {
    if let Some(rs) = state.active_run.as_mut() {
        if rs.composer_sending {
            return;
        }
        rs.composer_sending = true;
        rs.composer_error = None;
    }

    state.send(AppCommand::Intervene {
        run_id: run_id.to_owned(),
        attempt_id: attempt_id.to_owned(),
        target: Some(target),
        action,
    });
}

pub(crate) fn shortcut_hint(theme: &UsineTheme) -> El {
    text("Enter to send, Shift+Enter for a new line")
        .font(theme.kit.ty.small)
        .color(theme.colors.overlay0)
        .wrap()
}
