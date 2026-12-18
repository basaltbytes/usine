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
use crate::ui::run_parts::harness_label_for;
use crate::ui::transcript::burst::tool_burst_el;
use crate::ui::transcript::tool::DisclosureScope;
use crate::ui::transcript::rows::{
    EffectAppliedRowParams, LoopLabelsRowParams, MessageRowParams, ToolActionRowParams,
    board_move_row_el, current_activity_el, delegation_row_el, effect_applied_row_el,
    ending_row_el, github_change_row_el, loop_labels_row_el, message_row_el, note_row_el,
    prebind_current_activity_clocks, tool_action_row_el,
};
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
            "Assistant output, tool calls, and worker updates will stream here live.",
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
    hash_github_changes(params.run_state.github_changes.as_ref(), &mut version_hasher);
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
        params.filter_session_key.is_some().hash(&mut version_hasher);
        cursor.map(|c| c.before).hash(&mut version_hasher);
        is_empty_placeholder.hash(&mut version_hasher);
        visible_rows
            .first()
            .map(|(_, row)| virtual_row_key_for_chapter_row(row))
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

            items.push(TranscriptVirtualItem::Row {
                row_key: virtual_row_key_for_chapter_row(row_item),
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
    rows_list.virtual_rows(
        item_count,
        64.0,
        move |_: &AppState, i| {
            items_for_key
                .get(i)
                .map(|item| Cow::Owned(format!("vrow-{}", item.row_key())))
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
            render_virtual_item(s, detail, run_state, &doc, item, compact)
        },
    )
}

#[cfg(test)]
pub(crate) fn github_changes_version_hash(changes: Option<&RunGitHubChangesView>) -> u64 {
    let mut hasher = DefaultHasher::new();
    hash_github_changes(changes, &mut hasher);
    hasher.finish()
}

fn hash_json_value(value: &serde_json::Value, hasher: &mut DefaultHasher) {
    match value {
        serde_json::Value::Null => 0u8.hash(hasher),
        serde_json::Value::Bool(b) => (1u8, b).hash(hasher),
        serde_json::Value::Number(n) => (2u8, n).hash(hasher),
        serde_json::Value::String(s) => (3u8, s.as_str()).hash(hasher),
        serde_json::Value::Array(arr) => {
            4u8.hash(hasher);
            arr.len().hash(hasher);
            for item in arr {
                hash_json_value(item, hasher);
            }
        }
        serde_json::Value::Object(map) => {
            5u8.hash(hasher);
            map.len().hash(hasher);
            for (k, v) in map {
                k.as_str().hash(hasher);
                hash_json_value(v, hasher);
            }
        }
    }
}

fn hash_github_changes(changes: Option<&RunGitHubChangesView>, hasher: &mut DefaultHasher) {
    changes.is_some().hash(hasher);
    if let Some(gh) = changes {
        gh.attempts.len().hash(hasher);
        for attempt in &gh.attempts {
            attempt.attempt_id.hash(hasher);
            attempt.changes.len().hash(hasher);
            for change in &attempt.changes {
                match change {
                    GitHubChangeView::LabelAdded { at, label } => {
                        (0u8, at.as_str(), label.name.as_str()).hash(hasher);
                    }
                    GitHubChangeView::LabelRemoved { at, label } => {
                        (1u8, at.as_str(), label.name.as_str()).hash(hasher);
                    }
                    GitHubChangeView::Commented { at, url } => {
                        (2u8, at.as_str(), url.as_str()).hash(hasher);
                    }
                    GitHubChangeView::Reviewed { at, url, state } => {
                        (3u8, at.as_str(), url.as_str(), state.as_str()).hash(hasher);
                    }
                    GitHubChangeView::BoardMoved {
                        at,
                        from_lane,
                        to_lane,
                    } => {
                        (4u8, at.as_str(), from_lane.as_str(), to_lane.as_str()).hash(hasher);
                    }
                    GitHubChangeView::LoopLabelsChanged {
                        at,
                        moment,
                        application_id,
                        target,
                        added,
                        removed,
                    } => {
                        (
                            5u8,
                            at.as_str(),
                            moment.as_str(),
                            *application_id,
                            target.as_deref(),
                            added.len(),
                            removed.len(),
                        )
                            .hash(hasher);
                        for lbl in added {
                            (lbl.name.as_str(), lbl.color.as_deref()).hash(hasher);
                        }
                        for lbl in removed {
                            (lbl.name.as_str(), lbl.color.as_deref()).hash(hasher);
                        }
                    }
                    GitHubChangeView::EffectApplied {
                        at,
                        application_id,
                        effect,
                        moment,
                        target,
                        origin,
                        state,
                        failure,
                    } => {
                        (
                            6u8,
                            at.as_str(),
                            *application_id,
                            effect.as_str(),
                            moment.as_str(),
                            target.as_deref(),
                            origin.as_str(),
                            state.as_str(),
                            failure.as_deref(),
                        )
                            .hash(hasher);
                    }
                    GitHubChangeView::ToolAction {
                        application_id,
                        tool,
                        args,
                        at,
                        state,
                        failure,
                    } => {
                        (
                            7u8,
                            at.as_str(),
                            *application_id,
                            tool.as_str(),
                            state.as_str(),
                            failure.as_deref(),
                        )
                            .hash(hasher);
                        hash_json_value(args, hasher);
                    }
                    GitHubChangeView::Unknown => 8u8.hash(hasher),
                }
            }
        }
    }
}

fn virtual_row_key_for_chapter_row(row_item: &ChapterRow) -> String {
    match row_item {
        ChapterRow::Message { key, .. } => format!("row-msg-{key}"),
        ChapterRow::Note { key, .. } => format!("row-note-{key}"),
        ChapterRow::Burst { key, .. } => format!("burst-{key}"),
        ChapterRow::Delegation { key, .. } => format!("delegation-{key}"),
        ChapterRow::GitHubChange { key, .. } => format!("row-gh-{key}"),
        ChapterRow::BoardMove { key, .. } => format!("row-board-move-{key}"),
        ChapterRow::LoopLabels { key, .. } => format!("row-loop-labels-{key}"),
        ChapterRow::EffectApplied { key, .. } => format!("row-effect-applied-{key}"),
        ChapterRow::ToolAction { key, .. } => format!("row-tool-action-{key}"),
        ChapterRow::Ending { key, .. } => format!("row-ending-{key}"),
    }
}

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
                format!("deleg-elapsed-{}", tool.key),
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

fn render_virtual_item(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    document: &ReaderDocument,
    item: &TranscriptVirtualItem,
    compact: bool,
) -> El {
    let theme = &state.theme;
    let scope_tag = if compact { "drawer" } else { "workspace" };
    let run_id = detail.run.id.as_str();

    match item {
        TranscriptVirtualItem::ErrorBanner { row_key } => {
            let err_text = run_state.github_changes_error.as_deref().unwrap_or_default();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, err_text, || {
                col().w_full().child(
                    text(format!("GitHub changes not loaded: {err_text}"))
                        .key(row_key.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0)
                        .wrap()
                        .w_full(),
                )
            })
        }
        TranscriptVirtualItem::ChapterHeader {
            row_key,
            chapter_idx,
            has_top_divider,
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(48.0);
            };
            let mut hasher = DefaultHasher::new();
            compact.hash(&mut hasher);
            has_top_divider.hash(&mut hasher);
            chapter.attempt_id.hash(&mut hasher);
            chapter.attempt_number.hash(&mut hasher);
            chapter.state_label.hash(&mut hasher);
            chapter.live.hash(&mut hasher);
            chapter.span_ms.hash(&mut hasher);
            chapter.started_at.hash(&mut hasher);
            chapter.ended_at.hash(&mut hasher);
            chapter.sessions.len().hash(&mut hasher);
            state.capabilities_revision.hash(&mut hasher);
            if !compact {
                for sess in &chapter.sessions {
                    if sess.session.is_child()
                        && let Some(sid) = sess.session.id()
                    {
                        let dkey = format!("child-prompt:{}:{sid}", chapter.attempt_id);
                        disclosure_tag(
                            run_state
                                .disclosures
                                .get(&dkey)
                                .copied()
                                .unwrap_or(DisclosureState::Closed),
                        )
                        .hash(&mut hasher);
                    }
                }
                let task_key = format!("attempt-task:{}", chapter.attempt_id);
                disclosure_tag(
                    run_state
                        .disclosures
                        .get(&task_key)
                        .copied()
                        .unwrap_or(DisclosureState::Closed),
                )
                .hash(&mut hasher);
            }
            let rev = hasher.finish();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, rev, || {
                col().w_full().child(chapter_header_el(
                    state,
                    detail,
                    run_state,
                    chapter,
                    compact,
                    *has_top_divider,
                    theme,
                ))
            })
        }
        TranscriptVirtualItem::SessionFilterBanner {
            row_key,
            chapter_idx,
            session_key,
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(36.0);
            };
            let session_label = chapter
                .sessions
                .iter()
                .find(|s| s.key == *session_key)
                .map(session_display_name)
                .unwrap_or_else(|| "Session".to_owned());
            let aid = chapter.attempt_id.clone();
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(
                memo_id,
                (
                    chapter.attempt_id.as_str(),
                    session_key.as_str(),
                    session_label.as_str(),
                ),
                || {
                    col().w_full().child(
                        row()
                            .key(row_key.clone())
                            .w_full()
                            .px(10.0)
                            .py(6.0)
                            .gap(8.0)
                            .center_y()
                            .justify_between()
                            .radius(theme.kit.radius.sm)
                            .fill(theme.colors.mauve.alpha(0.10))
                            .border(1.0, theme.colors.mauve.alpha(0.30))
                            .child(
                                text(format!("Filtered to session: {session_label}"))
                                    .font(theme.kit.ty.small_medium)
                                    .color(theme.colors.text),
                            )
                            .child(
                                Button::new("Show all in attempt")
                                    .variant(ButtonVariant::GhostMuted)
                                    .control_size(ControlSize::Small)
                                    .on_press(move |s: &mut AppState| {
                                        if let Some(rs) = s.active_run.as_mut() {
                                            rs.selection = Some(OutlineSelection::Attempt {
                                                attempt_id: aid.clone(),
                                                anchor: None,
                                            });
                                        }
                                    })
                                    .build(&theme.kit)
                                    .key(format!("session-filter-clear-{}", chapter.attempt_id)),
                            ),
                    )
                },
            )
        }
        TranscriptVirtualItem::LoadEarlier {
            row_key,
            attempt_id,
            before,
        } => {
            let rid = detail.run.id.clone();
            let aid = attempt_id.clone();
            let before_seq = *before;
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, (attempt_id.as_str(), before_seq, compact), || {
                col().w_full().child(
                    row().key(row_key.clone()).w_full().justify_center().child(
                        Button::new("Load earlier transcript")
                            .icon(&icons::REFRESH)
                            .variant(ButtonVariant::Neutral)
                            .control_size(if compact {
                                ControlSize::Small
                            } else {
                                ControlSize::Regular
                            })
                            .on_press(move |s: &mut AppState| {
                                s.send(AppCommand::LoadEarlierTranscript {
                                    run_id: rid.clone(),
                                    attempt_id: aid.clone(),
                                    before: before_seq,
                                });
                            })
                            .build(&theme.kit)
                            .key(format!("load-earlier-{attempt_id}")),
                    ),
                )
            })
        }
        TranscriptVirtualItem::EmptyChapter {
            row_key,
            attempt_id,
        } => {
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, attempt_id.as_str(), || {
                col().w_full().child(
                    text("No activity recorded")
                        .key(row_key.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                )
            })
        }
        TranscriptVirtualItem::Row {
            row_key,
            chapter_idx,
            row_idx,
            changed_speaker,
            is_last_overall,
            is_live_tail,
            chapter_live,
        } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(64.0);
            };
            let Some(row_item) = chapter.rows.get(*row_idx) else {
                return el().w_full().h(64.0);
            };
            let build_row = || {
                let inner = render_chapter_row(
                    state,
                    detail,
                    run_state,
                    chapter,
                    row_item,
                    changed_speaker.as_deref(),
                    *is_last_overall,
                    *is_live_tail,
                    compact,
                    theme,
                );
                let mut wrapped = col().w_full().child(inner);
                if matches!(row_item, ChapterRow::Burst { .. }) {
                    wrapped = wrapped.fold_glide(Spring::new(0.18, 0.0));
                }
                if *chapter_live && !matches!(row_item, ChapterRow::Burst { .. }) {
                    wrapped = wrapped.arrives_whole();
                }
                wrapped
            };

            // Bypass memoization on the single active streaming tail message so live token deltas
            // render immediately without hashing growing Markdown buffers.
            if *is_live_tail && matches!(row_item, ChapterRow::Message { .. }) {
                return build_row();
            }

            let rev = chapter_row_memo_version(
                state,
                detail,
                run_state,
                chapter,
                row_item,
                changed_speaker.as_deref(),
                *is_last_overall,
                *is_live_tail,
                *chapter_live,
                compact,
            );
            let memo_id = format!("tx-{scope_tag}-{run_id}-{row_key}");
            memo(memo_id, rev, build_row)
        }
        TranscriptVirtualItem::LiveActivity { chapter_idx, .. } => {
            let Some(chapter) = document.chapters.get(*chapter_idx) else {
                return el().w_full().h(64.0);
            };
            col()
                .w_full()
                .child(current_activity_el(chapter, state, theme))
                .arrives_whole()
        }
    }
}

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
    state.configuration.is_some().hash(&mut hasher);
    state.projects.len().hash(&mut hasher);
    state.projects_full.len().hash(&mut hasher);
    state
        .overview
        .as_ref()
        .map(|o| o.projects().len())
        .hash(&mut hasher);
    let selected_error = run_state.selected_error.as_deref();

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

#[allow(clippy::too_many_arguments)]
fn render_chapter_row(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    row_item: &ChapterRow,
    changed_speaker: Option<&str>,
    is_last_overall: bool,
    is_live_tail: bool,
    compact: bool,
    theme: &UsineTheme,
) -> El {
    let selected_error = run_state.selected_error.as_deref();
    let repo = detail.run.repository.as_str();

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
        } => message_row_el(MessageRowParams {
            key,
            received_at,
            speaker_name: &speaker.name,
            show_speaker: changed_speaker.is_some(),
            from: *from,
            body,
            format: *format,
            undelivered: *undelivered,
            queued: *queued,
            delivery: *delivery,
            blocked: *blocked,
            question: *question,
            is_live_tail: is_live_tail && *from == MessageFrom::Agent,
            compact,
            repository: repo,
            state,
            selected_error,
            theme,
        }),
        ChapterRow::Note {
            key,
            received_at,
            text: body,
            tone,
            ..
        } => note_row_el(
            key,
            received_at,
            changed_speaker,
            body,
            *tone,
            selected_error,
            theme,
        ),
        ChapterRow::Burst { key, tools, .. } => {
            tool_burst_el(key, tools, changed_speaker, DisclosureScope::Run, state, theme)
        }
        ChapterRow::Delegation { key, tool, .. } => delegation_row_el(
            key,
            tool,
            changed_speaker,
            chapter,
            run_state,
            state,
            compact,
            theme,
        ),
        ChapterRow::GitHubChange { key, at, change } => {
            github_change_row_el(key, at, change, repo, state, theme)
        }
        ChapterRow::BoardMove {
            key,
            at,
            from_lane,
            to_lane,
        } => board_move_row_el(key, at, from_lane, to_lane, theme),
        ChapterRow::LoopLabels {
            key,
            at,
            moment,
            added,
            removed,
        } => loop_labels_row_el(LoopLabelsRowParams {
            key,
            at,
            moment,
            added,
            removed,
            repository: repo,
            state,
            theme,
        }),
        ChapterRow::EffectApplied {
            key,
            at,
            effect,
            moment,
            target,
            state: effect_state,
            failure,
            ..
        } => effect_applied_row_el(EffectAppliedRowParams {
            key,
            at,
            effect,
            moment,
            target: target.as_deref(),
            state: effect_state,
            failure: failure.as_deref(),
            theme,
        }),
        ChapterRow::ToolAction {
            key,
            at,
            tool,
            args,
            state: action_state,
            failure,
            ..
        } => tool_action_row_el(ToolActionRowParams {
            key,
            at,
            tool,
            args,
            state: action_state,
            failure: failure.as_deref(),
            theme,
        }),
        ChapterRow::Ending {
            key,
            received_at,
            end,
            out_of_memory,
            ..
        } => ending_row_el(
            key,
            received_at.as_deref(),
            end,
            out_of_memory.as_ref(),
            &detail.run,
            is_last_overall,
            selected_error,
            state,
            theme,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn chapter_header_el(
    state: &AppState,
    detail: &RunDetailView,
    run_state: &RunState,
    chapter: &Chapter,
    compact: bool,
    has_top_divider: bool,
    theme: &UsineTheme,
) -> El {
    let title = match chapter.attempt_number {
        Some(n) => format!("Attempt {n}"),
        None => "Attempt".to_owned(),
    };
    let state_key = chapter_state_key(chapter);

    let mut title_row = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .child(
            row()
                .gap(7.0)
                .center_y()
                .child(state_dot(state_key, theme))
                .child(
                    text(title)
                        .font(if compact {
                            theme.kit.ty.ui_medium
                        } else {
                            theme.heading_lg()
                        })
                        .color(theme.colors.text),
                )
                .child(
                    text(chapter.state_label.clone())
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext0),
                ),
        );

    let mut times = row().gap(8.0).center_y();
    if let Some(started) = chapter.started_at.as_deref() {
        times = times.child(
            text(day_time_label(started))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(format!("Started {}", full_time_label(started))),
        );
    }
    if chapter.live
        && let Some(started) = chapter.started_at.as_deref()
    {
        let handle = state.live_clocks.bind(
            format!("chapter-elapsed-{}", chapter.attempt_id),
            started,
            LiveClockKind::ToolElapsed,
            state.deterministic_now_ms,
        );
        times = times.child(
            text(LiveClockKind::ToolElapsed.placeholder())
                .align(Align::End)
                .font(theme.mono_sm())
                .color(theme.colors.run_active)
                .live_text(&handle),
        );
    } else if let Some(ms) = chapter.span_ms {
        times = times.child(
            text(duration_label_web(ms))
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    } else if let Some(ended) = chapter.ended_at.as_deref() {
        times = times.child(
            text(day_time_label(ended))
                .font(theme.mono_sm())
                .color(theme.colors.overlay0)
                .help(format!("Ended {}", full_time_label(ended))),
        );
    }
    title_row = title_row.child(times);

    let mut meta = row().w_full().gap(10.0).center_y().flex_wrap();
    if let Some(attempt) = &chapter.attempt {
        // Worker badge
        meta = meta.child(
            row()
                .h(20.0)
                .px(7.0)
                .gap(5.0)
                .center_y()
                .radius(theme.kit.radius.xs)
                .fill(theme.colors.surface0)
                .border(1.0, theme.colors.border_subtle)
                .child(
                    text("Worker")
                        .font(theme.kit.ty.small)
                        .color(theme.colors.overlay0),
                )
                .child(
                    text(attempt.worker.clone())
                        .font(theme.mono_sm())
                        .color(theme.colors.sapphire),
                ),
        );

        // Brain spec with dynamic harness label
        let h_label = harness_label_for(state, &attempt.brain.harness);
        let brain_summary = format!(
            "{} on {h_label} · {} ({})",
            attempt.agent, attempt.brain.model, attempt.brain.effort
        );
        meta = meta.child(
            text(brain_summary)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );

        if let Some(start) = &attempt.start {
            meta = meta.child(
                text(start.label())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
        }

        if let Some(reattached) = attempt.reattached_at.as_deref() {
            meta = meta.child(
                row()
                    .h(18.0)
                    .px(6.0)
                    .center_y()
                    .radius(999.0)
                    .fill(theme.colors.warning.alpha(0.14))
                    .border(1.0, theme.colors.warning.alpha(0.32))
                    .help(format!("Reattached {}", full_time_label(reattached)))
                    .child(
                        text("Reattached")
                            .font(theme.kit.ty.small_medium)
                            .color(theme.colors.warning),
                    ),
            );
        }

        if attempt.operator_intervened {
            meta = meta.child(
                text("Operator intervened")
                    .font(theme.kit.ty.small)
                    .color(theme.colors.mauve),
            );
        }
    }

    if let ChapterParent::Model(model) = &chapter.parent_info {
        let parent_sess = chapter.sessions.iter().find(|s| s.session.is_parent());
        let parent_text = match parent_sess.and_then(|s| s.session.brain()) {
            Some(brain) => format!(
                "Parent on {} · {model}",
                harness_label_for(state, &brain.harness)
            ),
            None => format!("Parent model · {model}"),
        };
        meta = meta.child(
            text(parent_text)
                .font(theme.mono_sm())
                .color(theme.colors.subtext0),
        );
    }

    let mut header = col()
        .key(format!("chapter-header-{}", chapter.attempt_id))
        .w_full()
        .gap(6.0)
        .pb(6.0)
        .child(title_row)
        .child(meta);
    if has_top_divider {
        header = header
            .pt(14.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
    }

    // Collapsible child session prompts and modified attempt task in workspace mode.
    if !compact {
        for sess in &chapter.sessions {
            if sess.session.is_child()
                && let Some(prompt_text) = sess.prompt.as_deref().filter(|p| !p.trim().is_empty())
                && let Some(sid) = sess.session.id()
            {
                let dkey = format!("child-prompt:{}:{sid}", chapter.attempt_id);
                let label = format!("Prompt received by {} ({sid})", sess.session.agent());
                header = header.child(collapsible_meta_text(
                    &dkey,
                    &label,
                    prompt_text,
                    false,
                    run_state,
                    theme,
                ));
            }
        }
        if let Some(attempt) = &chapter.attempt
            && !attempt.task.trim().is_empty()
            && attempt.task != detail.run.task
        {
            let dkey = format!("attempt-task:{}", chapter.attempt_id);
            header = header.child(collapsible_meta_text(
                &dkey,
                "Task used by this attempt",
                &attempt.task,
                true,
                run_state,
                theme,
            ));
        }
    }

    header
}

fn collapsible_meta_text(
    disclosure_key: &str,
    label: &str,
    body: &str,
    as_markdown: bool,
    run_state: &RunState,
    theme: &UsineTheme,
) -> El {
    let open = run_state
        .disclosures
        .get(disclosure_key)
        .copied()
        .unwrap_or(DisclosureState::Closed)
        != DisclosureState::Closed;
    let dkey = disclosure_key.to_owned();

    let trigger = row()
        .key(format!("meta-toggle-{disclosure_key}"))
        .px(6.0)
        .py(4.0)
        .gap(5.0)
        .center_y()
        .radius(theme.kit.radius.xs)
        .hover(theme.colors.surface0.alpha(0.60))
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(rs) = s.active_run.as_mut() {
                let current = rs
                    .disclosures
                    .get(&dkey)
                    .copied()
                    .unwrap_or(DisclosureState::Closed);
                let next = if current == DisclosureState::Closed {
                    DisclosureState::Open
                } else {
                    DisclosureState::Closed
                };
                rs.disclosures.insert(dkey.clone(), next);
            }
        })
        .child(
            icon(
                if open {
                    &icons::CHEVRON_DOWN
                } else {
                    &icons::CHEVRON_RIGHT
                },
                11.0,
            )
            .color(theme.colors.subtext0),
        )
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext0)
                .truncate()
                .shrink(),
        );

    let mut block = col().w_full().gap(4.0).child(trigger);
    if open {
        let content = if as_markdown {
            col().w_full().child(
                Markdown::new(body)
                    .scroll_wide(true)
                    .selectable(true)
                    .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_external_url(s, url, tx))
                    .build(&theme.kit)
                    .key(format!("meta-md-{disclosure_key}")),
            )
        } else {
            text(body.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.subtext1)
                .wrap()
                .w_full()
        };
        block = block.child(
            col()
                .w_full()
                .padding(10.0)
                .radius(theme.kit.radius.sm)
                .fill(theme.colors.mantle)
                .border(1.0, theme.colors.border_subtle)
                .child(content),
        );
    }
    block
}

fn row_speaker_ref(row: &ChapterRow) -> Option<&Speaker> {
    match row {
        ChapterRow::Message { speaker, .. }
        | ChapterRow::Burst { speaker, .. }
        | ChapterRow::Delegation { speaker, .. } => Some(speaker),
        ChapterRow::Note { speaker, .. } | ChapterRow::Ending { speaker, .. } => speaker.as_ref(),
        ChapterRow::GitHubChange { .. }
        | ChapterRow::BoardMove { .. }
        | ChapterRow::LoopLabels { .. }
        | ChapterRow::EffectApplied { .. }
        | ChapterRow::ToolAction { .. } => None,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use serde_json::json;
    use usine_rune_core::api::types::{
        AgentBrain, AttemptGitHubChangesView, AttemptView, GitHubChangeView, LabelView, RunCan,
        RunDetailView, RunDurationView, RunGitHubChangesView, RunStateView, RunUsageView, RunView,
        TranscriptEventView,
    };
    use usine_rune_core::transcript::{ChapterRow, build_chapters};

    use super::{
        ConversationParams, chapter_row_memo_version, conversation_view,
        github_changes_version_hash,
    };
    use crate::state::{AppState, RunState};
    use crate::ui::transcript::reader_document_for;

    fn sample_detail() -> RunDetailView {
        let brain = AgentBrain {
            harness: "demo-harness".to_owned(),
            model: "model-alpha".to_owned(),
            effort: "medium".to_owned(),
        };
        RunDetailView {
            run: RunView {
                id: "run-eff-1".to_owned(),
                item_key: "acme/repo#7".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/ship".to_owned(),
                repository: "acme/repo".to_owned(),
                agent: "worker-agent".to_owned(),
                agent_brain: brain.clone(),
                state: RunStateView::from("Succeeded"),
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                provider_retry: None,
                machine_wait: None,
                loop_paused: false,
                opened_at: "2026-12-09T01:00:00Z".to_owned(),
                closed_at: Some("2026-12-09T01:01:00Z".to_owned()),
                task: "Ship release".to_owned(),
                attempts: vec![AttemptView {
                    id: "att-1".to_owned(),
                    number: 1,
                    worker: "worker-1".to_owned(),
                    worker_access: None,
                    brain,
                    task: "Ship release".to_owned(),
                    agent: "worker-agent".to_owned(),
                    operator_intervened: false,
                    started_at: "2026-12-09T01:00:01Z".to_owned(),
                    outcome: None,
                    ended_at: Some("2026-12-09T01:00:55Z".to_owned()),
                    salvage: None,
                    start: None,
                    reattached_at: None,
                    out_of_memory: None,
                }],
                approval: None,
                approval_reason: None,
                run_again: None,
                result_message: None,
                pull_request_url: None,
                failure_unresolved: false,
                can: RunCan::default(),
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            personal_token: None,
            event_dedup_key: "dedup-eff-1".to_owned(),
            event_payload: serde_json::Value::Null,
            transcript: vec![TranscriptEventView {
                sequence: 1,
                attempt_id: "att-1".to_owned(),
                received_at: "2026-12-09T01:00:02Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({ "_tag": "Started" }),
            }],
            session_state: Vec::new(),
            earlier_transcript: Vec::new(),
            worker: Some("worker-1".to_owned()),
            settled_item_state: None,
            duration: RunDurationView::default(),
            usage: RunUsageView::default(),
            unconfirmed_stop: None,
            machine: None,
        }
    }

    #[test]
    fn hash_and_row_fingerprint_invalidate_on_live_effect_and_tool_state_transitions() {
        let wrap = |change: GitHubChangeView| RunGitHubChangesView {
            attempts: vec![AttemptGitHubChangesView {
                attempt_id: "att-1".to_owned(),
                changes: vec![change],
            }],
        };

        let pending = wrap(GitHubChangeView::EffectApplied {
            at: "2026-12-09T01:00:05Z".to_owned(),
            application_id: Some(42),
            effect: "notify.webhook".to_owned(),
            moment: "ci_green".to_owned(),
            target: Some("acme/repo#2".to_owned()),
            origin: "ci".to_owned(),
            state: "pending".to_owned(),
            failure: None,
        });
        let applying = wrap(GitHubChangeView::EffectApplied {
            at: "2026-12-09T01:00:05Z".to_owned(),
            application_id: Some(42),
            effect: "notify.webhook".to_owned(),
            moment: "ci_green".to_owned(),
            target: Some("acme/repo#2".to_owned()),
            origin: "ci".to_owned(),
            state: "applying".to_owned(),
            failure: None,
        });
        let failed = wrap(GitHubChangeView::EffectApplied {
            at: "2026-12-09T01:00:05Z".to_owned(),
            application_id: Some(42),
            effect: "notify.webhook".to_owned(),
            moment: "ci_green".to_owned(),
            target: Some("acme/repo#2".to_owned()),
            origin: "ci".to_owned(),
            state: "failed".to_owned(),
            failure: Some("HTTP 500".to_owned()),
        });

        let h_pending = github_changes_version_hash(Some(&pending));
        let h_applying = github_changes_version_hash(Some(&applying));
        let h_failed = github_changes_version_hash(Some(&failed));
        assert_ne!(h_pending, h_applying);
        assert_ne!(h_applying, h_failed);

        let tool_a = wrap(GitHubChangeView::ToolAction {
            application_id: Some(50),
            tool: "alerts.post".to_owned(),
            args: json!({ "channel": "#ops", "count": 1 }),
            at: "2026-12-09T01:00:06Z".to_owned(),
            state: "pending".to_owned(),
            failure: None,
        });
        let tool_b = wrap(GitHubChangeView::ToolAction {
            application_id: Some(50),
            tool: "alerts.post".to_owned(),
            args: json!({ "channel": "#ops", "count": 2 }),
            at: "2026-12-09T01:00:06Z".to_owned(),
            state: "pending".to_owned(),
            failure: None,
        });
        let tool_c = wrap(GitHubChangeView::ToolAction {
            application_id: Some(50),
            tool: "alerts.post".to_owned(),
            args: json!({ "channel": "#ops", "count": 2 }),
            at: "2026-12-09T01:00:06Z".to_owned(),
            state: "applied".to_owned(),
            failure: None,
        });
        assert_ne!(
            github_changes_version_hash(Some(&tool_a)),
            github_changes_version_hash(Some(&tool_b))
        );
        assert_ne!(
            github_changes_version_hash(Some(&tool_b)),
            github_changes_version_hash(Some(&tool_c))
        );

        let labels_a = wrap(GitHubChangeView::LoopLabelsChanged {
            at: "2026-12-09T01:00:07Z".to_owned(),
            moment: "succeeded".to_owned(),
            application_id: Some(60),
            target: Some("acme/repo#7".to_owned()),
            added: vec![LabelView {
                name: "done".to_owned(),
                color: None,
                description: None,
            }],
            removed: Vec::new(),
        });
        let labels_b = wrap(GitHubChangeView::LoopLabelsChanged {
            at: "2026-12-09T01:00:07Z".to_owned(),
            moment: "succeeded".to_owned(),
            application_id: Some(61),
            target: Some("acme/repo#8".to_owned()),
            added: vec![LabelView {
                name: "done".to_owned(),
                color: None,
                description: None,
            }],
            removed: Vec::new(),
        });
        assert_ne!(
            github_changes_version_hash(Some(&labels_a)),
            github_changes_version_hash(Some(&labels_b))
        );

        let state = AppState::new(PathBuf::from("/tmp/usine-conv-hash-test"), None);
        let detail = sample_detail();
        let run_state = RunState::from_detail(detail.clone());
        let doc = build_chapters(
            &detail.transcript,
            &detail.session_state,
            &detail.run.attempts,
            &HashSet::new(),
            &|h| h.to_owned(),
        );
        let chapter = &doc.chapters[0];

        let row_pending = ChapterRow::EffectApplied {
            key: "effect-applied:att-1:42".to_owned(),
            at: "2026-12-09T01:00:05Z".to_owned(),
            application_id: Some(42),
            effect: "notify.webhook".to_owned(),
            moment: "ci_green".to_owned(),
            target: Some("acme/repo#2".to_owned()),
            origin: "ci".to_owned(),
            state: "pending".to_owned(),
            failure: None,
        };
        let row_applied = ChapterRow::EffectApplied {
            key: "effect-applied:att-1:42".to_owned(),
            at: "2026-12-09T01:00:05Z".to_owned(),
            application_id: Some(42),
            effect: "notify.webhook".to_owned(),
            moment: "ci_green".to_owned(),
            target: Some("acme/repo#2".to_owned()),
            origin: "ci".to_owned(),
            state: "applied".to_owned(),
            failure: None,
        };
        assert_ne!(
            chapter_row_memo_version(
                &state,
                &detail,
                &run_state,
                chapter,
                &row_pending,
                None,
                true,
                false,
                false,
                false,
            ),
            chapter_row_memo_version(
                &state,
                &detail,
                &run_state,
                chapter,
                &row_applied,
                None,
                true,
                false,
                false,
                false,
            ),
        );

        let tool_row_applying = ChapterRow::ToolAction {
            key: "tool-action:att-1:50".to_owned(),
            at: "2026-12-09T01:00:06Z".to_owned(),
            application_id: Some(50),
            tool: "alerts.post".to_owned(),
            args: json!({ "channel": "#ops" }),
            state: "applying".to_owned(),
            failure: None,
        };
        let tool_row_failed = ChapterRow::ToolAction {
            key: "tool-action:att-1:50".to_owned(),
            at: "2026-12-09T01:00:06Z".to_owned(),
            application_id: Some(50),
            tool: "alerts.post".to_owned(),
            args: json!({ "channel": "#ops" }),
            state: "failed".to_owned(),
            failure: Some("HTTP 403".to_owned()),
        };
        assert_ne!(
            chapter_row_memo_version(
                &state,
                &detail,
                &run_state,
                chapter,
                &tool_row_applying,
                None,
                true,
                false,
                false,
                false,
            ),
            chapter_row_memo_version(
                &state,
                &detail,
                &run_state,
                chapter,
                &tool_row_failed,
                None,
                true,
                false,
                false,
                false,
            ),
        );
    }

    #[test]
    fn conversation_view_renders_effect_applied_tool_action_and_closing_loop_labels() {
        let detail = sample_detail();
        let changes = RunGitHubChangesView {
            attempts: vec![AttemptGitHubChangesView {
                attempt_id: "att-1".to_owned(),
                changes: vec![
                    GitHubChangeView::EffectApplied {
                        at: "2026-12-09T01:00:05Z".to_owned(),
                        application_id: Some(42),
                        effect: "notify.webhook".to_owned(),
                        moment: "ci_green".to_owned(),
                        target: Some("acme/repo#2".to_owned()),
                        origin: "ci".to_owned(),
                        state: "applied".to_owned(),
                        failure: None,
                    },
                    GitHubChangeView::ToolAction {
                        application_id: Some(43),
                        tool: "alerts.post".to_owned(),
                        args: json!({ "channel": "#eng", "text": "Ready" }),
                        at: "2026-12-09T01:00:06Z".to_owned(),
                        state: "failed".to_owned(),
                        failure: Some("HTTP 403".to_owned()),
                    },
                    GitHubChangeView::LoopLabelsChanged {
                        at: "2026-12-09T01:00:07Z".to_owned(),
                        moment: "handed_off".to_owned(),
                        application_id: Some(44),
                        target: Some("acme/repo#7".to_owned()),
                        added: vec![LabelView {
                            name: "fix-queued".to_owned(),
                            color: Some("d93f0b".to_owned()),
                            description: None,
                        }],
                        removed: Vec::new(),
                    },
                ],
            }],
        };

        let mut run_state = RunState::from_detail(detail);
        run_state.github_changes = Some(changes);

        let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-render-test"), None);
        state.active_run = Some(run_state);

        fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let Some(rs) = s.active_run.as_ref() else {
                return col();
            };
            let Some(det) = rs.detail.as_ref() else {
                return col();
            };
            let doc = reader_document_for(det, rs, s);
            col().w(900.0).h(640.0).padding(12.0).child(conversation_view(
                ConversationParams {
                    state: s,
                    detail: det,
                    run_state: rs,
                    document: &doc,
                    compact: false,
                    filter_attempt_id: None,
                    filter_session_key: None,
                    theme: &s.theme,
                },
            ))
        }

        let mut rt = Runtime::new(state, test_view, (920.0, 660.0), Env::new(true, 1.0));
        rt.set_paint_keep_strict(true);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        assert_eq!(rt.paint_keep_mismatches(), 0);
        assert!(rt.find("row-effect-applied-effect-applied:att-1:42").is_some());
        assert!(rt.find("row-tool-action-tool-action:att-1:43").is_some());
        assert!(rt.find("row-loop-labels-loop-labels:att-1:44").is_some());

        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
        assert!(
            texts
                .iter()
                .any(|t| t == "Applied · notify.webhook · acme/repo#2 · when CI passed")
        );
        assert!(texts.iter().any(|t| t == "Failed · alerts.post"));
        assert!(texts.iter().any(|t| t == "when the fix run took over"));
    }
}
