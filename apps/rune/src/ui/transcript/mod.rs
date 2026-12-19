//! Rich `ReaderDocument` transcript viewer, tool/burst disclosures, live activity footer,
//! and operator session composer shared by `RunWorkspace` and `RunDrawer`.

pub mod burst;
pub mod composer;
pub mod conversation;
pub mod rows;
pub mod tool;

use std::sync::Arc;

use chrono::{DateTime, Utc};
use usine_rune_core::api::types::{
    AttemptOutcomeView, AttemptView, ResumeCommandView, RunDetailView, WorkerAccessView,
};
use usine_rune_core::transcript::{
    AttemptEnd, Chapter, ChapterRow, NavigableRow, ReaderDocument, TranscriptSession,
};

use crate::state::{AppState, DisclosureState, OutlineSelection, RunState};

pub use composer::{active_composer_session, session_composer_view};
pub use conversation::{ConversationParams, conversation_view};
pub use rows::{current_activity_el, update_navigation_el};

/// Returns the cached [`ReaderDocument`] for `detail` on `run_state`, building and caching it
/// lazily if the cache key changed (so `view()` never re-indexes raw events on hover/scroll frames).
pub fn reader_document_for(
    detail: &RunDetailView,
    run_state: &RunState,
    state: &AppState,
) -> Arc<ReaderDocument> {
    run_state.cached_or_build_document(detail, &state.capabilities, state.capabilities_revision)
}

/// Returns the operator-facing display name of a [`TranscriptSession`].
pub fn session_display_name(session: &TranscriptSession) -> String {
    if session.session.is_parent() {
        "Parent".to_owned()
    } else {
        let agent = session.session.agent();
        if agent.is_empty() {
            "Child".to_owned()
        } else {
            agent.to_owned()
        }
    }
}

/// Returns the semantic state key (`"Running"`, `"Succeeded"`, `"Failed"`, `"Canceled"`, etc.)
/// for a [`Chapter`], matching `apps/web/src/features/runs/components/outline/outline.tsx`.
pub fn chapter_state_key(chapter: &Chapter) -> &'static str {
    if chapter.live {
        return "Running";
    }
    if let Some(outcome) = chapter.attempt.as_ref().and_then(|a| a.outcome.as_ref()) {
        return match outcome {
            AttemptOutcomeView::Succeeded { .. } => "Succeeded",
            AttemptOutcomeView::Failed { .. } => "Failed",
            AttemptOutcomeView::Canceled => "Canceled",
            AttemptOutcomeView::AwaitingCi => "AwaitingCi",
            AttemptOutcomeView::HandedOff => "HandedOff",
            AttemptOutcomeView::Unknown => "Succeeded",
        };
    }
    if let Some(ChapterRow::Ending { end, .. }) = chapter.rows.last() {
        return match end {
            AttemptEnd::Succeeded { .. } => "Succeeded",
            AttemptEnd::Failed { .. } => "Failed",
            AttemptEnd::Canceled { .. } => "Canceled",
        };
    }
    "Succeeded"
}

/// Returns the owning session key for a [`ChapterRow`], if the row belongs to a session.
pub fn row_session_key(row: &ChapterRow) -> Option<&str> {
    match row {
        ChapterRow::Message { speaker, .. }
        | ChapterRow::Burst { speaker, .. }
        | ChapterRow::Delegation { speaker, .. } => speaker.session_key.as_deref(),
        ChapterRow::Note { speaker, .. } | ChapterRow::Ending { speaker, .. } => {
            speaker.as_ref().and_then(|s| s.session_key.as_deref())
        }
        ChapterRow::GitHubChange { .. }
        | ChapterRow::BoardMove { .. }
        | ChapterRow::LoopLabels { .. }
        | ChapterRow::EffectApplied { .. }
        | ChapterRow::ToolAction { .. } => None,
    }
}

/// Locates a navigable row (top-level row, delegation tool, or tool inside a burst) within
/// `document`, returning `(attempt_id, enclosing_burst_key_if_any)`.
pub fn find_navigable_location<'a>(
    document: &'a ReaderDocument,
    row_key: &str,
) -> Option<(&'a str, Option<&'a str>)> {
    for chapter in &document.chapters {
        for row in &chapter.rows {
            match row {
                ChapterRow::Burst { key, tools, .. } => {
                    if key == row_key {
                        return Some((chapter.attempt_id.as_str(), Some(key.as_str())));
                    }
                    if tools.iter().any(|t| t.key == row_key) {
                        return Some((chapter.attempt_id.as_str(), Some(key.as_str())));
                    }
                }
                ChapterRow::Delegation { key, tool, .. } => {
                    if key == row_key || tool.key == row_key {
                        return Some((chapter.attempt_id.as_str(), None));
                    }
                }
                other => {
                    if other.key() == row_key {
                        return Some((chapter.attempt_id.as_str(), None));
                    }
                }
            }
        }
    }
    None
}

/// Applies an error-stepper jump in `state.active_run`: updates `selected_error`, switches
/// `selection` and `selected_attempt` to the owning chapter, and opens any enclosing burst/tool
/// disclosure so the failing entry is immediately visible.
pub fn apply_navigable_error(
    state: &mut AppState,
    target: &NavigableRow,
    location: Option<&(String, Option<String>)>,
) {
    let Some(rs) = state.active_run.as_mut() else {
        return;
    };
    rs.reader.cancel_restore();
    rs.selected_error = Some(target.key.clone());
    if let Some((attempt_id, enclosing_burst)) = location {
        let is_latest = rs
            .detail
            .as_ref()
            .and_then(|d| d.run.attempts.last())
            .is_some_and(|a| a.id == *attempt_id);
        rs.following_latest_attempt = is_latest;
        rs.selected_attempt = Some(attempt_id.clone());
        rs.selection = Some(OutlineSelection::Attempt {
            attempt_id: attempt_id.clone(),
            anchor: Some(target.key.clone()),
        });
        if let Some(bkey) = enclosing_burst {
            rs.disclosures.insert(bkey.clone(), DisclosureState::Open);
        }
        if target.is_tool {
            rs.disclosures
                .insert(target.key.clone(), DisclosureState::Open);
        }
    }
}

/// Formats elapsed time since an RFC 3339 instant as `45s`, `3m 12s`, or `2h 5m`.
pub fn elapsed_since_label(since_iso: &str) -> String {
    let Ok(parsed) = DateTime::parse_from_rfc3339(since_iso) else {
        return since_iso.to_owned();
    };
    let seconds = Utc::now()
        .signed_duration_since(parsed.with_timezone(&Utc))
        .num_seconds()
        .max(0) as u64;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return format!("{minutes}m {}s", seconds % 60);
    }
    format!("{}h {}m", minutes / 60, minutes % 60)
}

/// Formats a shell-safe single-quoted POSIX argument.
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Builds the terminal resume command for a saved harness session using dynamic metadata from
/// `capabilities` and the attempt's `worker_access`.
pub fn format_handoff_command(
    resume: &ResumeCommandView,
    session_id: &str,
    cwd: &str,
    home: Option<&str>,
    worker_access: Option<&WorkerAccessView>,
) -> String {
    let home_prefix = match (resume.home_variable.as_deref(), home) {
        (Some(var), Some(dir)) if !var.is_empty() && !dir.is_empty() => {
            format!("{var}={} ", shell_quote(dir))
        }
        _ => String::new(),
    };
    let inner = format!(
        "cd -- {} && {}{} {}",
        shell_quote(cwd),
        home_prefix,
        resume.command,
        shell_quote(session_id)
    );
    match worker_access {
        Some(WorkerAccessView::Ssh { destination, port }) => {
            let mut parts = vec!["ssh".to_owned(), "-t".to_owned()];
            if let Some(p) = port {
                parts.push("-p".to_owned());
                parts.push(p.to_string());
            }
            parts.push(destination.clone());
            parts.push(shell_quote(&inner));
            parts.join(" ")
        }
        _ => inner,
    }
}

/// Returns whether a child session can display terminal resume details given `state.capabilities`.
pub fn session_resume_info<'a>(
    session: &'a TranscriptSession,
    attempt: &'a AttemptView,
    state: &'a AppState,
) -> Option<(
    &'a ResumeCommandView,
    &'a usine_rune_core::transcript::HarnessSessionView,
)> {
    let brain = session.session.brain()?;
    let resume = state
        .capabilities
        .harness(&brain.harness)?
        .handoff
        .as_ref()?;
    if session.session.is_child()
        && !resume.gateway
        && session.session.gateway_credential().is_some()
    {
        return None;
    }
    let _ = attempt;
    let saved = session.harness_session.as_ref()?;
    Some((resume, saved))
}

/// Resolves a GitHub label hex color from project configuration when a `LabelView` omits it.
pub fn resolve_label_color<'a>(
    state: &'a AppState,
    repository: &str,
    label_name: &str,
    explicit: Option<&'a str>,
) -> Option<&'a str> {
    if let Some(color) = explicit.filter(|c| !c.trim().is_empty()) {
        return Some(color);
    }
    let config = state.configuration.as_ref()?;
    for repo in &config.repositories {
        if repo.name.eq_ignore_ascii_case(repository)
            && let Some(found) = repo
                .declared_labels
                .iter()
                .find(|l| l.name.eq_ignore_ascii_case(label_name))
            && let Some(color) = found.color.as_deref().filter(|c| !c.trim().is_empty())
        {
            return Some(color);
        }
    }
    for project in &config.projects {
        if project
            .repositories
            .iter()
            .any(|r| r.eq_ignore_ascii_case(repository))
            && let Some(found) = project
                .labels
                .iter()
                .find(|l| l.name.eq_ignore_ascii_case(label_name))
            && let Some(color) = found.color.as_deref().filter(|c| !c.trim().is_empty())
        {
            return Some(color);
        }
    }
    None
}
