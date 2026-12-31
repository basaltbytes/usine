//! Chronological placement, 10-second label coalescing, boundary filtering, and outcome
//! deduplication of GitHub item changes inside a [`ReaderDocument`].

use std::collections::{HashMap, HashSet};

use crate::api::types::{GitHubChangeView, LabelView, RunGitHubChangesView};
use crate::transcript::document::{
    Chapter, ChapterRow, GitHubChangeKind, LabelChanges, ReaderDocument,
};
use crate::transcript::text::parse_iso_millis;

/// Maximum span (ms) between consecutive label writes that coalesce into one row.
const LABELS_IN_ONE_GO_MILLIS: i64 = 10_000;

/// Inserts each attempt's GitHub changes, operator board moves, loop label changes, loop effects,
/// and plugin tool actions into the matching chapter of `document` before the first row that
/// started after the change.
///
/// Agent GitHub changes that the attempt outcome already links to or states are omitted;
/// `BoardMove`, `LoopLabels`, `EffectApplied`, and `ToolAction` rows are always retained within
/// the loaded window.
pub fn with_github_changes(
    mut document: ReaderDocument,
    changes: &RunGitHubChangesView,
    earlier_unloaded: &HashSet<String>,
) -> ReaderDocument {
    let by_attempt: HashMap<&str, &[GitHubChangeView]> = changes
        .attempts
        .iter()
        .map(|entry| (entry.attempt_id.as_str(), entry.changes.as_slice()))
        .collect();

    for chapter in &mut document.chapters {
        if let Some(attempt_changes) = by_attempt.get(chapter.attempt_id.as_str()) {
            let unloaded = earlier_unloaded.contains(&chapter.attempt_id);
            place_in_chapter(chapter, attempt_changes, unloaded);
        }
    }
    document
}

struct PlacedRow {
    slot: usize,
    row: ChapterRow,
}

fn place_in_chapter(chapter: &mut Chapter, changes: &[GitHubChangeView], earlier_unloaded: bool) {
    if changes.is_empty() {
        return;
    }

    let outcome: Option<String> = chapter.rows.iter().find_map(|row| match row {
        ChapterRow::Ending { end, .. } => end.terminal_text().map(ToOwned::to_owned),
        _ => None,
    });

    let loaded_from: i64 = if !earlier_unloaded {
        i64::MIN
    } else {
        chapter.rows.first().map_or(i64::MAX, row_start_millis)
    };

    let row_starts: Vec<i64> = chapter.rows.iter().map(row_start_millis).collect();
    let slot_of = |at: &str| -> usize {
        let Some(at_ms) = parse_iso_millis(at) else {
            return row_starts.len();
        };
        row_starts
            .iter()
            .position(|&start| start > at_ms)
            .unwrap_or(row_starts.len())
    };

    let placed = build_change_rows(&chapter.attempt_id, changes, &slot_of);
    let mut kept_by_slot: HashMap<usize, Vec<ChapterRow>> = HashMap::new();
    let mut kept_count = 0usize;

    for PlacedRow { slot, row } in placed {
        if row_start_millis(&row) < loaded_from {
            continue;
        }
        let filtered = match row {
            ChapterRow::GitHubChange { key, at, change } => {
                unstated_github_change(outcome.as_deref(), key, at, change)
            }
            other => Some(other),
        };
        if let Some(kept) = filtered {
            kept_by_slot.entry(slot).or_default().push(kept);
            kept_count += 1;
        }
    }

    if kept_count == 0 {
        return;
    }

    let old_rows = std::mem::take(&mut chapter.rows);
    let mut new_rows = Vec::with_capacity(old_rows.len() + kept_count);
    for (slot, row) in old_rows.into_iter().enumerate() {
        if let Some(extra) = kept_by_slot.remove(&slot) {
            new_rows.extend(extra);
        }
        new_rows.push(row);
    }
    if let Some(trailing) = kept_by_slot.remove(&row_starts.len()) {
        new_rows.extend(trailing);
    }
    chapter.rows = new_rows;
}

fn build_change_rows(
    attempt_id: &str,
    changes: &[GitHubChangeView],
    slot_of: &dyn Fn(&str) -> usize,
) -> Vec<PlacedRow> {
    let mut placed: Vec<PlacedRow> = Vec::new();
    for (idx, change) in changes.iter().enumerate() {
        match change {
            GitHubChangeView::BoardMoved {
                at,
                from_lane,
                to_lane,
            } => {
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::BoardMove {
                        key: format!("board-move:{attempt_id}:{at}:{idx}"),
                        at: at.clone(),
                        from_lane: from_lane.clone(),
                        to_lane: to_lane.clone(),
                    },
                });
            }
            GitHubChangeView::LoopLabelsChanged {
                at,
                moment,
                application_id,
                target,
                added,
                removed,
            } => {
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::LoopLabels {
                        key: application_row_key("loop-labels", attempt_id, *application_id, at),
                        at: at.clone(),
                        moment: moment.clone(),
                        // Any other target is an item key.
                        opened_issue: target.as_deref().and_then(|target| target.parse().ok()),
                        added: added.clone(),
                        removed: removed.clone(),
                    },
                });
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
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::EffectApplied {
                        key: application_row_key("effect-applied", attempt_id, *application_id, at),
                        at: at.clone(),
                        application_id: *application_id,
                        effect: effect.clone(),
                        moment: moment.clone(),
                        target: target.clone(),
                        origin: origin.clone(),
                        state: state.clone(),
                        failure: failure.clone(),
                    },
                });
            }
            GitHubChangeView::ToolAction {
                application_id,
                tool,
                args,
                at,
                state,
                failure,
            } => {
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::ToolAction {
                        key: application_row_key("tool-action", attempt_id, *application_id, at),
                        at: at.clone(),
                        application_id: *application_id,
                        tool: tool.clone(),
                        args: args.clone(),
                        state: state.clone(),
                        failure: failure.clone(),
                    },
                });
            }
            GitHubChangeView::Commented { at, url } => {
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::GitHubChange {
                        key: format!("github:{url}"),
                        at: at.clone(),
                        change: GitHubChangeKind::Commented { url: url.clone() },
                    },
                });
            }
            GitHubChangeView::Reviewed { at, url, state } => {
                placed.push(PlacedRow {
                    slot: slot_of(at),
                    row: ChapterRow::GitHubChange {
                        key: format!("github:{url}"),
                        at: at.clone(),
                        change: GitHubChangeKind::Reviewed {
                            url: url.clone(),
                            state: state.clone(),
                        },
                    },
                });
            }
            GitHubChangeView::LabelAdded { at, label }
            | GitHubChangeView::LabelRemoved { at, label } => {
                let is_add = matches!(change, GitHubChangeView::LabelAdded { .. });
                let slot = slot_of(at);
                let can_join = matches!(
                    placed.last(),
                    Some(PlacedRow {
                        slot: last_slot,
                        row: ChapterRow::GitHubChange {
                            at: last_at,
                            change: GitHubChangeKind::Labels(_),
                            ..
                        }
                    }) if *last_slot == slot
                        && within_coalesce_window(last_at, at)
                );

                if can_join
                    && let Some(PlacedRow {
                        row:
                            ChapterRow::GitHubChange {
                                change: GitHubChangeKind::Labels(labels),
                                ..
                            },
                        ..
                    }) = placed.last_mut()
                {
                    if is_add {
                        labels.added.push(label.clone());
                    } else {
                        labels.removed.push(label.clone());
                    }
                } else {
                    let labels = if is_add {
                        LabelChanges {
                            removed: Vec::new(),
                            added: vec![label.clone()],
                        }
                    } else {
                        LabelChanges {
                            removed: vec![label.clone()],
                            added: Vec::new(),
                        }
                    };
                    placed.push(PlacedRow {
                        slot,
                        row: ChapterRow::GitHubChange {
                            key: format!("github:{attempt_id}:{at}:{idx}"),
                            at: at.clone(),
                            change: GitHubChangeKind::Labels(labels),
                        },
                    });
                }
            }
            GitHubChangeView::Unknown => {}
        }
    }
    placed
}

fn application_row_key(
    prefix: &str,
    attempt_id: &str,
    application_id: Option<i64>,
    at: &str,
) -> String {
    match application_id {
        Some(id) => format!("{prefix}:{attempt_id}:{id}"),
        None => format!("{prefix}:{attempt_id}:{at}"),
    }
}

fn within_coalesce_window(first_at: &str, next_at: &str) -> bool {
    match (parse_iso_millis(first_at), parse_iso_millis(next_at)) {
        (Some(first), Some(next)) => next - first <= LABELS_IN_ONE_GO_MILLIS,
        _ => false,
    }
}

fn row_start_millis(row: &ChapterRow) -> i64 {
    match row {
        ChapterRow::Message { received_at, .. } | ChapterRow::Note { received_at, .. } => {
            parse_iso_millis(received_at).unwrap_or(i64::MAX)
        }
        ChapterRow::Burst { tools, .. } => tools
            .first()
            .and_then(|t| parse_iso_millis(t.start_received_at()))
            .unwrap_or(i64::MAX),
        ChapterRow::Delegation { tool, .. } => {
            parse_iso_millis(tool.start_received_at()).unwrap_or(i64::MAX)
        }
        ChapterRow::Ending { .. } => i64::MAX,
        ChapterRow::GitHubChange { at, .. }
        | ChapterRow::BoardMove { at, .. }
        | ChapterRow::LoopLabels { at, .. }
        | ChapterRow::EffectApplied { at, .. }
        | ChapterRow::ToolAction { at, .. } => parse_iso_millis(at).unwrap_or(i64::MAX),
    }
}

fn unstated_github_change(
    outcome: Option<&str>,
    key: String,
    at: String,
    change: GitHubChangeKind,
) -> Option<ChapterRow> {
    match change {
        GitHubChangeKind::Commented { ref url } | GitHubChangeKind::Reviewed { ref url, .. } => {
            if linked_by(outcome, url) {
                None
            } else {
                Some(ChapterRow::GitHubChange { key, at, change })
            }
        }
        GitHubChangeKind::Labels(LabelChanges { removed, added }) => {
            let kept_removed: Vec<LabelView> = removed
                .into_iter()
                .filter(|label| !stated_by(outcome, "removed", &label.name))
                .collect();
            let kept_added: Vec<LabelView> = added
                .into_iter()
                .filter(|label| !stated_by(outcome, "added", &label.name))
                .collect();
            if kept_removed.is_empty() && kept_added.is_empty() {
                None
            } else {
                Some(ChapterRow::GitHubChange {
                    key,
                    at,
                    change: GitHubChangeKind::Labels(LabelChanges {
                        removed: kept_removed,
                        added: kept_added,
                    }),
                })
            }
        }
    }
}

fn linked_by(outcome: Option<&str>, url: &str) -> bool {
    let Some(text) = outcome else {
        return false;
    };
    let needle = match url.split_once('#') {
        Some((_, anchor)) if !anchor.is_empty() => anchor,
        _ => url,
    };
    text.contains(needle)
}

fn stated_by(outcome: Option<&str>, verb: &str, label_name: &str) -> bool {
    let Some(text) = outcome else {
        return false;
    };
    let cleaned = text.replace('`', "").to_lowercase();
    let needle = format!("{verb} {}", label_name.to_lowercase());
    let mut search_from = 0usize;
    while let Some(rel) = cleaned[search_from..].find(&needle) {
        let start = search_from + rel;
        let end = start + needle.len();
        let before_ok = cleaned[..start]
            .chars()
            .next_back()
            .is_none_or(|c| !is_word_char(c));
        let after_ok = cleaned[end..]
            .chars()
            .next()
            .is_none_or(|c| !is_word_char(c) && c != '-');
        if before_ok && after_ok {
            return true;
        }
        search_from = start + 1;
        while search_from < cleaned.len() && !cleaned.is_char_boundary(search_from) {
            search_from += 1;
        }
    }
    false
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}
