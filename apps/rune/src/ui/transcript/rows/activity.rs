use super::*;
use crate::theme::tone_border;
use crate::ui::components::{ProgressBar, panel_card};

/// Renders the live activity footer bar for an active chapter: running `ToolActivity` label or
/// `"Working…"` / `"Attempt starting"`, connectivity warnings, and `PoolMeter` rate-limit bars.
/// Pre-binds the live clocks used by [`current_activity_el`] before `virtual_rows` runs so
/// `live_clocks.end_frame()` preserves them even before lazy row callbacks execute.
pub fn prebind_current_activity_clocks(chapter: &Chapter, state: &AppState) {
    let active_session = select_active_live_session(&chapter.sessions);
    let running_tool = find_running_tool_in_chapter(chapter);
    let since_iso = if let Some(session) = active_session {
        if session.waits() || session.idle {
            None
        } else if let Some(tool) = running_tool {
            tool.start
                .as_ref()
                .map(|s| s.received_at.as_str())
                .or(Some(tool.received_at.as_str()))
        } else {
            Some(session.received_at.as_str())
        }
    } else {
        chapter.started_at.as_deref()
    };
    if let Some(since) = since_iso {
        let _ = state.live_clocks.bind(
            format!("activity-elapsed-{}", chapter.attempt_id),
            since,
            LiveClockKind::ToolElapsed,
            state.deterministic_now_ms,
        );
    }
    if let Some(at) = chapter.last_activity_at.as_deref() {
        let _ = state.live_clocks.bind(
            format!("activity-last-{}", chapter.attempt_id),
            at,
            LiveClockKind::LastActivityPrefix,
            state.deterministic_now_ms,
        );
    }
    for (idx, signal) in chapter.connectivity.iter().enumerate() {
        let since = match signal {
            ConnectivitySignal::WorkerSilent {
                last_answered_at, ..
            } => last_answered_at.as_str(),
            ConnectivitySignal::ProviderRetrying { since, .. } => since.as_str(),
        };
        let _ = state.live_clocks.bind(
            format!("activity-conn-{}-{idx}", chapter.attempt_id),
            since,
            LiveClockKind::ToolElapsed,
            state.deterministic_now_ms,
        );
    }
}

pub fn current_activity_el(chapter: &Chapter, state: &AppState, theme: &UsineTheme) -> El {
    let active_session = select_active_live_session(&chapter.sessions);
    let running_tool = find_running_tool_in_chapter(chapter);

    let (speaker_name, activity_label, detail_subject, since_iso) =
        if let Some(session) = active_session {
            let name = session_display_name(session);
            if session.waits() || session.idle {
                let command = running_tool.map(|tool| tool.present().subject);
                let command = command.filter(|subject| !subject.is_empty());
                (Some(name), session.activity_label.clone(), command, None)
            } else if let Some(tool) = running_tool {
                let pres = tool.present();
                let label = call_activity_label(&pres);
                let subj = (!pres.subject.is_empty()).then_some(pres.subject);
                let since = tool
                    .start
                    .as_ref()
                    .map(|s| s.received_at.as_str())
                    .or(Some(tool.received_at.as_str()));
                (Some(name), label, subj, since)
            } else {
                let label = if session.activity_label.is_empty() {
                    "Thinking…".to_owned()
                } else {
                    format!("{}…", session.activity_label)
                };
                (Some(name), label, None, Some(session.received_at.as_str()))
            }
        } else {
            (
                None,
                "Attempt starting…".to_owned(),
                None,
                chapter.started_at.as_deref(),
            )
        };

    let waits = active_session.is_some_and(TranscriptSession::waits);
    let (mark, tone) = if waits && running_tool.is_none() {
        let tone = theme.colors.needs_you;
        (icon(&icons::PAUSE, 12.0).color(tone).a11y_hidden(), tone)
    } else {
        (usine_mark_running_el(12.0, theme), theme.colors.run_active)
    };
    let mut stack = panel_card(col(), theme)
        .key(format!("current-activity-{}", chapter.attempt_id))
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(6.0)
        .border(1.0, tone_border(tone));

    let mut primary_row = row().w_full().gap(8.0).center_y().justify_between().child(
        row()
            .gap(6.0)
            .center_y()
            .grow(1.0)
            .shrink()
            .min_w(0.0)
            .child(mark)
            .children(speaker_name.map(|name| {
                text(name)
                    .font(theme.kit.ty.small_medium)
                    .color(theme.colors.text)
            }))
            .child(
                text(activity_label)
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted)
                    .truncate()
                    .shrink(),
            ),
    );

    if let Some(since) = since_iso {
        let handle = state.live_clocks.bind(
            format!("activity-elapsed-{}", chapter.attempt_id),
            since,
            LiveClockKind::ToolElapsed,
            state.deterministic_now_ms,
        );
        primary_row = primary_row.child(
            handle
                .el()
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.detail_ink)
                .help(format!("Since {}", full_time_label(since))),
        );
    }
    stack = stack.child(primary_row);

    if let Some(subject) = detail_subject {
        stack = stack.child(
            text(subject)
                .pl(20.0)
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .truncate()
                .w_full(),
        );
    }

    if let Some(at) = chapter.last_activity_at.as_deref() {
        let handle = state.live_clocks.bind(
            format!("activity-last-{}", chapter.attempt_id),
            at,
            LiveClockKind::LastActivityPrefix,
            state.deterministic_now_ms,
        );
        stack = stack.child(
            handle
                .el()
                .pl(20.0)
                .font(theme.kit.ty.small)
                .color(theme.detail_ink)
                .help(full_time_label(at)),
        );
    }

    for (idx, signal) in chapter.connectivity.iter().enumerate() {
        stack = stack.child(connectivity_signal_el(
            &chapter.attempt_id,
            idx,
            signal,
            state,
            theme,
        ));
    }

    if !chapter.meters.is_empty() {
        let mut meters_col = col()
            .w_full()
            .pt(6.0)
            .gap(6.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        for meter in &chapter.meters {
            meters_col = meters_col.child(pool_meter_bar_el(meter, state, theme));
        }
        stack = stack.child(meters_col);
    }

    stack
}

pub(super) fn select_active_live_session(
    sessions: &[TranscriptSession],
) -> Option<&TranscriptSession> {
    let live: Vec<&TranscriptSession> = sessions
        .iter()
        .filter(|s| s.status == SessionStatus::Live)
        .collect();
    if let Some(child) = live
        .iter()
        .copied()
        .filter(|s| s.session.is_child())
        .max_by_key(|s| s.latest_sequence)
    {
        return Some(child);
    }
    live.into_iter().find(|s| s.session.is_parent())
}

pub(super) fn find_running_tool_in_chapter(chapter: &Chapter) -> Option<&ToolCallEntry> {
    for row in chapter.rows.iter().rev() {
        match row {
            ChapterRow::Burst { tools, .. } => {
                if let Some(t) = tools.iter().rev().find(|t| t.state.is_running()) {
                    return Some(t);
                }
            }
            ChapterRow::Delegation { tool, .. } if tool.state.is_running() => {
                return Some(tool);
            }
            _ => {}
        }
    }
    None
}

pub(super) fn connectivity_signal_el(
    attempt_id: &str,
    idx: usize,
    signal: &ConnectivitySignal,
    state: &AppState,
    theme: &UsineTheme,
) -> El {
    let (headline, since, detail) = match signal {
        ConnectivitySignal::WorkerSilent {
            worker,
            last_answered_at,
        } => (
            format!("{worker} silent since {}", clock_label(last_answered_at)),
            last_answered_at.as_str(),
            None,
        ),
        ConnectivitySignal::ProviderRetrying {
            agent,
            message,
            retries,
            since,
            ..
        } => (
            format!(
                "{agent}: provider unreachable, {} since {}",
                retries_label(*retries),
                clock_label(since)
            ),
            since.as_str(),
            (!message.is_empty()).then_some(message.as_str()),
        ),
    };

    let elapsed_handle = state.live_clocks.bind(
        format!("activity-conn-{attempt_id}-{idx}"),
        since,
        LiveClockKind::ToolElapsed,
        state.deterministic_now_ms,
    );

    let mut block = col().w_full().pl(20.0).gap(2.0).child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .justify_between()
            .child(
                text(headline)
                    .font(theme.kit.ty.small)
                    .color(theme.ink(theme.colors.warning))
                    .wrap()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0),
            )
            .child(
                elapsed_handle
                    .el()
                    .align(Align::End)
                    .font(theme.mono_sm())
                    .color(theme.detail_ink)
                    .help(format!("Since {}", full_time_label(since))),
            ),
    );

    if let Some(msg) = detail {
        block = block.child(
            text(msg.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .truncate()
                .w_full(),
        );
    }

    block
}

/// Renders a rate-limit progress meter for a billing pool using sRGB `.alpha(...)` fills.
pub fn pool_meter_bar_el(meter: &PoolMeter, state: &AppState, theme: &UsineTheme) -> El {
    let label = state.capabilities.pool_label(&meter.pool);
    let mut stack = col().w_full().gap(4.0).child(
        text(label.to_owned())
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_secondary),
    );

    for window in &meter.windows {
        stack = stack.child(rate_limit_window_el(window, theme));
    }
    stack
}

pub(super) fn rate_limit_window_el(window: &RateLimitWindowView, theme: &UsineTheme) -> El {
    let pct = if window.used_percent.is_finite() {
        window.used_percent.clamp(0.0, 100.0)
    } else {
        0.0
    };
    let bar_color = if pct >= 90.0 {
        theme.colors.run_failed
    } else if pct >= 75.0 {
        theme.colors.warning
    } else {
        theme.colors.run_active
    };

    let mut desc = format!("{}%", pct.round() as u64);
    if let Some(mins) = window.window_duration_minutes {
        desc.push_str(&format!(" of {}", window_duration_label(mins)));
    } else {
        desc.push_str(" used");
    }
    if let Some(resets) = window.resets_at.as_deref() {
        desc.push_str(&format!(", resets {}", day_time_label(resets)));
    }

    row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(
            ProgressBar::new("Rate limit", Some((pct / 100.0) as f32))
                .value(desc.clone())
                .tone(bar_color)
                .build(theme)
                .w(120.0)
                .shrink_by(0.0),
        )
        .child(
            text(desc)
                .font(theme.mono_sm())
                .color(theme.colors.text_muted)
                .truncate()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        )
}

pub(super) fn window_duration_label(minutes: f64) -> String {
    let mins = if minutes.is_finite() {
        minutes.round().max(1.0) as u64
    } else {
        1
    };
    if mins < 60 {
        format!("{mins}m window")
    } else if mins.is_multiple_of(60 * 24) {
        let days = mins / (60 * 24);
        if days == 1 {
            "1d window".to_owned()
        } else {
            format!("{days}d window")
        }
    } else {
        let hours = mins / 60;
        format!("{hours}h window")
    }
}
