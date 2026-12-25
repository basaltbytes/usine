//! Full-page `RunWorkspace` `SessionComposer` (ADR 0018): always sends
//! `InterveneKind::OperatorMessage` with an explicit `Parent` or `Child` target, plus
//! `Interrupt` and `Release` session controls.

use rune::{Chord, ChordKey, ChordMod, El, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::{AgentSessionView, InterventionTarget};
use usine_rune_core::commands::{AppCommand, InterveneKind};
use usine_rune_core::transcript::{ReaderDocument, SessionStatus, TranscriptSession};

use crate::commands::ids;
use crate::commands::page::{self, PageButton, Takes};
use crate::state::{AppState, OutlineSelection, RunState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{key_legend, tone_pill, with_shortcut_help};
use crate::ui::run::parts::inline_error_el;
use crate::ui::transcript::session_display_name;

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

/// Builds the message composer and controls for the selected live session.
/// Returns `None` if no live session is available for the selection or the run
/// disallows intervention.
pub fn session_composer_view(
    state: &AppState,
    run_state: &RunState,
    document: &ReaderDocument,
    selection: &OutlineSelection,
    theme: &UsineTheme,
) -> Option<El> {
    let run = &run_state.detail.as_ref()?.run;
    if !run.can.intervene.allowed {
        return None;
    }
    let session = active_composer_session(document, selection)?;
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

    let rid_submit = run.id.clone();
    let aid_submit = session.attempt_id.clone();
    let target_submit = target.clone();

    let rid_send = run.id.clone();
    let aid_send = session.attempt_id.clone();
    let target_send = target.clone();

    let rid_int = run.id.clone();
    let aid_int = session.attempt_id.clone();
    let target_int = target.clone();

    let rid_rel = run.id.clone();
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
        .on_submit(page::press(
            ids::SESSION_SEND,
            move |s: &mut AppState, _: &mut Tx| {
                submit_operator_message(s, &rid_submit, &aid_submit, target_submit.clone());
            },
        ))
        .build(&theme.kit)
        .key("session-composer-input");

    let send_label = if paused { "Send and resume" } else { "Send" };
    let send_btn = Button::new(send_label)
        .icon(&icons::SEND)
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Small)
        .page_action(
            ids::SESSION_SEND,
            send_label,
            Takes::unless(sending, !draft_empty),
            move |s: &mut AppState| {
                submit_operator_message(s, &rid_send, &aid_send, target_send.clone());
            },
        )
        .build(&theme.kit)
        .key("session-composer-send");

    let mut controls = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(send_btn);

    if !paused {
        controls = controls.child(with_shortcut_help(
            Button::new("Interrupt")
                .icon(&icons::PAUSE)
                .variant(ButtonVariant::Neutral)
                .control_size(ControlSize::Small)
                .help("Pause the running session")
                .page_action(
                    ids::SESSION_PAUSE,
                    "Pause session",
                    Takes::unless(sending, true),
                    move |s: &mut AppState| {
                        dispatch_control_action(
                            s,
                            &rid_int,
                            &aid_int,
                            target_int.clone(),
                            InterveneKind::Interrupt,
                        );
                    },
                )
                .build(&theme.kit)
                .key("session-composer-interrupt"),
            state.chord(ids::SESSION_PAUSE),
        ));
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
        controls = controls.child(with_shortcut_help(
            Button::new("Release")
                .icon(&icons::PLAY)
                .variant(release_variant)
                .control_size(ControlSize::Small)
                .help(release_help)
                .page_action(
                    ids::SESSION_RELEASE,
                    if is_child {
                        "Release child"
                    } else {
                        "Release parent"
                    },
                    Takes::unless(sending, true),
                    move |s: &mut AppState| {
                        dispatch_control_action(
                            s,
                            &rid_rel,
                            &aid_rel,
                            target_rel.clone(),
                            InterveneKind::Release,
                        );
                    },
                )
                .build(&theme.kit)
                .key("session-composer-release"),
            state.chord(ids::SESSION_RELEASE),
        ));
    }

    let hold_notice = if held || paused {
        if is_child {
            "This child session is held. Release it to return the result to the parent."
        } else {
            "Session paused. Release to continue."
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
                    tone_pill(
                        if paused { "Paused" } else { "Held" },
                        theme.colors.needs_you,
                        theme,
                    )
                })),
        )
        .child(input)
        .child(message_keys(theme))
        .child(controls)
        .child(
            text(hold_notice)
                .font(theme.kit.ty.small)
                .color(if held || paused {
                    theme.ink(theme.colors.needs_you)
                } else {
                    theme.colors.text_muted
                })
                .wrap()
                .w_full(),
        );

    if let Some(err) = &run_state.composer_error {
        card = card.child(inline_error_el(err, theme));
    }

    Some(card)
}

fn submit_operator_message(
    state: &mut AppState,
    run_id: &str,
    attempt_id: &str,
    target: InterventionTarget,
) {
    let Some(run) = &state.active_run else {
        return;
    };
    let body = run.composer_input.text.trim();
    if !body.is_empty() {
        dispatch_control_action(
            state,
            run_id,
            attempt_id,
            target,
            InterveneKind::OperatorMessage(body.to_owned()),
        );
    }
}

fn dispatch_control_action(
    state: &mut AppState,
    run_id: &str,
    attempt_id: &str,
    target: InterventionTarget,
    action: InterveneKind,
) {
    let Some(rs) = state.active_run.as_mut() else {
        return;
    };
    if rs.composer_sending
        || !rs
            .detail
            .as_ref()
            .is_some_and(|d| d.run.id == run_id && d.run.can.intervene.allowed)
    {
        return;
    }
    rs.composer_sending = true;
    rs.composer_error = None;

    state.send(AppCommand::Intervene {
        run_id: run_id.to_owned(),
        attempt_id: attempt_id.to_owned(),
        target: Some(target),
        action,
        review_request: None,
    });
}

/// The keys that a message field takes.
pub(crate) fn message_keys(theme: &UsineTheme) -> El {
    let enter = Chord::new(ChordKey::Enter);
    row()
        .gap(12.0)
        .center_y()
        .flex_wrap()
        .child(key_legend(&[enter], "Send", theme))
        .child(key_legend(
            &[enter.with(ChordMod::Shift)],
            "New line",
            theme,
        ))
}
