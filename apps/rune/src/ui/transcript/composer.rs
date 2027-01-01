//! The box that messages the agent of a run, on its page and in the drawer. One button pauses the
//! session, lets it go on, or sends the message. `usine_rune_core::transcript::control` says which.

use rune::{Chord, ChordKey, ChordMod, El, Tx, col, row};
use rune_kit::{Button, ButtonVariant, ControlSize, TextArea};
use usine_rune_core::api::types::{AgentSessionView, InterventionTarget};
use usine_rune_core::commands::{AppCommand, InterveneKind};
use usine_rune_core::transcript::{ReaderDocument, SessionStatus, TranscriptSession};

use crate::commands::{CommandId, ids, page};
use crate::state::{AppState, CancelQuestion, OutlineSelection, RunState};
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
    let busy = run_state.composer_busy();
    let draft_empty = run_state.composer_input.text.trim().is_empty();
    let action = Action::of(session.waits(), draft_empty);
    let name = match session.session.agent() {
        "" => "the agent",
        agent => agent,
    };

    let run_id = run.id.clone();
    let attempt_id = session.attempt_id.clone();
    let target = intervention_target_for(session);
    let resume = session.resume();
    let run_action = move |action: Action| {
        let (run_id, attempt_id, target) = (run_id.clone(), attempt_id.clone(), target.clone());
        let resume = resume.clone();
        move |s: &mut AppState, tx: &mut Tx| {
            let Some(run) = s
                .active_run
                .as_mut()
                .filter(|run| !is_repeat(run, action, tx))
            else {
                return;
            };
            let kind = match action {
                Action::Pause => InterveneKind::Interrupt,
                Action::Resume => resume.clone(),
                // The message places a Hold. Without one, an agent that only answers it ends the
                // session, and the run goes on or fails with that answer.
                Action::Send | Action::SendAndResume => {
                    InterveneKind::OperatorMessage(run.composer_input.text.trim().to_owned())
                }
            };
            run.composer_used_at = Some(tx.clock());
            dispatch(s, &run_id, &attempt_id, target.clone(), kind);
        }
    };
    // The key pauses and resumes also while the button sends.
    let toggle = Action::of(session.waits(), true);
    for offered in [Some(toggle), action.sends().then_some(action)]
        .into_iter()
        .flatten()
    {
        if busy {
            page::held(offered.command());
        } else {
            // The palette has no box beside the words, so they name the agent.
            let title = if offered.sends() {
                offered.label().to_owned()
            } else {
                format!("{} {name}", offered.label())
            };
            page::command(offered.command(), title, run_action(offered));
        }
    }
    let press = page::press(action.command(), run_action(action));
    let button = with_shortcut_help(
        action_button(action, busy, theme, press.clone()),
        action.chord(state),
    );

    let input = TextArea::new(&run_state.composer_input)
        .placeholder(format!("Message {name}"))
        .width(None)
        .auto_grow(2, 6)
        .read_only(run_state.composer_sending)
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
            .child(input)
            .children(
                run_state
                    .composer_error
                    .as_ref()
                    .map(|error| inline_error_el(error, theme)),
            ),
    )
}

/// Whether a press on the button is the second one of a double click, or a held key. Each action puts
/// another one in its place, so that press would undo the first.
fn is_repeat(run: &RunState, action: Action, tx: &Tx) -> bool {
    let recent = |at| tx.clock() - at < CancelQuestion::DOUBLE_CLICK;
    !action.sends() && (tx.key_repeat() || run.composer_used_at.is_some_and(recent))
}

/// While the agent works, the action is a round icon, as in a conversation. A session that waits
/// for the operator says so in words.
fn action_button(
    action: Action,
    busy: bool,
    theme: &UsineTheme,
    press: impl Fn(&mut AppState, &mut Tx) + Clone + 'static,
) -> El {
    let (key, glyph, tone) = match action {
        Action::Pause => (
            "session-composer-pause",
            &icons::PAUSE,
            RoundActionTone::Neutral,
        ),
        Action::Send => (
            "session-composer-send",
            &icons::ARROW_UP,
            RoundActionTone::Primary,
        ),
        Action::Resume | Action::SendAndResume => {
            let (key, glyph) = if action == Action::Resume {
                ("session-composer-resume", &icons::PLAY)
            } else {
                ("session-composer-send", &icons::ARROW_UP)
            };
            return Button::new(action.label())
                .icon(glyph)
                .variant(ButtonVariant::Contrast)
                .control_size(ControlSize::Large)
                .help(action.label())
                .disabled(busy)
                .on_press(press)
                .build(&theme.kit)
                .key(key);
        }
    };
    round_action_button(key, glyph, action.label(), tone, busy, theme, press)
}

fn dispatch(
    state: &mut AppState,
    run_id: &str,
    attempt_id: &str,
    target: InterventionTarget,
    action: InterveneKind,
) {
    let Some(rs) = state.active_run.as_mut() else {
        return;
    };
    if rs.composer_busy()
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

#[cfg(test)]
mod tests;
