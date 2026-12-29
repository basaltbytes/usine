//! Unified line diff engine and scrollable diff card shared by conflict resolution and history.

use crate::ui::components::code_lines::{
    HunkLine, colored_line_spans, diff_side_spans, prefixed_code, syntax_theme,
};
use crate::ui::components::{compact_empty_state, inset_header_corners, surface_card};
use rune::{Color, El, Span, Tx, col, row, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar};
use serde_json::Value;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::markdown::sanitize_key_segment;

/// Classification of one rendered line in a unified configuration diff.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
    HunkHeader,
}

/// One line in a unified before/after configuration diff.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub text: String,
    /// Zero-based line in the old text for a removed line, and in the new text for any other.
    /// A hunk header has the line that the hunk starts on.
    pub index: usize,
}

/// One side of a diff: its whole text and the language that colors it.
#[derive(Clone, Copy)]
pub struct DiffSide<'a> {
    pub text: &'a str,
    pub language: Option<&'a str>,
}

/// Formats an optional revision JSON value (`before` / `after`) into readable multi-line text for
/// unified diffing.
pub fn format_revision_value(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

/// Computes a unified line diff with `±3` lines of surrounding context between `before` and
/// `after`. Uses exact LCS when `before_lines * after_lines <= 250_000` and falls back to
/// prefix/suffix trimming on very large inputs so diff rendering stays fast.
pub fn compute_line_diff(before: &str, after: &str) -> Vec<DiffLine> {
    if before == after {
        return Vec::new();
    }
    let old: Vec<&str> = if before.is_empty() {
        Vec::new()
    } else {
        before.lines().collect()
    };
    let new: Vec<&str> = if after.is_empty() {
        Vec::new()
    } else {
        after.lines().collect()
    };

    let raw = compute_raw_edit_script(&old, &new);
    collapse_to_hunks(&raw, 3)
}

fn compute_raw_edit_script<'a>(old: &[&'a str], new: &[&'a str]) -> Vec<(DiffLineKind, &'a str)> {
    let n = old.len();
    let m = new.len();

    // Trim shared prefix and suffix first to shrink DP work on large configuration files.
    let mut prefix = 0usize;
    while prefix < n && prefix < m && old[prefix] == new[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < (n - prefix)
        && suffix < (m - prefix)
        && old[n - 1 - suffix] == new[m - 1 - suffix]
    {
        suffix += 1;
    }

    let mid_old = &old[prefix..n - suffix];
    let mid_new = &new[prefix..m - suffix];

    let mut out = Vec::with_capacity(n + m);
    for &line in &old[..prefix] {
        out.push((DiffLineKind::Context, line));
    }

    let mn = mid_old.len();
    let mm = mid_new.len();
    if mn == 0 {
        for &line in mid_new {
            out.push((DiffLineKind::Added, line));
        }
    } else if mm == 0 {
        for &line in mid_old {
            out.push((DiffLineKind::Removed, line));
        }
    } else if mn.saturating_mul(mm) <= 250_000 {
        let cols = mm + 1;
        let mut dp = vec![0_u32; (mn + 1) * cols];
        for i in (0..mn).rev() {
            for j in (0..mm).rev() {
                dp[i * cols + j] = if mid_old[i] == mid_new[j] {
                    dp[(i + 1) * cols + (j + 1)] + 1
                } else {
                    dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
                };
            }
        }
        let mut i = 0usize;
        let mut j = 0usize;
        while i < mn && j < mm {
            if mid_old[i] == mid_new[j] {
                out.push((DiffLineKind::Context, mid_old[i]));
                i += 1;
                j += 1;
            } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
                out.push((DiffLineKind::Removed, mid_old[i]));
                i += 1;
            } else {
                out.push((DiffLineKind::Added, mid_new[j]));
                j += 1;
            }
        }
        while i < mn {
            out.push((DiffLineKind::Removed, mid_old[i]));
            i += 1;
        }
        while j < mm {
            out.push((DiffLineKind::Added, mid_new[j]));
            j += 1;
        }
    } else {
        for &line in mid_old {
            out.push((DiffLineKind::Removed, line));
        }
        for &line in mid_new {
            out.push((DiffLineKind::Added, line));
        }
    }

    for &line in &old[n - suffix..] {
        out.push((DiffLineKind::Context, line));
    }

    out
}

fn collapse_to_hunks(raw: &[(DiffLineKind, &str)], context: usize) -> Vec<DiffLine> {
    let changed_indices: Vec<usize> = raw
        .iter()
        .enumerate()
        .filter_map(|(idx, (kind, _))| (*kind != DiffLineKind::Context).then_some(idx))
        .collect();

    if changed_indices.is_empty() {
        return Vec::new();
    }

    // Build merged inclusive-exclusive ranges `[start, end)` around changed lines.
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for idx in changed_indices {
        let start = idx.saturating_sub(context);
        let end = (idx + context + 1).min(raw.len());
        if let Some(last) = ranges.last_mut()
            && start <= last.1
        {
            last.1 = last.1.max(end);
        } else {
            ranges.push((start, end));
        }
    }

    // Precompute 1-based old/new line coordinates at each edit-script index for hunk headers.
    let mut old_coords = Vec::with_capacity(raw.len() + 1);
    let mut new_coords = Vec::with_capacity(raw.len() + 1);
    let mut old_ln = 1usize;
    let mut new_ln = 1usize;
    for (kind, _) in raw {
        old_coords.push(old_ln);
        new_coords.push(new_ln);
        match kind {
            DiffLineKind::Context => {
                old_ln += 1;
                new_ln += 1;
            }
            DiffLineKind::Removed => {
                old_ln += 1;
            }
            DiffLineKind::Added => {
                new_ln += 1;
            }
            DiffLineKind::HunkHeader => {}
        }
    }
    old_coords.push(old_ln);
    new_coords.push(new_ln);

    let mut out = Vec::new();
    for (start, end) in ranges {
        let old_start = old_coords[start];
        let new_start = new_coords[start];
        let old_count = old_coords[end].saturating_sub(old_start);
        let new_count = new_coords[end].saturating_sub(new_start);
        out.push(DiffLine {
            kind: DiffLineKind::HunkHeader,
            text: format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@"),
            index: new_start - 1,
        });
        for (offset, &(kind, line)) in raw[start..end].iter().enumerate() {
            let coords = match kind {
                DiffLineKind::Removed => &old_coords,
                _ => &new_coords,
            };
            out.push(DiffLine {
                kind,
                text: line.to_owned(),
                index: coords[start + offset] - 1,
            });
        }
    }
    out
}

/// Returns the spans of each line of a diff, from the highlights of both whole texts. A hunk on
/// its own can start inside an object, where the highlighter takes JSON keys for strings. Only the
/// lines past the part of a long text that Rune colors take the highlights of their hunk.
fn whole_text_spans(
    lines: &[DiffLine],
    before: DiffSide<'_>,
    after: DiffSide<'_>,
    theme: &UsineTheme,
) -> Vec<Vec<Span>> {
    let syntax = syntax_theme(theme);
    let [old, new] = [before, after].map(|side| {
        let lines: Vec<&str> = side.text.lines().collect();
        colored_line_spans(side.language, &lines, &syntax)
    });
    let whole = |line: &DiffLine| match line.kind {
        DiffLineKind::Removed => old.get(line.index).cloned(),
        DiffLineKind::Added | DiffLineKind::Context => new.get(line.index).cloned(),
        DiffLineKind::HunkHeader => Some(Vec::new()),
    };
    let spans: Vec<_> = lines.iter().map(whole).collect();
    if spans.iter().all(Option::is_some) {
        return spans.into_iter().flatten().collect();
    }
    let hunks = lines.iter().map(|line| match line.kind {
        DiffLineKind::Added => HunkLine::Added(&line.text),
        DiffLineKind::Removed => HunkLine::Removed(&line.text),
        DiffLineKind::Context => HunkLine::Context(&line.text),
        DiffLineKind::HunkHeader => HunkLine::Boundary,
    });
    let hunks = diff_side_spans([before.language, after.language], hunks, theme);
    let pairs = spans.into_iter().zip(hunks);
    pairs.map(|(whole, hunk)| whole.unwrap_or(hunk)).collect()
}

/// Renders a bounded, scrollable themed unified diff card with `+` / `-` counts and a
/// native Copy button.
pub fn unified_diff_view(
    key: &str,
    title: &str,
    before: DiffSide<'_>,
    after: DiffSide<'_>,
    theme: &UsineTheme,
) -> El {
    let safe_key = sanitize_key_segment(key);
    let lines = compute_line_diff(before.text, after.text);
    let added = lines
        .iter()
        .filter(|l| l.kind == DiffLineKind::Added)
        .count();
    let removed = lines
        .iter()
        .filter(|l| l.kind == DiffLineKind::Removed)
        .count();

    let copy_payload = if lines.is_empty() {
        format!("--- {title}\n+++ {title}\n(no changes)\n")
    } else {
        let mut buf = format!("--- {title}\n+++ {title}\n");
        for line in &lines {
            match line.kind {
                DiffLineKind::HunkHeader => {
                    buf.push_str(&line.text);
                    buf.push('\n');
                }
                DiffLineKind::Added => {
                    buf.push('+');
                    buf.push_str(&line.text);
                    buf.push('\n');
                }
                DiffLineKind::Removed => {
                    buf.push('-');
                    buf.push_str(&line.text);
                    buf.push('\n');
                }
                DiffLineKind::Context => {
                    buf.push(' ');
                    buf.push_str(&line.text);
                    buf.push('\n');
                }
            }
        }
        buf
    };

    let copy_btn = Button::new("Copy")
        .icon(&icons::COPY)
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            tx.copy(copy_payload.clone());
            s.push_toast("Copied diff to clipboard", false);
        })
        .build(&theme.kit)
        .key(format!("{safe_key}-copy"));

    let mut header_left = row().gap(8.0).center_y().shrink().min_w(0.0).child(
        text(title.to_owned())
            .font(theme.mono_sm())
            .color(theme.colors.text)
            .truncate(),
    );
    if added > 0 {
        header_left = header_left.child(
            text(format!("+{added}"))
                .font(theme.mono_sm())
                .color(theme.ink(theme.colors.run_succeeded)),
        );
    }
    if removed > 0 {
        header_left = header_left.child(
            text(format!("-{removed}"))
                .font(theme.mono_sm())
                .color(theme.ink(theme.colors.run_failed)),
        );
    }

    let header = row()
        .w_full()
        .px(12.0)
        .py(6.0)
        .gap(8.0)
        .justify_between()
        .center_y()
        .corners(inset_header_corners(theme.kit.radius.sm))
        .fill(theme.colors.surface.alpha(0.35))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header_left)
        .child(copy_btn);

    let body = if lines.is_empty() {
        compact_empty_state("No text changes", theme)
    } else {
        let mut rows = col().w_full().py(4.0);
        let spans = whole_text_spans(&lines, before, after, theme);
        for (idx, (line, spans)) in lines.iter().zip(spans).enumerate() {
            let (prefix, bg, text_color) = match line.kind {
                DiffLineKind::Added => (
                    "+ ",
                    theme.colors.run_succeeded.alpha(0.11),
                    theme.colors.text,
                ),
                DiffLineKind::Removed => {
                    ("- ", theme.colors.run_failed.alpha(0.11), theme.colors.text)
                }
                DiffLineKind::HunkHeader => (
                    "",
                    theme.colors.accent.alpha(0.08),
                    theme.ink(theme.colors.accent),
                ),
                DiffLineKind::Context => ("  ", Color::TRANSPARENT, theme.colors.text_muted),
            };
            let mut line_row = row()
                .key(format!("{safe_key}-ln-{idx}"))
                .w_full()
                .px(12.0)
                .py(2.0)
                .child(
                    prefixed_code(prefix, &line.text, spans)
                        .font(theme.mono_table())
                        .color(text_color)
                        .nowrap(),
                );
            if bg.a > 0.0 {
                line_row = line_row.fill(bg);
            }
            rows = rows.child(line_row);
        }
        col()
            .key(format!("{safe_key}-scroll"))
            .w_full()
            .max_h(340.0)
            .scroll_xy()
            .child(rows)
            .scroll_bar_styled(theme.scroll_bar())
    };

    surface_card(col(), theme)
        .key(safe_key)
        .w_full()
        .border_layout()
        .clip_soft(0.0)
        .child(header)
        .child(body)
}
