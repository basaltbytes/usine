//! Multi-chapter `ReaderDocument` conversation stream shared by `RunWorkspace` and `RunDrawer`.

use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::Arc;

use rune::{Align, Cursor, El, GrowthSpec, Spring, Tx, col, el, icon, memo, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, Markdown};
use usine_rune_core::api::types::{GitHubChangeView, RunDetailView, RunGitHubChangesView};
use usine_rune_core::commands::AppCommand;
use usine_rune_core::transcript::{
    AttemptEnd, Chapter, ChapterParent, ChapterRow, GitHubChangeKind, MessageFrom, NoticeTone,
    QueuedFor, ReaderDocument, Speaker, TextFormat, ToolState,
};

use crate::state::{
    AppState, DisclosureState, OutlineSelection, RunState, day_time_label, duration_label_web,
    full_time_label,
};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{empty_state, open_external_url, state_dot};
use crate::ui::live_clock::LiveClockKind;
use crate::ui::run::parts::harness_label_for;
use crate::ui::transcript::burst::tool_burst_el;
use crate::ui::transcript::rows::{
    EffectAppliedRowParams, LoopLabelsRowParams, MessageRowParams, ToolActionRowParams,
    board_move_row_el, current_activity_el, delegation_row_el, effect_applied_row_el,
    ending_row_el, github_change_row_el, loop_labels_row_el, message_row_el, note_row_el,
    prebind_current_activity_clocks, tool_action_row_el,
};
use crate::ui::transcript::tool::DisclosureScope;
use crate::ui::transcript::{chapter_state_key, row_session_key, session_display_name};

/// Input parameters for rendering the shared [`conversation_view`].
pub struct ConversationParams<'a> {
    pub state: &'a AppState,
    pub detail: &'a RunDetailView,
    pub run_state: &'a RunState,
    pub document: &'a Arc<ReaderDocument>,
    pub compact: bool,
    pub filter_attempt_id: Option<&'a str>,
    pub filter_session_key: Option<&'a str>,
    pub theme: &'a UsineTheme,
}

mod reading;
pub(crate) use reading::{restore_position, virtual_key};

enum TranscriptVirtualItem {
    ErrorBanner {
        row_key: String,
    },
    ChapterHeader {
        row_key: String,
        chapter_idx: usize,
        has_top_divider: bool,
    },
    SessionFilterBanner {
        row_key: String,
        chapter_idx: usize,
        session_key: String,
    },
    LoadEarlier {
        row_key: String,
        attempt_id: String,
        before: u64,
    },
    EmptyChapter {
        row_key: String,
        attempt_id: String,
    },
    Row {
        row_key: String,
        chapter_idx: usize,
        row_idx: usize,
        checkpoint: Option<usize>,
        changed_speaker: Option<String>,
        is_last_overall: bool,
        is_live_tail: bool,
        chapter_live: bool,
    },
    LiveActivity {
        row_key: String,
        chapter_idx: usize,
    },
}

impl TranscriptVirtualItem {
    fn row_key(&self) -> &str {
        match self {
            Self::ErrorBanner { row_key }
            | Self::ChapterHeader { row_key, .. }
            | Self::SessionFilterBanner { row_key, .. }
            | Self::LoadEarlier { row_key, .. }
            | Self::EmptyChapter { row_key, .. }
            | Self::Row { row_key, .. }
            | Self::LiveActivity { row_key, .. } => row_key.as_str(),
        }
    }
}

/// Renders the structured `ReaderDocument` stream for either `RunWorkspace` (`compact: false`)
/// or `RunDrawer` (`compact: true`) using lazy [`El::virtual_rows`] windowing.
pub fn conversation_view(params: ConversationParams<'_>) -> El {
    let theme = params.theme;
    let chapters: Vec<(usize, &Chapter)> = match params.filter_attempt_id {
        Some(aid) => {
            let filtered: Vec<(usize, &Chapter)> = params
                .document
                .chapters
                .iter()
                .enumerate()
                .filter(|(_, c)| c.attempt_id == aid)
                .collect();
            if filtered.is_empty() {
                params.document.chapters.iter().enumerate().collect()
            } else {
                filtered
            }
        }
        None => params.document.chapters.iter().enumerate().collect(),
    };

    if chapters.is_empty() {
        return empty_state(
            &icons::TERMINAL,
            "No transcript events yet",
            "",
            None,
            theme,
        );
    }

    let multiple_chapters = params.document.chapters.len() > 1;
    let last_attempt_id = params
        .document
        .chapters
        .last()
        .map(|c| c.attempt_id.as_str());

    let mut items: Vec<TranscriptVirtualItem> = Vec::new();
    let mut version_hasher = DefaultHasher::new();
    params.detail.run.id.hash(&mut version_hasher);
    params.compact.hash(&mut version_hasher);
    params.filter_attempt_id.hash(&mut version_hasher);
    params.filter_session_key.hash(&mut version_hasher);
    params
        .run_state
        .github_changes_error
        .is_some()
        .hash(&mut version_hasher);
    hash_github_changes(
        params.run_state.github_changes.as_ref(),
        &mut version_hasher,
    );
    chapters.len().hash(&mut version_hasher);
    params.run_state.selected_error.hash(&mut version_hasher);
    params.run_state.disclosures.len().hash(&mut version_hasher);
    let mut disc_xor = 0u64;
    for (k, v) in &params.run_state.disclosures {
        let mut entry_h = DefaultHasher::new();
        k.hash(&mut entry_h);
        disclosure_tag(*v).hash(&mut entry_h);
        disc_xor ^= entry_h.finish();
    }
    disc_xor.hash(&mut version_hasher);

    if params.run_state.github_changes_error.is_some() {
        items.push(TranscriptVirtualItem::ErrorBanner {
            row_key: "transcript-github-changes-error".to_owned(),
        });
    }

    let mut has_tail_live_activity = false;
    let visible_chapter_count = chapters.len();

    for (vis_idx, (chapter_idx, chapter)) in chapters.into_iter().enumerate() {
        let is_last_visible = vis_idx + 1 == visible_chapter_count;
        let is_last_overall = last_attempt_id == Some(chapter.attempt_id.as_str());
        let has_header = !params.compact || multiple_chapters || chapter.attempt.is_some();
        let cursor = params
            .detail
            .earlier_transcript
            .iter()
            .find(|c| c.attempt_id == chapter.attempt_id);

        if chapter.live
            && let Some(started) = chapter.started_at.as_deref()
        {
            let _ = params.state.live_clocks.bind(
                format!("chapter-elapsed-{}", chapter.attempt_id),
                started,
                LiveClockKind::ToolElapsed,
                params.state.deterministic_now_ms,
            );
        }

        if has_header {
            items.push(TranscriptVirtualItem::ChapterHeader {
                row_key: format!("chapter-header-{}", chapter.attempt_id),
                chapter_idx,
                has_top_divider: vis_idx > 0,
            });
        }

        if let Some(skey) = params.filter_session_key {
            items.push(TranscriptVirtualItem::SessionFilterBanner {
                row_key: format!("session-filter-banner-{}", chapter.attempt_id),
                chapter_idx,
                session_key: skey.to_owned(),
            });
        }

        if let Some(c) = cursor {
            items.push(TranscriptVirtualItem::LoadEarlier {
                row_key: format!("load-earlier-row-{}", chapter.attempt_id),
                attempt_id: c.attempt_id.clone(),
                before: c.before,
            });
        }

        let visible_rows: Vec<(usize, &ChapterRow)> = match params.filter_session_key {
            Some(skey) => chapter
                .rows
                .iter()
                .enumerate()
                .filter(|(_, row)| row_session_key(row) == Some(skey))
                .collect(),
            None => chapter.rows.iter().enumerate().collect(),
        };

        let is_empty_placeholder = visible_rows.is_empty() && cursor.is_none() && !chapter.live;

        // Hash every structural prefix anchor of this chapter so `virtual_rows_append_only()`
        // stays strictly valid on tail appends while prepends/resets always bump `version`.
        chapter.attempt_id.hash(&mut version_hasher);
        has_header.hash(&mut version_hasher);
        params
            .filter_session_key
            .is_some()
            .hash(&mut version_hasher);
        cursor.map(|c| c.before).hash(&mut version_hasher);
        is_empty_placeholder.hash(&mut version_hasher);
        visible_rows
            .first()
            .map(|(_, row)| row.key())
            .hash(&mut version_hasher);
        if !is_last_visible || chapter.live {
            visible_rows.len().hash(&mut version_hasher);
            chapter.live.hash(&mut version_hasher);
        }

        if is_empty_placeholder {
            items.push(TranscriptVirtualItem::EmptyChapter {
                row_key: format!("chapter-empty-{}", chapter.attempt_id),
                attempt_id: chapter.attempt_id.clone(),
            });
        }

        let total_visible = visible_rows.len();
        let mut checkpoint = 0;
        let mut next_row = 0;
        let mut prev_speaker: Option<&Speaker> = None;
        for (vis_row_idx, (row_idx, row_item)) in visible_rows.into_iter().enumerate() {
            prebind_row_live_clocks(row_item, params.state);

            let current_speaker = row_speaker_ref(row_item);
            let speaker_changed = match (current_speaker, prev_speaker) {
                (Some(curr), Some(prev)) => {
                    curr.name != prev.name || curr.session_key != prev.session_key
                }
                (Some(_), None) => true,
                (None, _) => false,
            };
            if let Some(spk) = current_speaker {
                prev_speaker = Some(spk);
            }
            let changed_speaker = speaker_changed
                .then(|| current_speaker.map(|s| s.name.clone()))
                .flatten();
            let is_live_tail = chapter.live && vis_row_idx + 1 == total_visible;

            // Include intervening rows hidden by a session filter.
            for row in &chapter.rows[next_row..=row_idx] {
                if chapter
                    .checkpoints
                    .get(checkpoint)
                    .is_some_and(|cp| cp.key == row.key())
                {
                    checkpoint += 1;
                }
            }
            next_row = row_idx + 1;
            items.push(TranscriptVirtualItem::Row {
                checkpoint: checkpoint.checked_sub(1),
                row_key: row_item.key().to_owned(),
                chapter_idx,
                row_idx,
                changed_speaker,
                is_last_overall,
                is_live_tail,
                chapter_live: chapter.live,
            });
        }

        if chapter.live {
            prebind_current_activity_clocks(chapter, params.state);
            if is_last_visible {
                has_tail_live_activity = true;
            }
            items.push(TranscriptVirtualItem::LiveActivity {
                row_key: format!("current-activity-{}", chapter.attempt_id),
                chapter_idx,
            });
        }
    }

    let list_version = version_hasher.finish();
    let row_gap = if params.compact { 6.0 } else { 8.0 };

    if items.is_empty() {
        return col()
            .key(if params.compact {
                "transcript-rows-compact"
            } else {
                "transcript-rows"
            })
            .w_full()
            .gap(row_gap)
            .growth(GrowthSpec::default());
    }

    let items = Rc::new(items);
    let item_count = items.len();
    let items_for_key = Rc::clone(&items);
    let items_for_build = Rc::clone(&items);
    let doc = Arc::clone(params.document);
    let run_id = params.detail.run.id.clone();
    let compact = params.compact;

    let mut rows_list = col()
        .key(if compact {
            "transcript-rows-compact"
        } else {
            "transcript-rows"
        })
        .w_full()
        .gap(row_gap)
        .growth(GrowthSpec::default())
        .virtual_rows_version(list_version);
    if !has_tail_live_activity {
        rows_list = rows_list.virtual_rows_append_only();
    }
    let reading_doc = Arc::clone(&doc);
    rows_list
        .on_visible_rows(move |s: &mut AppState, range| {
            let Some(run) = &mut s.active_run else {
                return false;
            };
            reading::follow(run, &reading_doc, &items[range], compact)
        })
        .virtual_rows(
            item_count,
            64.0,
            move |_: &AppState, i| {
                items_for_key
                    .get(i)
                    .map(|item| Cow::Owned(reading::virtual_key(item.row_key())))
                    .unwrap_or_else(|| Cow::Owned(format!("transcript-item-missing-{i}")))
            },
            move |s: &AppState, i| {
                let Some(item) = items_for_build.get(i) else {
                    return el().w_full().h(64.0);
                };
                let Some(run_state) = s.active_run.as_ref() else {
                    return el().w_full().h(64.0);
                };
                let Some(detail) = run_state.detail.as_ref().filter(|d| d.run.id == run_id) else {
                    return el().w_full().h(64.0);
                };
                let row = render_virtual_item(s, detail, run_state, &doc, item, compact);
                if let TranscriptVirtualItem::Row {
                    chapter_idx,
                    row_idx,
                    ..
                } = item
                    && let Some((id, first)) = &run_state.reader.first
                    && doc.chapters[*chapter_idx].attempt_id == *id
                    && reading::sequence(&doc.chapters[*chapter_idx].rows[*row_idx]) == Some(*first)
                {
                    return row.drawn_rect_into(&run_state.reader.row);
                }
                row
            },
        )
}

mod fingerprint;
#[cfg(test)]
pub(crate) use fingerprint::github_changes_version_hash;
use fingerprint::*;
fn prebind_row_live_clocks(row_item: &ChapterRow, state: &AppState) {
    match row_item {
        ChapterRow::Burst { key, tools, .. } => {
            if !tools.iter().any(|t| t.state.is_running()) {
                return;
            }
            let open = DisclosureScope::Run.get(state, key) != DisclosureState::Closed;
            if !open {
                if let Some(running_tool) = tools.iter().rev().find(|t| t.state.is_running()) {
                    let since = running_tool
                        .start
                        .as_ref()
                        .map(|s| s.received_at.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(running_tool.received_at.as_str());
                    if !since.is_empty() {
                        let _ = state.live_clocks.bind(
                            format!("burst-elapsed-{key}"),
                            since,
                            LiveClockKind::ToolElapsed,
                            state.deterministic_now_ms,
                        );
                    }
                }
            } else {
                for tool in tools {
                    if tool.state.is_running() {
                        let since = tool
                            .start
                            .as_ref()
                            .map(|s| s.received_at.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or(tool.received_at.as_str());
                        if !since.is_empty() {
                            let _ = state.live_clocks.bind(
                                format!("tool-elapsed-{}", tool.key),
                                since,
                                LiveClockKind::ToolElapsed,
                                state.deterministic_now_ms,
                            );
                        }
                    }
                }
            }
        }
        ChapterRow::Delegation { tool, .. } if tool.state.is_running() => {
            let since = tool
                .start
                .as_ref()
                .map(|s| s.received_at.as_str())
                .unwrap_or(tool.received_at.as_str());
            let _ = state.live_clocks.bind(
                format!("tool-elapsed-{}", tool.key),
                since,
                LiveClockKind::ToolElapsed,
                state.deterministic_now_ms,
            );
        }
        _ => {}
    }
}

fn disclosure_tag(state: DisclosureState) -> u8 {
    match state {
        DisclosureState::Closed => 0,
        DisclosureState::Open => 1,
        DisclosureState::Raw => 2,
    }
}

fn tool_state_tag(state: &ToolState) -> u8 {
    match state {
        ToolState::Running => 0,
        ToolState::Finished { .. } => 1,
        ToolState::Error { .. } => 2,
        ToolState::Stopped => 3,
    }
}

fn text_fingerprint(raw: &str) -> (usize, &[u8], &[u8]) {
    let bytes = raw.as_bytes();
    let head = &bytes[..bytes.len().min(16)];
    let tail = &bytes[bytes.len().saturating_sub(16)..];
    (bytes.len(), head, tail)
}

mod render;
use render::*;
#[allow(clippy::too_many_arguments)]
fn chapter_row_memo_version(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    row_item: &ChapterRow,
    changed_speaker: Option<&str>,
    is_last_overall: bool,
    is_live_tail: bool,
    chapter_live: bool,
    compact: bool,
) -> u64 {
    let mut hasher = DefaultHasher::new();
    compact.hash(&mut hasher);
    changed_speaker.hash(&mut hasher);
    is_last_overall.hash(&mut hasher);
    is_live_tail.hash(&mut hasher);
    chapter_live.hash(&mut hasher);
    state.capabilities_revision.hash(&mut hasher);
    state.live_clocks.width_revision().hash(&mut hasher);
    state.keys_revision().hash(&mut hasher);
    state.ui_url().hash(&mut hasher);
    state.configuration.is_some().hash(&mut hasher);
    state.projects.len().hash(&mut hasher);
    state.projects_full.len().hash(&mut hasher);
    state
        .overview
        .as_ref()
        .map(|o| o.projects().len())
        .hash(&mut hasher);
    let selected_error = run_state.selected_error.as_deref();
    // Show all adds a panel disclosure without changing the enclosing tool disclosure.
    if matches!(
        row_item,
        ChapterRow::Burst { .. } | ChapterRow::Delegation { .. }
    ) {
        run_state.disclosures.len().hash(&mut hasher);
    }

    match row_item {
        ChapterRow::Message {
            key,
            received_at,
            speaker,
            from,
            text: body,
            format,
            undelivered,
            queued,
            delivery,
            blocked,
            question,
            ..
        } => {
            0u8.hash(&mut hasher);
            key.hash(&mut hasher);
            received_at.hash(&mut hasher);
            speaker.name.hash(&mut hasher);
            match from {
                MessageFrom::Agent => 0u8,
                MessageFrom::Operator => 1u8,
            }
            .hash(&mut hasher);
            match format {
                TextFormat::Markdown => 0u8,
                TextFormat::Plain => 1u8,
            }
            .hash(&mut hasher);
            text_fingerprint(body).hash(&mut hasher);
            undelivered.hash(&mut hasher);
            queued
                .map(|q| match q {
                    QueuedFor::Parent => 0u8,
                    QueuedFor::Child => 1u8,
                })
                .hash(&mut hasher);
            delivery
                .map(|d| std::mem::discriminant(&d))
                .hash(&mut hasher);
            blocked.hash(&mut hasher);
            question.hash(&mut hasher);
            (selected_error == Some(key.as_str())).hash(&mut hasher);
        }
        ChapterRow::Note {
            key,
            received_at,
            text: body,
            tone,
            ..
        } => {
            1u8.hash(&mut hasher);
            key.hash(&mut hasher);
            received_at.hash(&mut hasher);
            text_fingerprint(body).hash(&mut hasher);
            match tone {
                NoticeTone::Plain => 0u8,
                NoticeTone::Warning => 1u8,
                NoticeTone::Failed => 2u8,
            }
            .hash(&mut hasher);
            (selected_error == Some(key.as_str())).hash(&mut hasher);
        }
        ChapterRow::Burst { key, tools, .. } => {
            2u8.hash(&mut hasher);
            key.hash(&mut hasher);
            disclosure_tag(DisclosureScope::Run.get(state, key)).hash(&mut hasher);
            (selected_error == Some(key.as_str())).hash(&mut hasher);
            tools.len().hash(&mut hasher);
            for tool in tools {
                tool.key.hash(&mut hasher);
                tool.latest_sequence.hash(&mut hasher);
                tool_state_tag(&tool.state).hash(&mut hasher);
                disclosure_tag(DisclosureScope::Run.get(state, &tool.key)).hash(&mut hasher);
                (selected_error == Some(tool.key.as_str())).hash(&mut hasher);
            }
        }
        ChapterRow::Delegation { key, tool, .. } => {
            3u8.hash(&mut hasher);
            key.hash(&mut hasher);
            tool.key.hash(&mut hasher);
            tool.latest_sequence.hash(&mut hasher);
            tool_state_tag(&tool.state).hash(&mut hasher);
            disclosure_tag(DisclosureScope::Run.get(state, &tool.key)).hash(&mut hasher);
            (selected_error == Some(key.as_str()) || selected_error == Some(tool.key.as_str()))
                .hash(&mut hasher);
            chapter.sessions.len().hash(&mut hasher);
        }
        ChapterRow::GitHubChange { key, at, change } => {
            4u8.hash(&mut hasher);
            key.hash(&mut hasher);
            at.hash(&mut hasher);
            match change {
                GitHubChangeKind::Labels(lbls) => {
                    0u8.hash(&mut hasher);
                    lbls.added.len().hash(&mut hasher);
                    lbls.removed.len().hash(&mut hasher);
                }
                GitHubChangeKind::Commented { url } => {
                    1u8.hash(&mut hasher);
                    url.hash(&mut hasher);
                }
                GitHubChangeKind::Reviewed { url, state: st } => {
                    2u8.hash(&mut hasher);
                    url.hash(&mut hasher);
                    st.hash(&mut hasher);
                }
            }
        }
        ChapterRow::BoardMove {
            key,
            at,
            from_lane,
            to_lane,
        } => {
            5u8.hash(&mut hasher);
            key.hash(&mut hasher);
            at.hash(&mut hasher);
            from_lane.hash(&mut hasher);
            to_lane.hash(&mut hasher);
        }
        ChapterRow::LoopLabels {
            key,
            at,
            moment,
            added,
            removed,
        } => {
            6u8.hash(&mut hasher);
            key.hash(&mut hasher);
            at.hash(&mut hasher);
            moment.hash(&mut hasher);
            added.len().hash(&mut hasher);
            for lbl in added {
                (lbl.name.as_str(), lbl.color.as_deref()).hash(&mut hasher);
            }
            removed.len().hash(&mut hasher);
            for lbl in removed {
                (lbl.name.as_str(), lbl.color.as_deref()).hash(&mut hasher);
            }
        }
        ChapterRow::EffectApplied {
            key,
            at,
            application_id,
            effect,
            moment,
            target,
            origin,
            state,
            failure,
        } => {
            8u8.hash(&mut hasher);
            key.hash(&mut hasher);
            at.hash(&mut hasher);
            application_id.hash(&mut hasher);
            effect.hash(&mut hasher);
            moment.hash(&mut hasher);
            target.hash(&mut hasher);
            origin.hash(&mut hasher);
            state.hash(&mut hasher);
            failure.hash(&mut hasher);
        }
        ChapterRow::ToolAction {
            key,
            at,
            application_id,
            tool,
            args,
            state,
            failure,
        } => {
            9u8.hash(&mut hasher);
            key.hash(&mut hasher);
            at.hash(&mut hasher);
            application_id.hash(&mut hasher);
            tool.hash(&mut hasher);
            hash_json_value(args, &mut hasher);
            state.hash(&mut hasher);
            failure.hash(&mut hasher);
        }
        ChapterRow::Ending {
            key,
            received_at,
            end,
            out_of_memory,
            ..
        } => {
            7u8.hash(&mut hasher);
            key.hash(&mut hasher);
            received_at.hash(&mut hasher);
            out_of_memory.is_some().hash(&mut hasher);
            (selected_error == Some(key.as_str())).hash(&mut hasher);
            detail.run.run_again.is_some().hash(&mut hasher);
            match end {
                AttemptEnd::Succeeded { message, outcome } => {
                    0u8.hash(&mut hasher);
                    outcome.hash(&mut hasher);
                    message.as_deref().map(text_fingerprint).hash(&mut hasher);
                }
                AttemptEnd::Failed {
                    report,
                    outcome,
                    salvage,
                    ..
                } => {
                    1u8.hash(&mut hasher);
                    outcome.hash(&mut hasher);
                    report.as_deref().map(text_fingerprint).hash(&mut hasher);
                    salvage.is_some().hash(&mut hasher);
                }
                AttemptEnd::Canceled { salvage } => {
                    2u8.hash(&mut hasher);
                    salvage.is_some().hash(&mut hasher);
                }
            }
        }
    }

    hasher.finish()
}

mod chapter;
use chapter::*;
#[cfg(test)]
mod tests;
