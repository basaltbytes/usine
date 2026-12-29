//! Pinned `CodeBlock` excerpt viewer with `plain | change | diff` modes, mark & change
//! highlights, `expect.mismatch` warning bar, and GitHub `#diff-<sha256>R<line>` deep links.

use crate::theme::tone_border;
use std::collections::HashSet;

use rune::{Color, Cursor, El, Span, Tx, col, icon, rich, row, text};
use rune_kit::syntax::lang_for_path;
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::walkthrough::{CodeBlock, CodeView, build_code_excerpt_unified, sha256_hex};

use crate::state::AppState;
use crate::theme::icons;
use crate::ui::components::code_lines::{line_spans, syntax_theme};
use crate::ui::components::{
    SegmentedControl, inset_header_corners, open_external_url, panel_card,
};
use crate::ui::task_detail::walkthrough::WalkthroughCtx;

/// The least width of the file in a code header. Where the view switch leaves less, it wraps
/// below.
const HEADER_FILE_MIN_W: f32 = 220.0;

/// Renders a single pinned [`CodeBlock`] excerpt card.
pub fn render_code_block(ctx: &WalkthroughCtx<'_>, block: &CodeBlock, block_key: &str) -> El {
    let theme = ctx.theme;
    let collapsed = ctx
        .task_state
        .walkthrough
        .code_collapsed
        .get(block_key)
        .copied()
        .unwrap_or(block.collapsed);
    let active_view = ctx
        .task_state
        .walkthrough
        .code_views
        .get(block_key)
        .copied()
        .unwrap_or(block.view);

    let github_diff_url = ctx
        .payload
        .pr
        .as_ref()
        .and_then(|pr| pr.clickable_url())
        .map(|base| {
            let trimmed = base.trim_end_matches('/');
            format!(
                "{trimmed}/files#diff-{}R{}",
                sha256_hex(&block.file),
                block.from
            )
        });

    let toggle_key = block_key.to_owned();
    let default_collapsed = block.collapsed;
    let mut left = row()
        .key(format!("{block_key}-toggle"))
        .gap(8.0)
        .center_y()
        .grow(1.0)
        .shrink()
        .min_w(HEADER_FILE_MIN_W)
        .cursor(Cursor::Pointer)
        .on_press(move |s: &mut AppState| {
            if let Some(active) = s.active_task.as_mut() {
                let current = active
                    .walkthrough
                    .code_collapsed
                    .get(&toggle_key)
                    .copied()
                    .unwrap_or(default_collapsed);
                active
                    .walkthrough
                    .code_collapsed
                    .insert(toggle_key.clone(), !current);
            }
        })
        .child(
            icon(
                if collapsed {
                    &icons::CHEVRON_RIGHT
                } else {
                    &icons::CHEVRON_DOWN
                },
                13.0,
            )
            .color(theme.colors.text_muted),
        )
        .child(
            text(block.file.clone())
                .font(theme.mono_sm())
                .color(theme.colors.text)
                .truncate_head(),
        )
        .child(
            text(ctx.strings.line_range(block.from, block.to))
                .font(theme.tabular_xs())
                .color(theme.colors.text_muted),
        );

    if let Some(url) = github_diff_url {
        left = left.child(
            IconButton::new(&icons::EXTERNAL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Small)
                .label(format!("View {} on GitHub", block.file))
                .help("View this file's diff on GitHub")
                .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                    open_external_url(s, &url, tx);
                })
                .build(&theme.kit)
                .key(format!("{block_key}-github")),
        );
    }

    let (lbl_plain, lbl_change, lbl_diff) = ctx.strings.code_view_labels();
    let bkey = block_key.to_owned();
    let switcher = SegmentedControl::new(
        format!("{block_key}-view"),
        "Code view",
        [
            (CodeView::Plain, lbl_plain),
            (CodeView::Change, lbl_change),
            (CodeView::Diff, lbl_diff),
        ],
        active_view,
    )
    .on_pick(move |s, view, _| {
        if let Some(active) = s.active_task.as_mut() {
            active.walkthrough.code_views.insert(bkey.clone(), view);
            active
                .walkthrough
                .code_collapsed
                .insert(bkey.clone(), false);
        }
    })
    .build(theme);

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gaps(8.0, 12.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.panel)
        .child(left)
        .child(switcher);

    let mut card = panel_card(col(), theme)
        .key(block_key)
        .w_full()
        .border_layout()
        .clip_rounded(theme.kit.radius.md)
        .child(header);

    // Amber `expect.mismatch` warning bar right under the header.
    if let Some(expect) = &block.expect
        && expect.mismatch
    {
        card = card.child(
            row()
                .key(format!("{block_key}-expect-mismatch"))
                .w_full()
                .px(12.0)
                .py(6.0)
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .fill(theme.colors.warning.alpha(0.11))
                .border_sides([1.0, 0.0, 0.0, 0.0], tone_border(theme.colors.warning))
                .child(icon(&icons::ALERT, 13.0).color(theme.colors.warning))
                .child(
                    text(ctx.strings.expect_mismatch())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.ink(theme.colors.warning)),
                )
                .child(
                    text(ctx.strings.expect_mismatch_body(&expect.value))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.text_secondary)
                        .wrap()
                        .shrink(),
                ),
        );
    }

    if !collapsed {
        let lines: Vec<_> = block.lines.iter().map(String::as_str).collect();
        let spans = line_spans(lang_for_path(&block.file), &lines, &syntax_theme(theme));
        let body = match active_view {
            CodeView::Plain | CodeView::Change => {
                render_code_lines(block, active_view, block_key, ctx, spans)
            }
            CodeView::Diff => render_code_diff(block, block_key, ctx, spans),
        };
        card = card.child(body);
    }

    card
}

fn render_code_lines(
    block: &CodeBlock,
    view: CodeView,
    block_key: &str,
    ctx: &WalkthroughCtx<'_>,
    spans: Vec<Vec<Span>>,
) -> El {
    let theme = ctx.theme;
    let changed: HashSet<u64> = block.changed.iter().copied().collect();
    let marked: HashSet<u64> = block.mark.iter().copied().collect();

    let mut rows = col().key(format!("{block_key}-lines")).w_full().py(6.0);
    for (idx, (line, spans)) in block.lines.iter().zip(spans).enumerate() {
        let abs_line = block.from.saturating_add(idx as u64);
        let is_changed = view == CodeView::Change && changed.contains(&abs_line);
        let is_marked = marked.contains(&abs_line);

        let bg = if is_marked {
            theme.colors.accent.alpha(0.10)
        } else if is_changed {
            theme.colors.run_succeeded.alpha(0.09)
        } else {
            Color::TRANSPARENT
        };

        let mut line_row = row()
            .w_full()
            .py(2.0)
            .pr(12.0)
            .gap(6.0)
            .fill(bg)
            .child(
                row().w(52.0).pr(8.0).justify_end().child(
                    text(abs_line.to_string())
                        .font(theme.mono_sm())
                        .color(if is_marked {
                            theme.ink(theme.colors.accent)
                        } else {
                            theme.row_detail_ink(is_changed)
                        }),
                ),
            )
            .child(
                row().w(14.0).center().child(
                    text(if is_changed { "+" } else { " " })
                        .font(theme.kit.ty.mono)
                        .color(theme.ink(theme.colors.run_succeeded)),
                ),
            )
            .child(
                rich(line.clone(), spans)
                    .nowrap()
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.text),
            );

        if is_marked {
            line_row = line_row.border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.accent);
        }

        rows = rows.child(line_row);
    }

    let area = col()
        .w_full()
        .max_h(520.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .scroll_xy()
        .child(rows);
    ctx.keep_scroll(area, &format!("{block_key}-lines-scroll"))
        .scroll_bars_xy_styled(theme.scroll_bar(), theme.scroll_bar().horizontal())
}

fn render_code_diff(
    block: &CodeBlock,
    block_key: &str,
    ctx: &WalkthroughCtx<'_>,
    spans: Vec<Vec<Span>>,
) -> El {
    let theme = ctx.theme;
    let unified = build_code_excerpt_unified(block);
    if unified.is_empty() {
        return row()
            .key(format!("{block_key}-diff-empty"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(
                text(ctx.strings.unchanged_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.text_muted),
            );
    }

    let mut rows = col().key(format!("{block_key}-diff-rows")).w_full().py(6.0);
    let mut old_line = block.from;
    let mut new_line = block.from;

    // The synthetic excerpt has three headers followed by one row per source line.
    for (raw_line, spans) in unified.lines().skip(3).zip(spans) {
        let (old_str, new_str, sign, body, bg, sign_color, code_color) =
            if let Some(added) = raw_line.strip_prefix('+') {
                let n = new_line;
                new_line += 1;
                (
                    String::new(),
                    n.to_string(),
                    "+",
                    added,
                    theme.colors.run_succeeded.alpha(0.09),
                    theme.colors.run_succeeded,
                    theme.colors.text,
                )
            } else if let Some(removed) = raw_line.strip_prefix('-') {
                let o = old_line;
                old_line += 1;
                (
                    o.to_string(),
                    String::new(),
                    "−",
                    removed,
                    theme.colors.run_failed.alpha(0.10),
                    theme.colors.run_failed,
                    theme.colors.text,
                )
            } else {
                let body = raw_line.strip_prefix(' ').unwrap_or(raw_line);
                let o = old_line;
                let n = new_line;
                old_line += 1;
                new_line += 1;
                (
                    o.to_string(),
                    n.to_string(),
                    " ",
                    body,
                    Color::TRANSPARENT,
                    theme.colors.text_faint,
                    theme.colors.text_secondary,
                )
            };

        let number_ink = theme.row_detail_ink(bg != Color::TRANSPARENT);
        rows = rows.child(
            row()
                .w_full()
                .py(2.0)
                .px(8.0)
                .gap(6.0)
                .fill(bg)
                .child(
                    row()
                        .w(44.0)
                        .justify_end()
                        .child(text(old_str).font(theme.mono_sm()).color(number_ink)),
                )
                .child(
                    row()
                        .w(44.0)
                        .justify_end()
                        .child(text(new_str).font(theme.mono_sm()).color(number_ink)),
                )
                .child(
                    row().w(14.0).center().child(
                        text(sign)
                            .font(theme.kit.ty.mono)
                            .color(theme.ink(sign_color)),
                    ),
                )
                .child(
                    rich(body, spans)
                        .nowrap()
                        .font(theme.kit.ty.mono)
                        .color(code_color),
                ),
        );
    }

    let area = col()
        .w_full()
        .max_h(520.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .scroll_xy()
        .child(rows);
    ctx.keep_scroll(area, &format!("{block_key}-diff-scroll"))
        .scroll_bars_xy_styled(theme.scroll_bar(), theme.scroll_bar().horizontal())
}
