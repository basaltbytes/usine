//! The box that messages the agent of a run, on its page and in the drawer. A message never holds
//! the session: the agent reads it after its current step and goes on. One button pauses the
//! session, resumes it, or sends the message.

use rune::{Chord, ChordKey, ChordMod, El, Tx, col, row};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::{AgentSessionView, InterventionTarget};
use usine_rune_core::commands::{AppCommand, InterveneKind};
use usine_rune_core::transcript::{ReaderDocument, SessionStatus, TranscriptSession};

use crate::commands::{CommandId, ids, page};
use crate::state::{AppState, OutlineSelection, RunState};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{key_legend, with_shortcut_help};
use crate::ui::conversations::composer::{RoundActionTone, round_action_button};
use crate::ui::run::parts::inline_error_el;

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

/// What **Resume** sends. The server has no action that only ends a pause: a message does.
const CONTINUE: &str = "Continue the task.";

/// The one action at the end of the box. Each face takes the place of the one before.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Pause,
    Resume,
    Send,
    SendAndResume,
}

impl Action {
    fn of(waits: bool, draft_empty: bool) -> Self {
        match (waits, draft_empty) {
            (false, true) => Self::Pause,
            (true, true) => Self::Resume,
            (false, false) => Self::Send,
            (true, false) => Self::SendAndResume,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Pause => "Pause",
            Self::Resume => "Resume",
            Self::Send => "Send",
            Self::SendAndResume => "Send and resume",
        }
    }

    fn command(self) -> CommandId {
        match self {
            Self::Pause => ids::SESSION_PAUSE,
            Self::Resume => ids::SESSION_RESUME,
            Self::Send | Self::SendAndResume => ids::SESSION_SEND,
        }
    }

    fn sends(self) -> bool {
        matches!(self, Self::Send | Self::SendAndResume)
    }

    fn chord(self, state: &AppState) -> Option<Chord> {
        if self.sends() {
            Some(Chord::new(ChordKey::Enter))
        } else {
            state.chord(self.command())
        }
    }
}

/// Builds the box that messages the selected live session, with one action at its end.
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
    let sending = run_state.composer_sending;
    let draft_empty = run_state.composer_input.text.trim().is_empty();
    let action = Action::of(session.waits(), draft_empty);
    let name = match session.session.agent() {
        "" => "the agent",
        agent => agent,
    };

    let run_id = run.id.clone();
    let attempt_id = session.attempt_id.clone();
    let target = intervention_target_for(session);
    let run_action = move |action: Action| {
        let (run_id, attempt_id, target) = (run_id.clone(), attempt_id.clone(), target.clone());
        move |s: &mut AppState, _: &mut Tx| {
            let kind = match action {
                Action::Pause => InterveneKind::Interrupt,
                Action::Resume => InterveneKind::Steer(CONTINUE.to_owned()),
                Action::Send | Action::SendAndResume => {
                    let Some(run) = &s.active_run else {
                        return;
                    };
                    InterveneKind::Steer(run.composer_input.text.trim().to_owned())
                }
            };
            dispatch_control_action(s, &run_id, &attempt_id, target.clone(), kind);
        }
    };
    // The key pauses and resumes also while the button sends.
    let toggle = Action::of(session.waits(), true);
    for offered in [Some(toggle), action.sends().then_some(action)]
        .into_iter()
        .flatten()
    {
        if sending {
            page::held(offered.command());
        } else {
            page::command(offered.command(), offered.label(), run_action(offered));
        }
    }
    // Alternative: the state and its one control stay above the box, and the box only sends.
    let send = if session.waits() {
        Action::SendAndResume
    } else {
        Action::Send
    };
    let press = page::press(send.command(), run_action(send));
    let button = with_shortcut_help(
        round_action_button(
            "session-composer-send",
            &icons::ARROW_UP,
            send.label(),
            RoundActionTone::Primary,
            sending || draft_empty,
            theme,
            press.clone(),
        ),
        send.chord(state),
    );
    let (glyph, variant) = if session.waits() {
        (&icons::PLAY, ButtonVariant::Contrast)
    } else {
        (&icons::PAUSE, ButtonVariant::Neutral)
    };
    let (mark, ink) = if session.waits() {
        (
            crate::ui::components::tone_dot(theme.colors.needs_you),
            theme.ink(theme.colors.needs_you),
        )
    } else {
        (
            crate::ui::components::usine_mark_running_el(12.0, theme),
            theme.colors.text_muted,
        )
    };
    let status = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(mark)
        .child(
            rune::text(format!("{name} · {}", session.activity_label))
                .font(theme.kit.ty.small)
                .color(ink)
                .grow(1.0),
        )
        .child(with_shortcut_help(
            Button::new(toggle.label())
                .icon(glyph)
                .variant(variant)
                .control_size(ControlSize::Regular)
                .help(toggle.label())
                .disabled(sending)
                .on_press(page::press(toggle.command(), run_action(toggle)))
                .build(&theme.kit)
                .key("session-composer-toggle"),
            toggle.chord(state),
        ));

    let input = TextArea::new(&run_state.composer_input)
        .placeholder(format!("Message {name}"))
        .width(None)
        .auto_grow(2, 6)
        .read_only(sending)
        .on_edit_opt(|s: &mut AppState| s.active_run.as_mut().map(|r| &mut r.composer_input))
        .on_change(|s: &mut AppState, _| {
            if let Some(rs) = s.active_run.as_mut() {
                rs.composer_error = None;
            }
        })
        .on_submit(move |s: &mut AppState, tx: &mut Tx| {
            if action.sends() {
                press(s, tx);
            }
        })
        .trailing(button)
        .build(&theme.kit)
        .key("session-composer-input");

    Some(
        col()
            .key("session-composer")
            .w_full()
            .gap(8.0)
            .child(status)
            .child(input)
            .children(
                run_state
                    .composer_error
                    .as_ref()
                    .map(|error| inline_error_el(error, theme)),
            ),
    )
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
