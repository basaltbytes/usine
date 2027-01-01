//! Platform-free transcript reader engine porting `apps/web/src/lib/runs/transcript/`.

pub mod ansi;
pub mod control;
pub mod document;
pub mod github_changes;
pub mod navigation;
pub mod sessions;
#[cfg(test)]
mod tests;
pub mod text;
pub mod tool;

use std::collections::HashSet;

use crate::api::types::{RunDetailView, RunGitHubChangesView};

pub use ansi::{AnsiColor, AnsiLine, AnsiSpan, AnsiStyle, parse_ansi_lines, strip_ansi};
pub use document::{
    AttemptEnd, Chapter, ChapterParent, ChapterRow, Checkpoint, CheckpointKind, ConnectivityNote,
    ConnectivitySignal, GitHubChangeKind, LabelChanges, MessageDelivery, MessageFrom, NoticeTone,
    OutlineEntry, PoolMeter, RateLimitWindowView, ReaderDocument, RowPosition, Speaker, TextFormat,
    TranscriptSession, build_chapters, chapter_checkpoints, fold_outline_entries,
    refresh_chapter_outline,
};
pub use github_changes::with_github_changes;
pub use navigation::{ErrorTally, NavigableRow, error_tally};
pub use sessions::{
    HarnessSessionView, IndexedSessions, InterventionRecord, RecordedSessionEvent, SessionGroup,
    SessionStatus, index_sessions, session_key,
};
pub use text::{
    AnswerMarker, DiffLine, age_label, age_ms_label, answer_marker, checkpoint_label,
    checkpoint_text, comparable_text, duration_label, elapsed_ms_label, event_preview,
    parse_unified_diff, preview_text, retries_label, without_marker,
};
pub use tool::{
    FileOperation, ToolActivity, ToolCallEntry, ToolCategory, ToolPresentation, ToolSection,
    ToolStart, ToolState, burst_span, burst_summary, call_activity_label, present_tool,
    tool_category,
};

/// Builds a complete [`ReaderDocument`] from a [`RunDetailView`], optional
/// [`RunGitHubChangesView`], and dynamic harness display-name resolver.
pub fn build_reader_document(
    detail: &RunDetailView,
    github_changes: Option<&RunGitHubChangesView>,
    harness_label_fn: &dyn Fn(&str) -> String,
) -> ReaderDocument {
    let earlier_unloaded: HashSet<String> = detail
        .earlier_transcript
        .iter()
        .map(|cursor| cursor.attempt_id.clone())
        .collect();

    let document = build_chapters(
        &detail.transcript,
        &detail.session_state,
        &detail.run.attempts,
        &earlier_unloaded,
        harness_label_fn,
    );

    match github_changes {
        Some(changes) => with_github_changes(document, changes, &earlier_unloaded),
        None => document,
    }
}
