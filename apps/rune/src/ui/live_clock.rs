//! Single-threaded zero-rebuild live clock store powered by Rune's `LiveText` + `AppSpec::poll`
//! + keyed `WakeKey` timers.
//!
//! Clocks registered during `view()` tick in place via `LiveText::set(...)` without returning
//! `true` from `poll`, so 1-second running timers trigger zero full view rebuilds. Only a clock that
//! outgrows its element, such as one that passes 100 hours, has the view built again.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rune::{El, LiveText, Tx, WakeKey, text};
use rune_kit::{ToastEffect, ToastEvent};
use usine_rune_core::transcript::{age_ms_label, elapsed_ms_label};

use crate::state::{AppState, ago_label, duration_label_web};

/// Keyed Rune timer token dedicated to live relative/elapsed clocks.
pub const LIVE_CLOCK_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_434C);
/// Keyed Rune timer token dedicated to [`rune_kit::ToastStack`] auto-dismissal.
pub const TOAST_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_5453);
/// Keyed Rune timer token for the text of the open comment box, which waits to be saved.
const COMMENT_WAKE: WakeKey = WakeKey::new(0x5553_494E_455F_434D);

/// Wake interval for an age in hours or days.
pub const AGE_CADENCE: Duration = Duration::from_secs(15 * 60);

/// Formatting style and update cadence for a live ticking clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LiveClockKind {
    /// 1s cadence: `duration_label_web` (`25s`, `2 min`, `1 h 4 min`), optionally with a base
    /// duration offset and prefix/suffix (e.g. `at least 2 min` or `4 min*`).
    RunDuration,
    /// 1s cadence: `elapsed_ms_label` (`40s`, `22m`, `1h 4m`), optionally with a base duration.
    RunElapsed,
    /// 1s cadence: compact `elapsed_since_label` (`14s`, `3m 12s`, `2h 5m`).
    ToolElapsed,
    /// 1s cadence: `just now`, `14s ago`, `2m ago`, `1h ago`, `3d ago`.
    AgoSeconds,
    /// 1s cadence: `Last activity just now`, `Last activity 14s ago`, `Last activity 2m ago`.
    LastActivityPrefix,
    /// 15s cadence: `just now` (<1 min), `2m ago`, `1h ago`, `3d ago`, or `YYYY-MM-DD`.
    OverviewAgo,
    /// 15s cadence: `Checked just now`, `Checked 12s ago`, `Checked 1m ago`.
    CheckedPrefix,
    /// 30s cadence: `now`, `12m`, `3h`, `2d`.
    Age,
}

impl LiveClockKind {
    /// Default wake interval for this clock kind.
    pub const fn cadence(self) -> Duration {
        match self {
            Self::RunDuration
            | Self::RunElapsed
            | Self::ToolElapsed
            | Self::AgoSeconds
            | Self::LastActivityPrefix => Duration::from_secs(1),
            Self::OverviewAgo | Self::CheckedPrefix => Duration::from_secs(15),
            Self::Age => Duration::from_secs(30),
        }
    }

    /// The text whose width a clock of this kind takes at least, so that it seldom changes size.
    const fn placeholder(self) -> &'static str {
        match self {
            Self::RunDuration => "10 h 59 min",
            // Another fact follows it on the line, so it takes no more room than it needs.
            Self::RunElapsed => "",
            Self::ToolElapsed => "59m 59s",
            Self::AgoSeconds => "999d ago",
            Self::LastActivityPrefix => "Last activity 999d ago",
            Self::OverviewAgo => "2026-12-08",
            Self::CheckedPrefix => "Checked 999d ago",
            Self::Age => "999d",
        }
    }

    /// Formats `elapsed_ms` (from `since_ms` to `now_ms`) according to this clock kind.
    pub fn format_elapsed(
        self,
        elapsed_ms: i64,
        base_ms: u64,
        prefix: &str,
        suffix: &str,
        fallback_date: &str,
    ) -> String {
        let clamped_ms = elapsed_ms.max(0) as u64;
        let secs = clamped_ms / 1_000;
        match self {
            Self::RunDuration => {
                let total_ms = base_ms.saturating_add(clamped_ms);
                let body = duration_label_web(total_ms);
                format!("{prefix}{body}{suffix}")
            }
            Self::RunElapsed => {
                let body = elapsed_ms_label(elapsed_ms.max(0).saturating_add_unsigned(base_ms));
                format!("{prefix}{body}{suffix}")
            }
            Self::ToolElapsed => format_tool_elapsed_secs(secs),
            Self::AgoSeconds => format_ago_seconds(secs),
            Self::LastActivityPrefix => format!("Last activity {}", format_ago_seconds(secs)),
            Self::OverviewAgo => ago_label(elapsed_ms / 1_000, fallback_date),
            Self::CheckedPrefix => format_checked_prefix(secs),
            Self::Age => age_ms_label(elapsed_ms),
        }
    }
}

/// A clock bound for the current view.
#[derive(Clone, Debug)]
pub struct LiveClock {
    text: LiveText,
    reserved: String,
}

impl LiveClock {
    /// The text element of the clock. It keeps its width while the clock ticks: `El::live_text`
    /// cuts what doesn't fit, so the box is as wide as the longest text of the clock so far.
    #[track_caller]
    pub fn el(&self) -> El {
        text(self.reserved.clone()).live_text(&self.text)
    }

    /// The text element of the clock, as wide as what it shows. When that changes, the window places
    /// what is beside it again without a call to `view`.
    #[track_caller]
    pub fn fitted_el(&self) -> El {
        text(self.label())
            .live_text_reflow(&self.text)
            .instant_changes()
    }

    /// What the clock shows now.
    pub fn label(&self) -> String {
        self.text.get().to_string()
    }
}

fn format_tool_elapsed_secs(seconds: u64) -> String {
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return format!("{minutes}m {}s", seconds % 60);
    }
    format!("{}h {}m", minutes / 60, minutes % 60)
}

fn format_ago_seconds(seconds: u64) -> String {
    if seconds < 5 {
        return "just now".to_owned();
    }
    if seconds < 60 {
        return format!("{seconds}s ago");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return format!("{minutes}m ago");
    }
    let hours = minutes / 60;
    if hours < 24 {
        return format!("{hours}h ago");
    }
    format!("{}d ago", hours / 24)
}

fn format_checked_prefix(secs: u64) -> String {
    if secs < 5 {
        "Checked just now".to_owned()
    } else if secs < 60 {
        format!("Checked {secs}s ago")
    } else if secs < 3_600 {
        format!("Checked {}m ago", secs / 60)
    } else if secs < 86_400 {
        format!("Checked {}h ago", secs / 3_600)
    } else {
        format!("Checked {}d ago", secs / 86_400)
    }
}

#[derive(Clone, Debug)]
struct ClockEntry {
    handle: LiveText,
    /// The text whose width the element of the clock takes.
    reserved: String,
    since_ms: Option<i64>,
    fallback_date: String,
    kind: LiveClockKind,
    base_ms: u64,
    prefix: &'static str,
    suffix: &'static str,
    cadence_override: Option<Duration>,
    seen: bool,
}

impl ClockEntry {
    fn clock(&self) -> LiveClock {
        LiveClock {
            text: self.handle.clone(),
            reserved: self.reserved.clone(),
        }
    }

    /// Widens the clock when `shown` doesn't fit its element. Returns whether it did.
    fn fit(&mut self, shown: &str) -> bool {
        let outgrown = shown.chars().count() > self.reserved.chars().count();
        if outgrown {
            self.reserved = match self.kind {
                // Minutes follow the seconds, and an `m` is wider than an `s`.
                LiveClockKind::RunElapsed => shown.replace('s', "m"),
                _ => shown.to_owned(),
            };
        }
        outgrown
    }

    /// Whether an element still shows the clock. Each one has a copy of the handle.
    fn is_held(&self) -> bool {
        Arc::strong_count(&self.handle.source) > 1
    }

    fn cadence(&self) -> Option<Duration> {
        self.since_ms?;
        Some(self.cadence_override.unwrap_or_else(|| self.kind.cadence()))
    }

    fn cadence_at(&self, now_ms: i64) -> Option<Duration> {
        let since_ms = self.since_ms?;
        if let Some(override_cadence) = self.cadence_override {
            return Some(override_cadence);
        }
        // These show whole minutes past 60s, so relax 1s ticks to 15s.
        if matches!(
            self.kind,
            LiveClockKind::RunDuration | LiveClockKind::RunElapsed
        ) {
            let elapsed_ms = now_ms.saturating_sub(since_ms).max(0) as u64;
            if self.base_ms.saturating_add(elapsed_ms) >= 60_000 {
                return Some(Duration::from_secs(15));
            }
        }
        Some(self.kind.cadence())
    }

    fn format_at(&self, now_ms: i64) -> Option<String> {
        let since_ms = self.since_ms?;
        Some(self.kind.format_elapsed(
            now_ms.saturating_sub(since_ms),
            self.base_ms,
            self.prefix,
            self.suffix,
            &self.fallback_date,
        ))
    }

    /// Shows the time `now_ms`. Returns whether the text changed, and whether the element of the
    /// clock is too narrow for it.
    fn tick(&mut self, now_ms: i64) -> (bool, bool) {
        let Some(next) = self.format_at(now_ms) else {
            return (false, false);
        };
        if self.handle.get().as_ref() == next.as_str() {
            return (false, false);
        }
        let outgrown = self.fit(&next);
        (self.handle.set(next), outgrown)
    }
}

#[derive(Default, Debug)]
struct LiveClockInner {
    entries: HashMap<String, ClockEntry>,
    view_generation: u64,
    hint_armed_at_view_gen: Option<u64>,
    width_revision: u64,
}

/// UI-thread store of active `LiveText` handles refreshed out-of-band by `poll_live_timers`.
#[derive(Default, Debug)]
pub struct LiveClockStore {
    inner: RefCell<LiveClockInner>,
}

impl LiveClockStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks every tracked handle unseen at the start of a `view()` pass.
    pub fn begin_frame(&self) {
        let mut inner = self.inner.borrow_mut();
        for entry in inner.entries.values_mut() {
            entry.seen = false;
        }
    }

    /// Prunes handles that were not rendered during the current `view()` pass.
    pub fn end_frame(&self) {
        let mut inner = self.inner.borrow_mut();
        inner.entries.retain(|_, entry| entry.seen);
        inner.view_generation = inner.view_generation.wrapping_add(1);
    }

    /// Clears all tracked handles (e.g. when switching instance directories).
    pub fn clear(&self) {
        let mut inner = self.inner.borrow_mut();
        inner.entries.clear();
        inner.hint_armed_at_view_gen = None;
    }

    /// Changes when a clock needs a wider element. Memoized content that shows a clock is built
    /// again on it.
    pub fn width_revision(&self) -> u64 {
        self.inner.borrow().width_revision
    }

    /// Number of active live clock handles currently bound to the rendered tree.
    pub fn active_count(&self) -> usize {
        self.inner.borrow().entries.len()
    }

    /// Returns the tightest wake cadence across currently bound ticking handles.
    pub fn active_cadence(&self) -> Option<Duration> {
        self.inner
            .borrow()
            .entries
            .values()
            .filter_map(ClockEntry::cadence)
            .min()
    }

    /// Binds (or reuses) a clock ticking from `since_iso` with `kind`.
    pub fn bind(
        &self,
        key: impl Into<String>,
        since_iso: &str,
        kind: LiveClockKind,
        fallback_now_ms: Option<i64>,
    ) -> LiveClock {
        self.bind_full(key, since_iso, kind, 0, "", "", None, fallback_now_ms)
    }

    /// Binds (or reuses) a `LiveClockKind::Age` clock for the age of settled work: it
    /// ticks each minute during the first hour, then at [`AGE_CADENCE`].
    pub fn bind_age(
        &self,
        key: impl Into<String>,
        since_iso: &str,
        fallback_now_ms: Option<i64>,
    ) -> LiveClock {
        let now_ms = fallback_now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let recent = DateTime::parse_from_rfc3339(since_iso)
            .is_ok_and(|since| now_ms - since.timestamp_millis() < 3_600_000);
        let cadence = if recent {
            Duration::from_secs(60)
        } else {
            AGE_CADENCE
        };
        let kind = LiveClockKind::Age;
        self.bind_full(
            key,
            since_iso,
            kind,
            0,
            "",
            "",
            Some(cadence),
            fallback_now_ms,
        )
    }

    /// Binds (or reuses) a `LiveClockKind::RunDuration` clock with an accumulated `base_ms`
    /// offset, optional prefix/suffix (such as `"at least "` or `"*"`), and optional cadence
    /// override (e.g. `30s` on Tasks/TaskDetail).
    #[allow(clippy::too_many_arguments)]
    pub fn bind_duration(
        &self,
        key: impl Into<String>,
        since_iso: &str,
        base_ms: u64,
        prefix: &'static str,
        suffix: &'static str,
        cadence_override: Option<Duration>,
        fallback_now_ms: Option<i64>,
    ) -> LiveClock {
        self.bind_full(
            key,
            since_iso,
            LiveClockKind::RunDuration,
            base_ms,
            prefix,
            suffix,
            cadence_override,
            fallback_now_ms,
        )
    }

    /// Binds (or reuses) a [`LiveClockKind::RunElapsed`] clock that starts at `base_ms`, after
    /// `prefix`.
    pub fn bind_elapsed(
        &self,
        key: impl Into<String>,
        since_iso: &str,
        base_ms: u64,
        prefix: &'static str,
        fallback_now_ms: Option<i64>,
    ) -> LiveClock {
        let kind = LiveClockKind::RunElapsed;
        let now_ms = fallback_now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let elapsed = DateTime::parse_from_rfc3339(since_iso)
            .map_or(0, |since| (now_ms - since.timestamp_millis()).max(0));
        // From the first minute on it shows whole minutes.
        let minutes = base_ms.saturating_add(elapsed.unsigned_abs()) >= 60_000;
        self.bind_full(
            key,
            since_iso,
            kind,
            base_ms,
            prefix,
            "",
            minutes.then(|| Duration::from_secs(15)),
            fallback_now_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn bind_full(
        &self,
        key: impl Into<String>,
        since_iso: &str,
        kind: LiveClockKind,
        base_ms: u64,
        prefix: &'static str,
        suffix: &'static str,
        cadence_override: Option<Duration>,
        fallback_now_ms: Option<i64>,
    ) -> LiveClock {
        let parsed = DateTime::parse_from_rfc3339(since_iso).ok();
        let since_ms = parsed.map(|dt| dt.timestamp_millis());
        let fallback_date = parsed
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_default();
        let now_ms = fallback_now_ms.unwrap_or_else(|| Utc::now().timestamp_millis());
        let formatted = match since_ms {
            Some(ms) => kind.format_elapsed(
                now_ms.saturating_sub(ms),
                base_ms,
                prefix,
                suffix,
                &fallback_date,
            ),
            None => format!("{prefix}{since_iso}{suffix}"),
        };

        let key = key.into();
        let mut inner = self.inner.borrow_mut();
        let inner = &mut *inner;
        if let Some(entry) = inner.entries.get_mut(&key) {
            entry.since_ms = since_ms;
            entry.fallback_date = fallback_date;
            entry.kind = kind;
            entry.base_ms = base_ms;
            entry.prefix = prefix;
            entry.suffix = suffix;
            entry.cadence_override = cadence_override;
            entry.seen = true;
            if entry.fit(&formatted) {
                inner.width_revision += 1;
            }
            if entry.handle.get().as_ref() != formatted.as_str() {
                let _ = entry.handle.set(formatted);
            }
            return entry.clock();
        }

        let mut entry = ClockEntry {
            handle: LiveText::new(formatted.clone()),
            reserved: format!("{prefix}{}{suffix}", kind.placeholder()),
            since_ms,
            fallback_date,
            kind,
            base_ms,
            prefix,
            suffix,
            cadence_override,
            seen: true,
        };
        entry.fit(&formatted);
        let clock = entry.clock();
        inner.entries.insert(key, entry);
        clock
    }

    /// Updates all active handles for `now_ms`, calling `LiveText::set(...)` only when the
    /// formatted text changed, and returns `(updated_count, tightest_cadence)`.
    pub fn tick_at(&self, now_ms: i64) -> (usize, Option<Duration>) {
        let mut inner = self.inner.borrow_mut();
        let inner = &mut *inner;
        let mut updated = 0usize;
        let mut tightest: Option<Duration> = None;

        for entry in inner.entries.values_mut() {
            let (changed, outgrown) = entry.tick(now_ms);
            updated += usize::from(changed);
            inner.width_revision += u64::from(outgrown);
            if let Some(cadence) = entry.cadence_at(now_ms) {
                tightest = Some(match tightest {
                    Some(prev) => prev.min(cadence),
                    None => cadence,
                });
            }
        }
        (updated, tightest)
    }

    /// [`Self::tick_at`] for a store whose elements outlive a `view()` pass, such as those that a
    /// script keeps. Forgets the clocks that no element has any longer, and updates those whose key
    /// `is_shown` accepts. Returns their tightest cadence.
    pub fn tick_held(&self, now_ms: i64, is_shown: impl Fn(&str) -> bool) -> Option<Duration> {
        let mut inner = self.inner.borrow_mut();
        inner.entries.retain(|_, entry| entry.is_held());
        let entries = inner.entries.iter_mut();
        let shown = entries.filter(|(key, _)| is_shown(key));
        shown
            .filter_map(|(_, entry)| {
                entry.tick(now_ms);
                entry.cadence_at(now_ms)
            })
            .min()
    }

    /// Looks up the current string of a bound clock handle (used in unit tests).
    #[cfg(test)]
    pub fn current_text(&self, key: &str) -> Option<String> {
        self.inner
            .borrow()
            .entries
            .get(key)
            .map(|entry| entry.handle.get().to_string())
    }
}

/// Arms `LIVE_CLOCK_WAKE` when backend events or route transitions introduce live clocks before
/// the upcoming `view()` pass binds their `LiveText` handles.
pub fn arm_wake_if_needed(state: &AppState, tx: &mut Tx) {
    if state.deterministic_now_ms.is_some() {
        tx.cancel_wake(LIVE_CLOCK_WAKE);
        return;
    }
    let registered = state.live_clocks.active_cadence();
    let expected = state.expected_live_clock_cadence();
    let next = match (registered, expected) {
        (Some(reg), Some(exp)) => {
            if exp < reg {
                let mut inner = state.live_clocks.inner.borrow_mut();
                inner.hint_armed_at_view_gen = Some(inner.view_generation);
                Some(exp)
            } else {
                Some(reg)
            }
        }
        (Some(reg), None) => Some(reg),
        (None, Some(exp)) => {
            let mut inner = state.live_clocks.inner.borrow_mut();
            inner.hint_armed_at_view_gen = Some(inner.view_generation);
            Some(exp.min(Duration::from_secs(1)))
        }
        (None, None) => None,
    };
    if let Some(cadence) = next {
        tx.wake_after_key(LIVE_CLOCK_WAKE, cadence);
    }
}

/// Arms or cancels [`TOAST_WAKE`] based on [`AppState::toast_stack`]'s next due timer.
pub fn sync_toast_wake(state: &mut AppState, tx: &mut Tx) {
    state.toast_wake_dirty = false;
    if let Some(due) = state.toast_stack.next_due() {
        tx.wake_at_key(TOAST_WAKE, due);
    } else {
        tx.cancel_wake(TOAST_WAKE);
    }
}

fn poll_toast_timers(state: &mut AppState, now: f64, tx: &mut Tx) -> bool {
    state.anchor_unclocked_toasts(now);
    state.prune_toast_interaction_ids(now);

    if state.toast_stack.entries().is_empty() {
        state.toast_wake_dirty = false;
        tx.cancel_wake(TOAST_WAKE);
        return false;
    }

    let effects = state.toast_stack.step(ToastEvent::Tick { now });
    let changed = effects
        .into_iter()
        .any(|eff| matches!(eff, ToastEffect::Closed(_) | ToastEffect::Pulse(_)));
    if changed {
        state.prune_toast_interaction_ids(now);
    }
    sync_toast_wake(state, tx);
    changed
}

/// `AppSpec::poll` callback refreshing every active `LiveText` clock in place without triggering
/// a full `view()` rebuild unless a clock needs a wider element, remembering the macOS window frame
/// once, and advancing `ToastStack` timers and refresh deadlines. Returns whether the view must be
/// built again.
pub fn poll_live_timers(state: &mut AppState, now: f64, tx: &mut Tx) -> bool {
    state.last_clock = now;
    crate::ui::settings::editor::poll_draft(state, now, tx);
    let tabs_changed = state.poll_workspace(now, tx);
    if let Some(due) = state.poll_comments(now) {
        tx.wake_at_key(COMMENT_WAKE, due);
    }

    if !state.frame_remembered
        && !state.is_scene_fixture
        && state.deterministic_now_ms.is_none()
        && !cfg!(test)
        && !rune::is_headless()
        && rune_mac::remember_frame("usine-main")
    {
        state.frame_remembered = true;
    }

    state.note_focus(tx);
    let focus_moved = state.hints_follow_focus();
    let press_ended = state.poll_second_press(now, tx);
    let refresh_changed = state.poll_refresh(now, tx);
    // Scripts can show a toast, so the timers of the toasts come after them.
    let scripts_changed = state.poll_scripts(now, tx);
    let toast_changed = poll_toast_timers(state, now, tx);
    let image_decoded = state.poll_decodes();
    let card_changed = state.hover_cards.poll(now, tx);
    let feedback_changed = state.poll_copied(now, tx) || card_changed;
    let changed = focus_moved
        || press_ended
        || tabs_changed
        || refresh_changed
        || scripts_changed
        || image_decoded
        || feedback_changed;

    if state.deterministic_now_ms.is_some() {
        tx.cancel_wake(LIVE_CLOCK_WAKE);
        return toast_changed || changed;
    }

    let now_ms = Utc::now().timestamp_millis();
    let widths = state.live_clocks.width_revision();
    let (_, registered) = state.live_clocks.tick_at(now_ms);
    let outgrown = state.live_clocks.width_revision() != widths;
    let expected = state.expected_live_clock_cadence();

    let next_cadence = {
        let mut inner = state.live_clocks.inner.borrow_mut();
        let view_committed_after_hint = inner
            .hint_armed_at_view_gen
            .is_some_and(|g| inner.view_generation > g);

        match registered {
            Some(cadence) => {
                if view_committed_after_hint {
                    inner.hint_armed_at_view_gen = None;
                }
                if !view_committed_after_hint
                    && let Some(exp) = expected
                    && exp < cadence
                {
                    inner.hint_armed_at_view_gen = Some(inner.view_generation);
                    Some(exp)
                } else {
                    Some(cadence)
                }
            }
            None => {
                if !view_committed_after_hint && let Some(exp) = expected {
                    inner.hint_armed_at_view_gen = Some(inner.view_generation);
                    Some(exp.min(Duration::from_secs(1)))
                } else {
                    inner.hint_armed_at_view_gen = None;
                    None
                }
            }
        }
    };

    match next_cadence {
        Some(cadence) => tx.wake_after_key(LIVE_CLOCK_WAKE, cadence),
        None => tx.cancel_wake(LIVE_CLOCK_WAKE),
    }

    toast_changed || changed || outgrown
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn formats_every_live_clock_kind_accurately() {
        assert_eq!(
            LiveClockKind::RunDuration.format_elapsed(25_000, 0, "", "", ""),
            "25s"
        );
        assert_eq!(
            LiveClockKind::RunDuration.format_elapsed(120_000, 0, "", "", ""),
            "2 min"
        );
        assert_eq!(
            LiveClockKind::RunDuration.format_elapsed(3_840_000, 0, "", "", ""),
            "1 h 4 min"
        );
        assert_eq!(
            LiveClockKind::RunDuration.format_elapsed(30_000, 90_000, "at least ", "", ""),
            "at least 2 min"
        );
        assert_eq!(
            LiveClockKind::ToolElapsed.format_elapsed(14_000, 0, "", "", ""),
            "14s"
        );
        assert_eq!(
            LiveClockKind::ToolElapsed.format_elapsed(192_000, 0, "", "", ""),
            "3m 12s"
        );
        assert_eq!(
            LiveClockKind::ToolElapsed.format_elapsed(7_500_000, 0, "", "", ""),
            "2h 5m"
        );
        assert_eq!(
            LiveClockKind::AgoSeconds.format_elapsed(2_000, 0, "", "", ""),
            "just now"
        );
        assert_eq!(
            LiveClockKind::AgoSeconds.format_elapsed(14_000, 0, "", "", ""),
            "14s ago"
        );
        assert_eq!(
            LiveClockKind::AgoSeconds.format_elapsed(125_000, 0, "", "", ""),
            "2m ago"
        );
        assert_eq!(
            LiveClockKind::LastActivityPrefix.format_elapsed(2_000, 0, "", "", ""),
            "Last activity just now"
        );
        assert_eq!(
            LiveClockKind::LastActivityPrefix.format_elapsed(14_000, 0, "", "", ""),
            "Last activity 14s ago"
        );
        assert_eq!(
            LiveClockKind::OverviewAgo.format_elapsed(30_000, 0, "", "", "2026-12-08"),
            "just now"
        );
        assert_eq!(
            LiveClockKind::OverviewAgo.format_elapsed(120_000, 0, "", "", "2026-12-08"),
            "2m ago"
        );
        assert_eq!(
            LiveClockKind::CheckedPrefix.format_elapsed(2_000, 0, "", "", ""),
            "Checked just now"
        );
        assert_eq!(
            LiveClockKind::CheckedPrefix.format_elapsed(65_000, 0, "", "", ""),
            "Checked 1m ago"
        );
        assert_eq!(
            LiveClockKind::Age.format_elapsed(45_000, 0, "", "", ""),
            "now"
        );
        assert_eq!(
            LiveClockKind::Age.format_elapsed(720_000, 0, "", "", ""),
            "12m"
        );
        assert_eq!(
            LiveClockKind::Age.format_elapsed(10_800_000, 0, "", "", ""),
            "3h"
        );
        assert_eq!(
            LiveClockKind::Age.format_elapsed(172_800_000, 0, "", "", ""),
            "2d"
        );
    }

    #[test]
    fn live_clock_store_binds_ticks_in_place_and_prunes_unrendered_handles() {
        let store = LiveClockStore::new();
        let base_iso = "2026-12-08T21:30:00Z";
        let base_ms = DateTime::parse_from_rfc3339(base_iso)
            .unwrap()
            .timestamp_millis();

        store.begin_frame();
        let tool_h = store.bind(
            "tool-1",
            base_iso,
            LiveClockKind::ToolElapsed,
            Some(base_ms + 5_000),
        );
        let board_h = store.bind(
            "board-1",
            base_iso,
            LiveClockKind::Age,
            Some(base_ms + 5_000),
        );
        store.end_frame();

        assert_eq!(store.active_count(), 2);
        assert_eq!(tool_h.label(), "5s");
        assert_eq!(board_h.label(), "now");
        assert_eq!(store.active_cadence(), Some(Duration::from_secs(1)));

        // Tick 10 seconds later -> tool updates to 15s, board stays "now" (unchanged -> 1 update).
        let (updated, cadence) = store.tick_at(base_ms + 15_000);
        assert_eq!(updated, 1);
        assert_eq!(cadence, Some(Duration::from_secs(1)));
        assert_eq!(tool_h.label(), "15s");
        assert_eq!(board_h.label(), "now");

        // Tick again at same timestamp -> 0 updates.
        let (updated_same, _) = store.tick_at(base_ms + 15_000);
        assert_eq!(updated_same, 0);

        // Next frame renders only board-1 -> tool-1 is pruned and cadence relaxes to 30s.
        store.begin_frame();
        let board_h2 = store.bind(
            "board-1",
            base_iso,
            LiveClockKind::Age,
            Some(base_ms + 120_000),
        );
        store.end_frame();
        assert_eq!(store.active_count(), 1);
        assert_eq!(board_h2.label(), "2m");
        assert_eq!(store.active_cadence(), Some(Duration::from_secs(30)));

        // Empty frame prunes everything.
        store.begin_frame();
        store.end_frame();
        assert_eq!(store.active_count(), 0);
        assert_eq!(store.active_cadence(), None);
    }

    #[test]
    fn poll_live_timers_rebuilds_only_for_an_outgrown_clock_and_stops_when_idle_or_deterministic() {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-clock-test"), None);
        let mut tx = Tx::default();

        // Idle state with zero handles -> returns false (zero rebuilds) and cancels wake.
        assert!(!poll_live_timers(&mut state, 0.0, &mut tx));

        // Bind a 1s handle and verify poll_live_timers updates it and still returns false.
        let now_ms = Utc::now().timestamp_millis();
        let ten_secs_ago = DateTime::from_timestamp_millis(now_ms - 10_000)
            .unwrap()
            .to_rfc3339();
        state.live_clocks.begin_frame();
        let handle = state.live_clocks.bind(
            "run-dur",
            &ten_secs_ago,
            LiveClockKind::ToolElapsed,
            Some(now_ms - 9_000),
        );
        state.live_clocks.end_frame();
        assert_eq!(handle.label(), "1s");

        let mut tx_active = Tx::default();
        assert!(!poll_live_timers(&mut state, 1.0, &mut tx_active));
        // Updated to ~10s (not 1s).
        assert_ne!(handle.label(), "1s");

        // A clock that needs a wider element than it has builds the view again, once.
        let days_ago = DateTime::from_timestamp_millis(now_ms - 1_423_800_000)
            .unwrap()
            .to_rfc3339();
        let kind = LiveClockKind::ToolElapsed;
        let long = state
            .live_clocks
            .bind("attempt", &days_ago, kind, Some(now_ms - 1_423_799_000));
        assert_eq!(long.label(), "1s");
        assert!(poll_live_timers(&mut state, 2.0, &mut Tx::default()));
        assert_eq!(long.label(), "395h 30m");
        assert!(!poll_live_timers(&mut state, 3.0, &mut Tx::default()));

        // Deterministic scenes cancel wake and do not mutate handles.
        state.deterministic_now_ms = Some(now_ms);
        let frozen = handle.label();
        let mut tx_det = Tx::default();
        assert!(!poll_live_timers(&mut state, 2.0, &mut tx_det));
        assert_eq!(handle.label(), frozen.as_str());
    }

    #[test]
    fn headless_runtime_arms_live_clock_wake_from_idle_and_cancels_when_run_stops() {
        use rune::{Env, Runtime};
        use serde_json::json;
        use usine_rune_core::api::types::{
            AgentBrain, AttemptOutcomeView, AttemptView, BrainOptionView, Can, DeskView,
            PollStatusView, RunCan, RunDetailView, RunDurationView, RunStateView, RunUsageView,
            RunView,
        };
        use usine_rune_core::commands::{BackendEvent, ServerPhase};

        use crate::state::Route;
        use crate::ui::tests::open_page;

        let mut init = AppState::new(PathBuf::from("/tmp/usine-clock-rt"), None);
        init.server.phase = ServerPhase::Ready;
        let mut rt = Runtime::new(init, crate::ui::view, (1280.0, 820.0), Env::new(true, 1.0));
        rt.poll = Some(poll_live_timers);

        // Frame 0 (idle Overview with zero live clocks) -> no wake armed.
        rt.frame(0.0);
        assert_eq!(rt.state.live_clocks.active_count(), 0);
        assert_eq!(
            rt.wake_deadline(),
            None,
            "idle overview with no live clocks must not arm any wake"
        );

        // 1. DeskLoaded introducing a poll timestamp (no Cycle animations!) arms LIVE_CLOCK_WAKE.
        let now_iso = Utc::now().to_rfc3339();
        let desk_with_poll = DeskView {
            polls: vec![PollStatusView {
                repository: "acme/core".to_owned(),
                polled_at: Some(now_iso.clone()),
            }],
            ..DeskView::default()
        };
        rt.update(|s, tx| {
            s.apply_backend_event(BackendEvent::DeskLoaded(desk_with_poll), tx);
        });
        rt.frame(1.0 / 60.0);
        assert!(
            rt.wake_deadline().is_some(),
            "DeskLoaded with live poll clock must keep LIVE_CLOCK_WAKE armed across frame commit"
        );
        assert!(rt.state.live_clocks.active_count() >= 1);

        // Clearing the desk cancels LIVE_CLOCK_WAKE cleanly once the next timer poll observes 0 clocks.
        rt.update(|s, tx| {
            s.apply_backend_event(BackendEvent::DeskLoaded(DeskView::default()), tx);
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.live_clocks.active_count(), 0);
        rt.frame(16.0);
        assert_eq!(
            rt.wake_deadline(),
            None,
            "idle desk must cancel LIVE_CLOCK_WAKE"
        );

        // 2. RunLoaded (Running) on RunDetail arms wake -> RunLoaded (Succeeded) cancels wake.
        let brain = AgentBrain {
            harness: "harness-a".to_owned(),
            model: "model-alpha".to_owned(),
            options: vec![BrainOptionView::effort("high", "High")],
        };
        let running_detail = RunDetailView {
            run: RunView {
                id: "run-wake-1".to_owned(),
                item_key: "acme/core#10".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/implement".to_owned(),
                repository: "acme/core".to_owned(),
                agent: "coding-agent".to_owned(),
                agent_brain: brain.clone(),
                state: RunStateView::from("Running"),
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                reconnection: None,
                provider_retry: None,
                machine_wait: None,
                reconnecting: None,
                loop_paused: false,
                opened_at: now_iso.clone(),
                closed_at: None,
                task: "Verify live clock wake lifecycle.".to_owned(),
                attempts: vec![AttemptView {
                    id: "att-1".to_owned(),
                    number: 1,
                    worker: "local".to_owned(),
                    worker_access: None,
                    brain: brain.clone(),
                    task: "Verify live clock wake lifecycle.".to_owned(),
                    agent: "coding-agent".to_owned(),
                    operator_intervened: false,
                    started_at: now_iso.clone(),
                    outcome: None,
                    ended_at: None,
                    salvage: None,
                    start: None,
                    reattached_at: None,
                    reattached_line: None,
                    out_of_memory: None,
                }],
                approval: None,
                approval_decision: None,
                run_again: None,
                result_message: None,
                pull_request_url: None,
                failure_unresolved: false,
                can: RunCan {
                    cancel: Can::allowed(),
                    ..RunCan::default()
                },
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            personal_token: None,
            event_dedup_key: "dedup-wake".to_owned(),
            event_payload: json!({}),
            transcript: Vec::new(),
            session_state: Vec::new(),
            earlier_transcript: Vec::new(),
            worker: Some("local".to_owned()),
            settled_item_state: None,
            duration: RunDurationView {
                ended_millis: 0,
                running_since: Some(now_iso.clone()),
                unmeasured: 0,
            },
            usage: RunUsageView::default(),
            unconfirmed_stop: None,
            machine: None,
        };
        rt.update(|s, tx| {
            open_page(
                s,
                Route::RunDetail {
                    project: None,
                    run_id: "run-wake-1".to_owned(),
                },
            );
            s.apply_backend_event(
                BackendEvent::RunLoaded {
                    detail: running_detail.clone(),
                    append_tail: false,
                    prepend_earlier: false,
                    earlier_attempt_id: None,
                },
                tx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert!(
            rt.wake_deadline().is_some(),
            "running RunDetail must keep wake armed"
        );
        assert!(rt.state.live_clocks.active_count() >= 1);

        // Stop the run -> view prunes live clocks and Cycle loops -> next poll cancels wake.
        let mut stopped_detail = running_detail;
        stopped_detail.run.state = RunStateView::from("Succeeded");
        stopped_detail.run.closed_at = Some(now_iso.clone());
        stopped_detail.run.can.cancel = Can::denied();
        stopped_detail.run.attempts[0].outcome =
            Some(AttemptOutcomeView::Succeeded { outcome: None });
        stopped_detail.run.attempts[0].ended_at = Some(now_iso);
        stopped_detail.duration.running_since = None;
        stopped_detail.duration.ended_millis = 42_000;

        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::RunLoaded {
                    detail: stopped_detail,
                    append_tail: false,
                    prepend_earlier: false,
                    earlier_attempt_id: None,
                },
                tx,
            );
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.live_clocks.active_count(), 0);
        rt.frame(2.0);
        assert_eq!(
            rt.wake_deadline(),
            None,
            "stopped run with zero live clocks must cancel LIVE_CLOCK_WAKE"
        );
    }

    /// Catches a clock that moves its neighbors while it ticks.
    #[test]
    fn a_clock_keeps_its_width_while_it_ticks() {
        use rune::{Cx, Env, Runtime, col};

        let store = LiveClockStore::new();
        let start = DateTime::from_timestamp_millis(0).unwrap().to_rfc3339();
        let clock = store.bind("clock", &start, LiveClockKind::ToolElapsed, Some(5_000));
        let view = |clock: &LiveClock, _: &mut Cx<LiveClock>| col().child(clock.el().key("clock"));
        let mut rt = Runtime::new(clock, view, (400.0, 120.0), Env::new(true, 1.0));
        rt.frame(0.0);
        let width = |rt: &Runtime<LiveClock>| rt.presented("clock").expect("clock").0[2];
        let before = width(&rt);
        assert!(rt.a11y_json().contains("\"5s\""));

        store.tick_at(3_599_000);
        rt.frame(1.0 / 60.0);
        assert!(rt.a11y_json().contains("\"59m 59s\""));
        assert_eq!(width(&rt), before);
    }

    /// Catches a memoized row that keeps the width of a clock that outgrew it, and cuts the clock.
    #[test]
    fn a_kept_row_makes_room_for_a_longer_clock() {
        use rune::Runtime;

        use crate::ui::tests_layout::mount_scene;

        const HOUR: i64 = 3_600_000;
        let hours = |state: &mut AppState, hours: i64| {
            let since = DateTime::parse_from_rfc3339("2026-12-08T21:36:00Z").unwrap();
            state.deterministic_now_ms = Some(since.timestamp_millis() + hours * HOUR + HOUR / 2);
        };
        let (mut rt, _rx) = mount_scene("run", (1360.0, 860.0), |state| hours(state, 9));
        let clock = |rt: &Runtime<AppState>, text: &str| {
            let mut elements = rt.elements().into_iter();
            let clock = elements.find(|el| {
                el.path.contains("/chapter-header-att-142-2/") && el.text.as_deref() == Some(text)
            });
            clock.unwrap_or_else(|| panic!("no {text}")).rect[2]
        };
        let narrow = clock(&rt, "9h 30m");
        rt.update(|state, _| hours(state, 1_000));
        rt.frame(1.0 / 60.0);
        assert!(clock(&rt, "1000h 30m") > narrow);
    }

    #[test]
    fn expected_live_clock_cadence_covers_overview_and_folded_lanes() {
        use usine_rune_core::api::types::{
            AgentBrain, AttemptSummaryView, BoardTaskView, BrainOptionView, Can, DeskView,
            LastOutcomeView, RunCan, RunStateView, RunSummaryView, RunningAttemptView,
            UsageSummary,
        };

        use crate::state::{FoldedLaneState, Route};

        let brain = AgentBrain {
            harness: "h".to_owned(),
            model: "m".to_owned(),
            options: vec![BrainOptionView::effort("low", "Low")],
        };
        let summary_run = RunSummaryView {
            id: "r1".to_owned(),
            item_key: "org/repo#1".to_owned(),
            loop_name: "p/dev".to_owned(),
            repository: "org/repo".to_owned(),
            agent: "coder".to_owned(),
            agent_brain: brain.clone(),
            state: RunStateView::from("Running"),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            reconnection: None,
            provider_retry: None,
            machine_wait: None,
            reconnecting: None,
            loop_paused: false,
            opened_at: "2026-12-08T21:00:00Z".to_owned(),
            closed_at: None,
            attempts: Vec::new(),
            approval: None,
            approval_decision: None,
            run_again: None,
            pull_request_url: None,
            failure_unresolved: false,
            can: RunCan {
                cancel: Can::allowed(),
                ..RunCan::default()
            },
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        };

        let mut state = AppState::new(PathBuf::from("/tmp/usine-cadence"), None);
        state.route = Route::Overview;
        assert_eq!(state.expected_live_clock_cadence(), None);

        // Recent outcomes -> 15s cadence on Overview.
        state.desk = DeskView {
            last_outcomes: vec![LastOutcomeView {
                run: summary_run.clone(),
                item: None,
                closed_at: "2026-12-08T21:10:00Z".to_owned(),
            }],
            ..DeskView::default()
        };
        assert_eq!(
            state.expected_live_clock_cadence(),
            Some(Duration::from_secs(15))
        );

        // Running attempt on Overview -> 15s cadence, for its last activity.
        state.desk.last_outcomes.clear();
        state.desk.running.push(RunningAttemptView {
            run: summary_run.clone(),
            attempt: AttemptSummaryView {
                id: "att-1".to_owned(),
                number: 1,
                worker: "local".to_owned(),
                worker_access: None,
                brain,
                agent: "coder".to_owned(),
                operator_intervened: false,
                started_at: "2026-12-08T21:00:00Z".to_owned(),
                outcome: None,
                ended_at: None,
                salvage: None,
                start: None,
                reattached_at: None,
                reattached_line: None,
                out_of_memory: None,
            },
            item: None,
            source: None,
            last_activity_at: None,
            current_call: None,
            warnings: Vec::new(),
        });
        assert_eq!(
            state.expected_live_clock_cadence(),
            Some(Duration::from_secs(15))
        );

        // Board and Tasks routes detect live runs inside unfolded `folded_lanes`.
        let folded_item = BoardTaskView {
            item_key: "org/repo#9".to_owned(),
            repository: "org/repo".to_owned(),
            kind: "issue".to_owned(),
            number: 9,
            title: "Folded running task".to_owned(),
            url: "https://github.com/org/repo/issues/9".to_owned(),
            state: "issue-open".to_owned(),
            labels: Vec::new(),
            items: Vec::new(),
            pull_request: None,
            run_count: 1,
            attempt_count: 1,
            run_context: Vec::new(),
            loop_states: Vec::new(),
            run: Some(summary_run),
            openings: Vec::new(),
            needs_you: false,
            conflicting: false,
            loops: Vec::new(),
            usage: UsageSummary {
                running_since: vec!["2026-12-08T21:00:00Z".to_owned()],
                ..UsageSummary::default()
            },
            can: None,
        };
        state.folded_lanes.insert(
            ("alpha".to_owned(), "closed".to_owned()),
            FoldedLaneState {
                items: vec![folded_item],
                ..FoldedLaneState::default()
            },
        );
        // The attempts in the sidebar ask for more.
        state.desk.running.clear();
        state.route = Route::Board {
            project: "alpha".to_owned(),
        };
        assert_eq!(
            state.expected_live_clock_cadence(),
            Some(Duration::from_secs(30))
        );
        state.route = Route::Tasks {
            project: "alpha".to_owned(),
        };
        assert_eq!(
            state.expected_live_clock_cadence(),
            Some(Duration::from_secs(30))
        );
    }

    #[test]
    fn toast_stack_auto_dismisses_anchors_unclocked_pushes_and_pauses_on_hover_or_focus() {
        use rune::KeyedWakeKind;

        let mut state = AppState::new(PathBuf::from("/tmp/usine-toast-poll"), None);
        state.mark_scene_fixture();

        // Info toast via push_toast_tx at t=10.0 arms TOAST_WAKE at 15.0 (5.0s).
        let mut tx0 = Tx::at(10.0);
        state.push_toast_tx("Copied link", false, &mut tx0);
        assert_eq!(state.toast_count(), 1);
        assert!(state.has_toast("Copied link"));
        let wake0 = tx0
            .requested()
            .keyed_wakes()
            .find(|w| w.key == TOAST_WAKE)
            .expect("TOAST_WAKE must be armed");
        assert_eq!(wake0.kind, KeyedWakeKind::At(15.0));

        // Hover pauses timer at t=12.0 (3.0s left) and cancels TOAST_WAKE for zero idle CPU.
        let toast_id = state.toast_stack.entries()[0].id;
        let mut tx_hover = Tx::at(12.0);
        state.handle_toast_hover(toast_id, true, &mut tx_hover);
        let wake_hover = tx_hover
            .requested()
            .keyed_wakes()
            .find(|w| w.key == TOAST_WAKE)
            .expect("hover must cancel TOAST_WAKE");
        assert_eq!(wake_hover.kind, KeyedWakeKind::Cancel);

        // Even after a long hover gap (t=40.0), poll_live_timers does NOT expire the toast.
        let mut tx_wait = Tx::at(40.0);
        assert!(!poll_live_timers(&mut state, 40.0, &mut tx_wait));
        assert_eq!(state.toast_count(), 1);

        // Focus-within keeps timer paused even if pointer leaves first.
        let mut tx_focus = Tx::at(40.0);
        state.handle_toast_focus_within(toast_id, true, &mut tx_focus);
        let mut tx_unhover = Tx::at(40.5);
        state.handle_toast_hover(toast_id, false, &mut tx_unhover);
        assert_eq!(state.toast_stack.next_due(), None);

        // Leaving focus at t=41.0 resumes with the 3.0s left -> due at 44.0.
        let mut tx_blur = Tx::at(41.0);
        state.handle_toast_focus_within(toast_id, false, &mut tx_blur);
        let wake_resumed = tx_blur
            .requested()
            .keyed_wakes()
            .find(|w| w.key == TOAST_WAKE)
            .expect("blur must re-arm TOAST_WAKE");
        assert_eq!(wake_resumed.kind, KeyedWakeKind::At(44.0));

        // Tick before 44.0 -> still alive, returns false.
        let mut tx_before = Tx::at(43.5);
        assert!(!poll_live_timers(&mut state, 43.5, &mut tx_before));
        assert_eq!(state.toast_count(), 1);

        // Tick at 44.0 -> auto-dismisses, returns true, and cancels TOAST_WAKE.
        let mut tx_due = Tx::at(44.0);
        assert!(poll_live_timers(&mut state, 44.0, &mut tx_due));
        assert_eq!(state.toast_count(), 0);
        let wake_done = tx_due
            .requested()
            .keyed_wakes()
            .find(|w| w.key == TOAST_WAKE)
            .expect("empty stack must cancel TOAST_WAKE");
        assert_eq!(wake_done.kind, KeyedWakeKind::Cancel);

        // Unclocked push_toast after a long idle gap (last_clock=44.0, poll now=100.0) anchors to
        // 100.0 instead of expiring prematurely, using 8.0s for error toasts.
        state.push_toast("Save failed", true);
        assert!(state.has_error_toast("Save failed"));
        let mut tx_anchor = Tx::at(100.0);
        assert!(!poll_live_timers(&mut state, 100.0, &mut tx_anchor));
        assert_eq!(state.toast_count(), 1);
        let wake_err = tx_anchor
            .requested()
            .keyed_wakes()
            .find(|w| w.key == TOAST_WAKE)
            .expect("error toast must arm TOAST_WAKE");
        assert_eq!(wake_err.kind, KeyedWakeKind::At(108.0));

        let mut tx_err_due = Tx::at(108.0);
        assert!(poll_live_timers(&mut state, 108.0, &mut tx_err_due));
        assert_eq!(state.toast_count(), 0);
    }

    #[test]
    fn headless_runtime_toast_hover_pauses_without_rebuilds_or_live_only_warnings() {
        use rune::{Env, Runtime};
        use usine_rune_core::commands::ServerPhase;

        let mut init = AppState::new(PathBuf::from("/tmp/usine-toast-rt"), None);
        init.mark_scene_fixture();
        init.server.phase = ServerPhase::Ready;
        let mut rt = Runtime::new(init, crate::ui::view, (1280.0, 820.0), Env::new(true, 1.0));
        rt.poll = Some(poll_live_timers);
        rt.frame(0.0);
        assert_eq!(rt.wake_deadline(), None);

        // Push a toast via update -> renders toast-1 and arms wake.
        rt.update(|s, tx| {
            s.push_toast_tx("Copied to clipboard", false, tx);
        });
        rt.frame(1.0 / 60.0);
        let id = rt.state.toast_stack.entries()[0].id;
        let key = format!("toast-{id}");
        let (tx_x, tx_y) = rt.find(&key).expect("toast element mounted");
        assert!(rt.wake_deadline().is_some());

        // Hovering the toast across >250ms triggers zero live_only_warnings and pauses dismissal.
        rt.pointer_move(tx_x, tx_y);
        rt.frame(0.4);
        assert!(
            rt.live_only_warnings().is_empty(),
            "hovering toast must emit zero live_only warnings, got: {:?}",
            rt.live_only_warnings()
        );
        rt.frame(10.0);
        assert_eq!(
            rt.state.toast_count(),
            1,
            "hovered toast must stay open indefinitely"
        );

        // Moving pointer away resumes dismissal; advancing past 5s closes toast and cancels wake.
        rt.pointer_move(10.0, 10.0);
        rt.frame(0.4);
        assert!(
            rt.live_only_warnings().is_empty(),
            "unhovering toast must emit zero live_only warnings, got: {:?}",
            rt.live_only_warnings()
        );
        rt.frame(6.0);
        assert_eq!(
            rt.state.toast_count(),
            0,
            "toast must auto-dismiss after unhover"
        );
        rt.settle_all();
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.wake_deadline(),
            None,
            "idle app after toast close must cancel wake"
        );
    }
}
