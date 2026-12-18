use super::words::compute_word_diff;
use super::{
    FileContentResolution, GapExpansion, GapPosition, HunkGap, HunkRange, SplitCell, SplitCellKind,
    SplitDiffRow, UnifiedDiffRow, parse_hunk_header,
};
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Diff Row Construction, Context Gap Expansion & Word-Diff Highlights
// ---------------------------------------------------------------------------

enum RawHunkLine {
    Context(String),
    Added(String),
    Removed(String),
    Meta(String),
}

struct ParsedHunk {
    header: String,
    range: HunkRange,
    lines: Vec<RawHunkLine>,
}

fn parse_unified_hunks(unified: &str) -> (Vec<ParsedHunk>, Vec<String>) {
    let raw_lines: Vec<&str> = unified
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect();
    let Some(first_hunk) = raw_lines
        .iter()
        .position(|line| parse_hunk_header(line).is_some())
    else {
        let meta = raw_lines
            .into_iter()
            .filter(|line| !line.is_empty())
            .map(ToOwned::to_owned)
            .collect();
        return (Vec::new(), meta);
    };

    let mut hunks = Vec::new();
    let mut i = first_hunk;

    while i < raw_lines.len() {
        let line = raw_lines[i];
        if line.is_empty() && i + 1 == raw_lines.len() {
            break;
        }
        let Some(range) = parse_hunk_header(line) else {
            i += 1;
            continue;
        };
        let header = line.to_owned();
        i += 1;

        let mut lines = Vec::new();
        let mut old_seen: u64 = 0;
        let mut new_seen: u64 = 0;

        while i < raw_lines.len() {
            let entry = raw_lines[i];
            if parse_hunk_header(entry).is_some() {
                break;
            }
            if entry.is_empty()
                && i + 1 == raw_lines.len()
                && old_seen >= range.old_count
                && new_seen >= range.new_count
            {
                i += 1;
                break;
            }
            if entry.starts_with('\\') {
                lines.push(RawHunkLine::Meta(entry.to_owned()));
                i += 1;
                continue;
            }
            if old_seen >= range.old_count && new_seen >= range.new_count {
                break;
            }
            match entry.as_bytes().first().copied() {
                Some(b'+') => {
                    lines.push(RawHunkLine::Added(entry[1..].to_owned()));
                    new_seen = new_seen.saturating_add(1);
                }
                Some(b'-') => {
                    lines.push(RawHunkLine::Removed(entry[1..].to_owned()));
                    old_seen = old_seen.saturating_add(1);
                }
                Some(b' ') => {
                    lines.push(RawHunkLine::Context(entry[1..].to_owned()));
                    old_seen = old_seen.saturating_add(1);
                    new_seen = new_seen.saturating_add(1);
                }
                None => {
                    lines.push(RawHunkLine::Context(String::new()));
                    old_seen = old_seen.saturating_add(1);
                    new_seen = new_seen.saturating_add(1);
                }
                _ => {
                    lines.push(RawHunkLine::Meta(entry.to_owned()));
                }
            }
            i += 1;
        }

        hunks.push(ParsedHunk {
            header,
            range,
            lines,
        });
    }

    (hunks, Vec::new())
}

fn content_lines(content: &str) -> Vec<&str> {
    if content.is_empty() {
        return Vec::new();
    }
    let trimmed = content.strip_suffix('\n').unwrap_or(content);
    trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// Builds synchronized unified and split diff rows from `unified`, computing UTF-8-safe inline
/// word-diff highlight spans on paired removed/added lines and expanding hidden context lines
/// from `resolution` according to `expansions`.
pub fn build_file_diff_rows(
    unified: &str,
    resolution: &FileContentResolution,
    expansions: &HashMap<usize, GapExpansion>,
) -> (Vec<UnifiedDiffRow>, Vec<SplitDiffRow>) {
    let (hunks, orphan_meta) = parse_unified_hunks(unified);
    if hunks.is_empty() {
        let u = orphan_meta
            .iter()
            .cloned()
            .map(UnifiedDiffRow::Meta)
            .collect();
        let s = orphan_meta.into_iter().map(SplitDiffRow::Meta).collect();
        return (u, s);
    }

    let (whole_old, whole_new) = match resolution {
        FileContentResolution::Whole { old, new } => (
            old.as_deref().map(content_lines),
            new.as_deref().map(content_lines),
        ),
        FileContentResolution::Loadable { .. } | FileContentResolution::LeftOut(_) => (None, None),
    };

    let mut unified_rows = Vec::new();
    let mut split_rows = Vec::new();
    let mut next_gap_index: usize = 0;

    let mut prev_after_old: u64 = 1;
    let mut prev_after_new: u64 = 1;

    for (hunk_idx, hunk) in hunks.iter().enumerate() {
        let before_old_end = if hunk.range.old_count == 0 {
            hunk.range.old_start
        } else {
            hunk.range.old_start.saturating_sub(1)
        };
        let before_new_end = if hunk.range.new_count == 0 {
            hunk.range.new_start
        } else {
            hunk.range.new_start.saturating_sub(1)
        };

        if hunk_idx == 0 {
            let leading = usize::try_from(before_old_end.min(before_new_end)).unwrap_or(usize::MAX);
            if leading > 0 {
                emit_gap(
                    &mut next_gap_index,
                    GapPosition::Leading,
                    1,
                    1,
                    leading,
                    whole_old.as_deref(),
                    whole_new.as_deref(),
                    expansions,
                    &mut unified_rows,
                    &mut split_rows,
                );
            }
        } else if before_old_end >= prev_after_old && before_new_end >= prev_after_new {
            let old_hidden = before_old_end
                .saturating_sub(prev_after_old)
                .saturating_add(1);
            let new_hidden = before_new_end
                .saturating_sub(prev_after_new)
                .saturating_add(1);
            let hidden = usize::try_from(old_hidden.min(new_hidden)).unwrap_or(usize::MAX);
            if hidden > 0 {
                emit_gap(
                    &mut next_gap_index,
                    GapPosition::Between,
                    prev_after_old,
                    prev_after_new,
                    hidden,
                    whole_old.as_deref(),
                    whole_new.as_deref(),
                    expansions,
                    &mut unified_rows,
                    &mut split_rows,
                );
            }
        }

        unified_rows.push(UnifiedDiffRow::HunkHeader(hunk.header.clone()));
        split_rows.push(SplitDiffRow::HunkHeader(hunk.header.clone()));

        let mut old_line = hunk.range.old_start;
        let mut new_line = hunk.range.new_start;
        let mut pending_removed: Vec<(u64, String)> = Vec::new();
        let mut pending_added: Vec<(u64, String)> = Vec::new();

        for raw_line in &hunk.lines {
            match raw_line {
                RawHunkLine::Removed(text) => {
                    if !pending_added.is_empty() {
                        flush_change_run(
                            &mut pending_removed,
                            &mut pending_added,
                            &mut unified_rows,
                            &mut split_rows,
                        );
                    }
                    pending_removed.push((old_line, text.clone()));
                    old_line = old_line.saturating_add(1);
                }
                RawHunkLine::Added(text) => {
                    pending_added.push((new_line, text.clone()));
                    new_line = new_line.saturating_add(1);
                }
                RawHunkLine::Context(text) => {
                    flush_change_run(
                        &mut pending_removed,
                        &mut pending_added,
                        &mut unified_rows,
                        &mut split_rows,
                    );
                    unified_rows.push(UnifiedDiffRow::Context {
                        old_line,
                        new_line,
                        text: text.clone(),
                    });
                    split_rows.push(SplitDiffRow::Pair {
                        left: Some(SplitCell {
                            line: old_line,
                            kind: SplitCellKind::Context,
                            text: text.clone(),
                            highlights: Vec::new(),
                        }),
                        right: Some(SplitCell {
                            line: new_line,
                            kind: SplitCellKind::Context,
                            text: text.clone(),
                            highlights: Vec::new(),
                        }),
                    });
                    old_line = old_line.saturating_add(1);
                    new_line = new_line.saturating_add(1);
                }
                RawHunkLine::Meta(text) => {
                    flush_change_run(
                        &mut pending_removed,
                        &mut pending_added,
                        &mut unified_rows,
                        &mut split_rows,
                    );
                    unified_rows.push(UnifiedDiffRow::Meta(text.clone()));
                    split_rows.push(SplitDiffRow::Meta(text.clone()));
                }
            }
        }

        flush_change_run(
            &mut pending_removed,
            &mut pending_added,
            &mut unified_rows,
            &mut split_rows,
        );

        prev_after_old = if hunk.range.old_count == 0 {
            hunk.range.old_start.saturating_add(1)
        } else {
            hunk.range.old_start.saturating_add(hunk.range.old_count)
        };
        prev_after_new = if hunk.range.new_count == 0 {
            hunk.range.new_start.saturating_add(1)
        } else {
            hunk.range.new_start.saturating_add(hunk.range.new_count)
        };
    }

    // Trailing context lines after the last hunk (only knowable when whole file contents exist).
    let trailing = match (whole_new.as_deref(), whole_old.as_deref()) {
        (Some(new_lines), _) => {
            let total = new_lines.len() as u64;
            if prev_after_new <= total {
                usize::try_from(total.saturating_sub(prev_after_new).saturating_add(1))
                    .unwrap_or(usize::MAX)
            } else {
                0
            }
        }
        (None, Some(old_lines)) => {
            let total = old_lines.len() as u64;
            if prev_after_old <= total {
                usize::try_from(total.saturating_sub(prev_after_old).saturating_add(1))
                    .unwrap_or(usize::MAX)
            } else {
                0
            }
        }
        (None, None) => 0,
    };

    if trailing > 0 {
        emit_gap(
            &mut next_gap_index,
            GapPosition::Trailing,
            prev_after_old,
            prev_after_new,
            trailing,
            whole_old.as_deref(),
            whole_new.as_deref(),
            expansions,
            &mut unified_rows,
            &mut split_rows,
        );
    }

    (unified_rows, split_rows)
}

#[allow(clippy::too_many_arguments)]
fn emit_gap(
    next_gap_index: &mut usize,
    position: GapPosition,
    old_start: u64,
    new_start: u64,
    count: usize,
    whole_old: Option<&[&str]>,
    whole_new: Option<&[&str]>,
    expansions: &HashMap<usize, GapExpansion>,
    unified_rows: &mut Vec<UnifiedDiffRow>,
    split_rows: &mut Vec<SplitDiffRow>,
) {
    let gap_index = *next_gap_index;
    *next_gap_index += 1;

    let new_covers = whole_new.is_some_and(|lines| {
        new_start
            .checked_sub(1)
            .and_then(|idx| usize::try_from(idx).ok())
            .is_some_and(|idx| idx.saturating_add(count) <= lines.len())
    });
    let old_covers = whole_old.is_some_and(|lines| {
        old_start
            .checked_sub(1)
            .and_then(|idx| usize::try_from(idx).ok())
            .is_some_and(|idx| idx.saturating_add(count) <= lines.len())
    });
    let can_expand = new_covers || old_covers;

    let exp = expansions.get(&gap_index).copied().unwrap_or_default();

    let push_context =
        |offset: usize, u_rows: &mut Vec<UnifiedDiffRow>, s_rows: &mut Vec<SplitDiffRow>| {
            let old_line = old_start.saturating_add(offset as u64);
            let new_line = new_start.saturating_add(offset as u64);
            let text = whole_new
                .and_then(|lines| {
                    new_line
                        .checked_sub(1)
                        .and_then(|idx| usize::try_from(idx).ok())
                        .and_then(|idx| lines.get(idx).copied())
                })
                .or_else(|| {
                    whole_old.and_then(|lines| {
                        old_line
                            .checked_sub(1)
                            .and_then(|idx| usize::try_from(idx).ok())
                            .and_then(|idx| lines.get(idx).copied())
                    })
                })
                .unwrap_or("")
                .to_owned();
            u_rows.push(UnifiedDiffRow::Context {
                old_line,
                new_line,
                text: text.clone(),
            });
            s_rows.push(SplitDiffRow::Pair {
                left: Some(SplitCell {
                    line: old_line,
                    kind: SplitCellKind::Context,
                    text: text.clone(),
                    highlights: Vec::new(),
                }),
                right: Some(SplitCell {
                    line: new_line,
                    kind: SplitCellKind::Context,
                    text,
                    highlights: Vec::new(),
                }),
            });
        };

    if !can_expand {
        let gap = HunkGap {
            gap_index,
            position,
            old_start,
            old_end: old_start.saturating_add(count.saturating_sub(1) as u64),
            new_start,
            new_end: new_start.saturating_add(count.saturating_sub(1) as u64),
            hidden_lines: count,
            can_expand: false,
        };
        unified_rows.push(UnifiedDiffRow::HunkGap(gap.clone()));
        split_rows.push(SplitDiffRow::HunkGap(gap));
        return;
    }

    if exp.all || exp.top.saturating_add(exp.bottom) >= count {
        for offset in 0..count {
            push_context(offset, unified_rows, split_rows);
        }
        return;
    }

    for offset in 0..exp.top {
        push_context(offset, unified_rows, split_rows);
    }

    let rem_start = exp.top;
    let rem_count = count.saturating_sub(exp.top).saturating_sub(exp.bottom);
    let gap = HunkGap {
        gap_index,
        position,
        old_start: old_start.saturating_add(rem_start as u64),
        old_end: old_start
            .saturating_add(rem_start.saturating_add(rem_count).saturating_sub(1) as u64),
        new_start: new_start.saturating_add(rem_start as u64),
        new_end: new_start
            .saturating_add(rem_start.saturating_add(rem_count).saturating_sub(1) as u64),
        hidden_lines: rem_count,
        can_expand: true,
    };
    unified_rows.push(UnifiedDiffRow::HunkGap(gap.clone()));
    split_rows.push(SplitDiffRow::HunkGap(gap));

    for offset in count.saturating_sub(exp.bottom)..count {
        push_context(offset, unified_rows, split_rows);
    }
}

fn flush_change_run(
    removed: &mut Vec<(u64, String)>,
    added: &mut Vec<(u64, String)>,
    unified_rows: &mut Vec<UnifiedDiffRow>,
    split_rows: &mut Vec<SplitDiffRow>,
) {
    if removed.is_empty() && added.is_empty() {
        return;
    }

    let pair_count = removed.len().min(added.len());
    let mut rem_highlights: Vec<Vec<(usize, usize)>> = vec![Vec::new(); removed.len()];
    let mut add_highlights: Vec<Vec<(usize, usize)>> = vec![Vec::new(); added.len()];

    for idx in 0..pair_count {
        let (r_hl, a_hl) = compute_word_diff(&removed[idx].1, &added[idx].1);
        rem_highlights[idx] = r_hl;
        add_highlights[idx] = a_hl;
    }

    for (idx, (old_line, text)) in removed.iter().enumerate() {
        unified_rows.push(UnifiedDiffRow::Removed {
            old_line: *old_line,
            text: text.clone(),
            highlights: rem_highlights[idx].clone(),
        });
    }
    for (idx, (new_line, text)) in added.iter().enumerate() {
        unified_rows.push(UnifiedDiffRow::Added {
            new_line: *new_line,
            text: text.clone(),
            highlights: add_highlights[idx].clone(),
        });
    }

    let total_pairs = removed.len().max(added.len());
    for idx in 0..total_pairs {
        let left = removed.get(idx).map(|(line, text)| SplitCell {
            line: *line,
            kind: SplitCellKind::Removed,
            text: text.clone(),
            highlights: rem_highlights[idx].clone(),
        });
        let right = added.get(idx).map(|(line, text)| SplitCell {
            line: *line,
            kind: SplitCellKind::Added,
            text: text.clone(),
            highlights: add_highlights[idx].clone(),
        });
        split_rows.push(SplitDiffRow::Pair { left, right });
    }

    removed.clear();
    added.clear();
}
