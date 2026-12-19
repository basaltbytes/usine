use crate::state::AppState;
use crate::theme::UsineTheme;
use rune::{Color, Cursor, El, Span, TextStyle, col, rich, row, text};
use usine_rune_core::walkthrough::{
    GapExpansion, GapPosition, HunkGap, SplitCell, SplitCellKind, SplitDiffRow, UnifiedDiffRow,
};

const GAP_EXPAND_STEP: usize = 20;

fn render_hunk_gap_row(file_key: &str, gap: &HunkGap, theme: &UsineTheme) -> El {
    let noun = if gap.hidden_lines == 1 {
        "line"
    } else {
        "lines"
    };
    let mut bar = row()
        .key(format!("{file_key}-gap-{}", gap.gap_index))
        .w_full()
        .px(12.0)
        .py(4.0)
        .gap(12.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .fill(theme.colors.sapphire.alpha(0.08))
        .border_sides([1.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(
            text(format!(
                "{} hidden {noun} ({}–{})",
                gap.hidden_lines, gap.new_start, gap.new_end
            ))
            .font(theme.mono_sm())
            .color(theme.colors.subtext0),
        );

    if gap.can_expand {
        let gap_idx = gap.gap_index;
        let show_step = gap.hidden_lines > GAP_EXPAND_STEP;
        let show_up =
            show_step && matches!(gap.position, GapPosition::Leading | GapPosition::Between);
        let show_down =
            show_step && matches!(gap.position, GapPosition::Between | GapPosition::Trailing);

        let make_expand_btn =
            |key: String, label: &'static str, fk: String, action: fn(&mut GapExpansion)| {
                row()
                    .key(key)
                    .h(22.0)
                    .px(8.0)
                    .center()
                    .radius(theme.kit.radius.xs)
                    .fill(theme.colors.surface0.alpha(0.75))
                    .border(1.0, theme.colors.border_subtle)
                    .hover(theme.colors.surface1)
                    .cursor(Cursor::Pointer)
                    .on_press(move |s: &mut AppState| {
                        if let Some(active) = s.active_task.as_mut() {
                            let exp = active
                                .walkthrough
                                .file_gap_expansions
                                .entry(fk.clone())
                                .or_default()
                                .entry(gap_idx)
                                .or_default();
                            action(exp);
                            active.recompute_open_file_diffs();
                        }
                    })
                    .child(
                        text(label)
                            .font(TextStyle::new(11.0, 500.0).lh(14.0))
                            .color(theme.colors.sapphire),
                    )
            };

        let mut btns = row().gap(6.0).center_y();
        if show_up {
            btns = btns.child(make_expand_btn(
                format!("{file_key}-gap-{gap_idx}-up"),
                "Expand up",
                file_key.to_owned(),
                |e| e.bottom = e.bottom.saturating_add(GAP_EXPAND_STEP),
            ));
        }
        if show_down {
            btns = btns.child(make_expand_btn(
                format!("{file_key}-gap-{gap_idx}-down"),
                "Expand down",
                file_key.to_owned(),
                |e| e.top = e.top.saturating_add(GAP_EXPAND_STEP),
            ));
        }
        btns = btns.child(make_expand_btn(
            format!("{file_key}-gap-{gap_idx}-all"),
            "Expand all",
            file_key.to_owned(),
            |e| e.all = true,
        ));
        bar = bar.child(btns);
    }

    bar
}

fn render_highlighted_code(
    content: &str,
    highlights: &[(usize, usize)],
    code_color: Color,
    hl_bg: Color,
    theme: &UsineTheme,
) -> El {
    let spans: Vec<Span> = highlights
        .iter()
        .filter(|&&(s, e)| {
            s < e
                && e <= content.len()
                && content.is_char_boundary(s)
                && content.is_char_boundary(e)
        })
        .map(|&(s, e)| Span::new(s, e).bg(hl_bg, 0.0))
        .collect();

    if spans.is_empty() {
        text(content.to_owned())
            .font(theme.kit.ty.mono)
            .color(code_color)
    } else {
        rich(content.to_owned(), spans)
            .font(theme.kit.ty.mono)
            .color(code_color)
    }
}

pub(super) fn render_unified_row(
    file_key: &str,
    idx: usize,
    row_item: &UnifiedDiffRow,
    theme: &UsineTheme,
) -> El {
    match row_item {
        UnifiedDiffRow::HunkGap(gap) => render_hunk_gap_row(file_key, gap, theme),
        UnifiedDiffRow::HunkHeader(hdr) => row()
            .key(format!("{file_key}-u-hdr-{idx}"))
            .w_full()
            .px(12.0)
            .py(4.0)
            .fill(theme.colors.sapphire.alpha(0.10))
            .child(
                text(hdr.clone())
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.sapphire),
            ),
        UnifiedDiffRow::Context {
            old_line,
            new_line,
            text: code,
        } => unified_code_line(
            Some(*old_line),
            Some(*new_line),
            " ",
            code,
            &[],
            Color::TRANSPARENT,
            Color::TRANSPARENT,
            theme.colors.overlay0,
            theme.colors.subtext1,
            theme,
        ),
        UnifiedDiffRow::Added {
            new_line,
            text: code,
            highlights,
        } => unified_code_line(
            None,
            Some(*new_line),
            "+",
            code,
            highlights,
            theme.colors.run_succeeded.alpha(0.09),
            theme.colors.run_succeeded.alpha(0.26),
            theme.colors.run_succeeded,
            theme.colors.text,
            theme,
        ),
        UnifiedDiffRow::Removed {
            old_line,
            text: code,
            highlights,
        } => unified_code_line(
            Some(*old_line),
            None,
            "−",
            code,
            highlights,
            theme.colors.run_failed.alpha(0.10),
            theme.colors.run_failed.alpha(0.26),
            theme.colors.run_failed,
            theme.colors.text,
            theme,
        ),
        UnifiedDiffRow::Meta(meta) => row().w_full().px(12.0).py(2.0).child(
            text(meta.clone())
                .font(theme.kit.ty.mono)
                .color(theme.colors.overlay0),
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn unified_code_line(
    old_num: Option<u64>,
    new_num: Option<u64>,
    sign: &str,
    code: &str,
    highlights: &[(usize, usize)],
    bg: Color,
    hl_bg: Color,
    sign_color: Color,
    code_color: Color,
    theme: &UsineTheme,
) -> El {
    let old_str = old_num.map(|n| n.to_string()).unwrap_or_default();
    let new_str = new_num.map(|n| n.to_string()).unwrap_or_default();
    row()
        .w_full()
        .py(2.0)
        .px(8.0)
        .gap(6.0)
        .fill(bg)
        .child(
            row().w(42.0).justify_end().child(
                text(old_str)
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row().w(42.0).justify_end().child(
                text(new_str)
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row()
                .w(14.0)
                .center()
                .child(text(sign).font(theme.kit.ty.mono).color(sign_color)),
        )
        .child(render_highlighted_code(
            code, highlights, code_color, hl_bg, theme,
        ))
}

const SPLIT_ROW_H: f32 = 22.0;

/// Renders Split diff rows in segments: full-width `HunkGap` / `HunkHeader` / `Meta` bands
/// alternating with strictly 50/50 side-by-side scrollable columns of fixed-height paired lines,
/// keeping the center divider dead-straight regardless of line length.
pub(super) fn render_split_diff(
    file_key: &str,
    split_rows: &[SplitDiffRow],
    theme: &UsineTheme,
) -> El {
    let mut container = col().key(format!("{file_key}-split")).w_full();
    let mut i = 0;

    while i < split_rows.len() {
        match &split_rows[i] {
            SplitDiffRow::HunkGap(gap) => {
                container = container.child(render_hunk_gap_row(file_key, gap, theme));
                i += 1;
            }
            SplitDiffRow::HunkHeader(hdr) => {
                container = container.child(
                    col()
                        .key(format!("{file_key}-s-hdr-{i}"))
                        .w_full()
                        .fill(theme.colors.sapphire.alpha(0.10))
                        .scroll_x()
                        .child(
                            row().w_full().px(12.0).py(4.0).child(
                                text(hdr.clone())
                                    .font(theme.kit.ty.mono)
                                    .color(theme.colors.sapphire),
                            ),
                        ),
                );
                i += 1;
            }
            SplitDiffRow::Meta(meta) => {
                container = container.child(
                    col().w_full().scroll_x().child(
                        row().w_full().px(12.0).py(2.0).child(
                            text(meta.clone())
                                .font(theme.kit.ty.mono)
                                .color(theme.colors.overlay0),
                        ),
                    ),
                );
                i += 1;
            }
            SplitDiffRow::Pair { .. } => {
                let start = i;
                let mut left_lines = col().w_full();
                let mut right_lines = col().w_full();
                while let Some(SplitDiffRow::Pair { left, right }) = split_rows.get(i) {
                    left_lines = left_lines.child(render_split_line(left.as_ref(), theme));
                    right_lines = right_lines.child(render_split_line(right.as_ref(), theme));
                    i += 1;
                }
                let left_pane = col()
                    .key(format!("{file_key}-split-l-{start}"))
                    .w_frac(0.5)
                    .shrink()
                    .min_w(0.0)
                    .scroll_x()
                    .child(left_lines);
                let right_pane = col()
                    .key(format!("{file_key}-split-r-{start}"))
                    .w_frac(0.5)
                    .shrink()
                    .min_w(0.0)
                    .border_sides([0.0, 0.0, 0.0, 1.0], theme.colors.border_subtle)
                    .scroll_x()
                    .child(right_lines);
                container = container.child(
                    row()
                        .key(format!("{file_key}-split-grp-{start}"))
                        .w_full()
                        .items_stretch()
                        .child(left_pane)
                        .child(right_pane),
                );
            }
        }
    }

    container
}

fn render_split_line(cell: Option<&SplitCell>, theme: &UsineTheme) -> El {
    let base_row = row().w_full().h(SPLIT_ROW_H).px(6.0).gap(6.0).center_y();

    let Some(cell) = cell else {
        return base_row.fill(theme.colors.mantle.alpha(0.35));
    };

    let (sign, bg, hl_bg, sign_color, code_color) = match cell.kind {
        SplitCellKind::Context => (
            " ",
            Color::TRANSPARENT,
            Color::TRANSPARENT,
            theme.colors.overlay0,
            theme.colors.subtext1,
        ),
        SplitCellKind::Added => (
            "+",
            theme.colors.run_succeeded.alpha(0.09),
            theme.colors.run_succeeded.alpha(0.26),
            theme.colors.run_succeeded,
            theme.colors.text,
        ),
        SplitCellKind::Removed => (
            "−",
            theme.colors.run_failed.alpha(0.10),
            theme.colors.run_failed.alpha(0.26),
            theme.colors.run_failed,
            theme.colors.text,
        ),
    };

    base_row
        .fill(bg)
        .child(
            row().w(38.0).shrink_by(0.0).justify_end().child(
                text(cell.line.to_string())
                    .font(theme.mono_sm())
                    .color(theme.colors.overlay0),
            ),
        )
        .child(
            row()
                .w(12.0)
                .shrink_by(0.0)
                .center()
                .child(text(sign).font(theme.kit.ty.mono).color(sign_color)),
        )
        .child(render_highlighted_code(
            &cell.text,
            &cell.highlights,
            code_color,
            hl_bg,
            theme,
        ))
}
