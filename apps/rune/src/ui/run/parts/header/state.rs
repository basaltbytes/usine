//! The state of a run in one word, with its mark and the time of the newest attempt.

use chrono::DateTime;
use rune::{Color, El, el, icon, row, text};
use usine_rune_core::api::types::{AttemptView, RunDetailView};
use usine_rune_core::transcript::elapsed_ms_label;

use super::super::state_line::{held_by_paused_loop, reconnection_line};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::usine_mark_working_el;

enum Mark {
    /// Animated while an agent works, or while the app waits for a machine to answer.
    Working(Color),
    Failed,
    Succeeded,
    Dot(Color),
}

pub(super) struct StateWord {
    pub(super) word: String,
    mark: Mark,
}

impl StateWord {
    pub(super) fn of(detail: &RunDetailView, state: &AppState) -> Self {
        let colors = &state.theme.colors;
        let run = &detail.run;
        let is = |word: &str, mark| Self {
            word: word.to_owned(),
            mark,
        };
        let queued = || is("Queued", Mark::Dot(colors.run_active));
        match run.state.as_str() {
            "AwaitingCi" => {
                return is("Waiting for CI", Mark::Dot(colors.run_waiting));
            }
            "HandedOff" => return is("Handed off", Mark::Dot(colors.text_muted)),
            _ => {}
        }
        if detail.unconfirmed_stop.is_some() {
            return is("Stopping", Mark::Working(colors.text_muted));
        }
        if run.upgrade_wait.is_some() {
            return queued();
        }
        if held_by_paused_loop(run) {
            return is("Paused", Mark::Dot(colors.run_canceled));
        }
        if run.machine_wait.is_some() {
            return queued();
        }
        let reconnects = reconnection_line(run.reconnection.as_ref(), state).is_some();
        if run.reconnecting.is_some() || reconnects {
            return is("Reconnecting", Mark::Working(colors.text_muted));
        }
        if run.provider_retry.is_some() {
            return queued();
        }
        match run.state.as_str() {
            "Pending" => is("Pending", Mark::Dot(colors.run_active)),
            "Queued" => queued(),
            "Waiting" => is("Waiting for approval", Mark::Dot(colors.run_waiting)),
            "Running" => is("Running", Mark::Working(colors.run_active)),
            "Succeeded" => is("Succeeded", Mark::Succeeded),
            "Failed" => is("Failed", Mark::Failed),
            "Canceled" => is("Canceled", Mark::Dot(colors.run_canceled)),
            _ => is(&run.state.label_text(), Mark::Dot(colors.text_muted)),
        }
    }

    pub(super) fn mark_el(&self, theme: &UsineTheme) -> El {
        let mark = match self.mark {
            Mark::Working(ink) => usine_mark_working_el(14.0, ink, theme),
            Mark::Failed => icon(&icons::CLOSE, 14.0).color(theme.colors.run_failed),
            Mark::Succeeded => icon(&icons::CHECK, 14.0).color(theme.colors.run_succeeded),
            Mark::Dot(color) => el().size(8.0, 8.0).radius(999.0).fill(color),
        };
        row()
            .size(16.0, 16.0)
            .center()
            .shrink_by(0.0)
            .a11y_hidden()
            .child(mark)
    }
}

/// How long the newest attempt has run, ticking while it does, and what that says now.
pub(super) fn attempt_time(
    attempt: &AttemptView,
    key: String,
    state: &AppState,
) -> Option<(El, String)> {
    if attempt.outcome.is_none() && attempt.ended_at.is_none() {
        let now = state.deterministic_now_ms;
        let clock = state
            .live_clocks
            .bind_elapsed(key, &attempt.started_at, 0, "", now);
        return Some((clock.el(), clock.label()));
    }
    let at = |iso: &str| DateTime::parse_from_rfc3339(iso).ok();
    let took = at(attempt.ended_at.as_deref()?)? - at(&attempt.started_at)?;
    let label = elapsed_ms_label(took.num_milliseconds());
    Some((text(label.clone()), label))
}
