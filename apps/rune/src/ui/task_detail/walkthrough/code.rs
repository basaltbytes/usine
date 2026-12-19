//! Pinned `CodeBlock` excerpt viewer with `plain | change | diff` modes, mark & change
//! highlights, `expect.mismatch` warning bar, and GitHub `#diff-<sha256>R<line>` deep links.

use crate::theme::tone_border;
use crate::ui::components::inset_header_corners;
use std::collections::HashSet;

use rune::{Color, Cursor, El, TextStyle, Tx, col, icon, row, text};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, ScrollBar};
use usine_rune_core::walkthrough::{CodeBlock, CodeView, build_code_excerpt_unified, sha256_hex};

use crate::state::AppState;
use crate::theme::icons;
use crate::ui::components::open_external_url;
use crate::ui::task_detail::walkthrough::WalkthroughCtx;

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
        .min_w(0.0)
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
            .color(theme.colors.subtext0),
        )
        .child(
            text(block.file.clone())
                .font(theme.mono_sm())
                .color(theme.colors.text)
                .truncate()
                .shrink(),
        )
        .child(
            text(ctx.strings.line_range(block.from, block.to))
                .font(theme.tabular_xs())
                .color(theme.colors.subtext0),
        );

    if let Some(url) = github_diff_url {
        left = left.child(
            IconButton::new(&icons::EXTERNAL)
                .variant(IconButtonVariant::GhostMuted)
                .control_size(ControlSize::Mini)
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
    let modes = [
        (CodeView::Plain, lbl_plain, "plain"),
        (CodeView::Change, lbl_change, "change"),
        (CodeView::Diff, lbl_diff, "diff"),
    ];

    let mut switcher = row()
        .padding(2.0)
        .gap(2.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.base)
        .border(1.0, theme.colors.border_subtle);

    for (mode, label, suffix) in modes {
        let is_selected = active_view == mode;
        let bkey = block_key.to_owned();
        switcher = switcher.child(
            row()
                .key(format!("{block_key}-view-{suffix}"))
                .h(22.0)
                .px(8.0)
                .center()
                .radius(4.0)
                .fill(if is_selected {
                    theme.colors.mauve.alpha(0.16)
                } else {
                    Color::TRANSPARENT
                })
                .hover(if is_selected {
                    theme.colors.mauve.alpha(0.20)
                } else {
                    theme.colors.surface0.alpha(0.70)
                })
                .cursor(Cursor::Pointer)
                .on_press(move |s: &mut AppState| {
                    if let Some(active) = s.active_task.as_mut() {
                        active.walkthrough.code_views.insert(bkey.clone(), mode);
                        active
                            .walkthrough
                            .code_collapsed
                            .insert(bkey.clone(), false);
                    }
                })
                .child(
                    text(label)
                        .font(
                            TextStyle::new(11.5, if is_selected { 600.0 } else { 400.0 }).lh(14.0),
                        )
                        .color(if is_selected {
                            theme.colors.mauve
                        } else {
                            theme.colors.subtext0
                        }),
                ),
        );
    }

    let header = row()
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .justify_between()
        .flex_wrap()
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.mantle)
        .child(left)
        .child(switcher);

    let mut card = col()
        .key(block_key)
        .w_full()
        .radius(theme.kit.radius.md)
        .clip_rounded(theme.kit.radius.md)
        .fill(theme.colors.crust)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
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
                .py(7.0)
                .gap(8.0)
                .center_y()
                .flex_wrap()
                .fill(theme.colors.warning.alpha(0.11))
                .border_sides([1.0, 0.0, 0.0, 0.0], tone_border(theme.colors.warning))
                .child(icon(&icons::ALERT, 13.0).color(theme.colors.warning))
                .child(
                    text(ctx.strings.expect_mismatch())
                        .font(theme.kit.ty.small_medium)
                        .color(theme.colors.warning),
                )
                .child(
                    text(ctx.strings.expect_mismatch_body(&expect.value))
                        .font(theme.kit.ty.small)
                        .color(theme.colors.subtext1)
                        .wrap()
                        .shrink(),
                ),
        );
    }

    if !collapsed {
        let body = match active_view {
            CodeView::Plain | CodeView::Change => {
                render_code_lines(block, active_view, block_key, ctx)
            }
            CodeView::Diff => render_code_diff(block, block_key, ctx),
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
) -> El {
    let theme = ctx.theme;
    let changed: HashSet<u64> = block.changed.iter().copied().collect();
    let marked: HashSet<u64> = block.mark.iter().copied().collect();

    let mut rows = col().key(format!("{block_key}-lines")).w_full().py(6.0);
    for (idx, line) in block.lines.iter().enumerate() {
        let abs_line = block.from.saturating_add(idx as u64);
        let is_changed = view == CodeView::Change && changed.contains(&abs_line);
        let is_marked = marked.contains(&abs_line);

        let bg = if is_marked {
            theme.colors.mauve.alpha(0.10)
        } else if is_changed {
            theme.colors.run_succeeded.alpha(0.09)
        } else {
            Color::TRANSPARENT
        };

        let mut line_row = row()
            .w_full()
            .py(1.5)
            .pr(12.0)
            .gap(6.0)
            .fill(bg)
            .child(
                row().w(52.0).pr(8.0).justify_end().child(
                    text(abs_line.to_string())
                        .font(theme.mono_sm())
                        .color(if is_marked {
                            theme.colors.mauve
                        } else {
                            theme.colors.overlay0
                        }),
                ),
            )
            .child(
                row().w(14.0).center().child(
                    text(if is_changed { "+" } else { " " })
                        .font(theme.kit.ty.mono)
                        .color(theme.colors.run_succeeded),
                ),
            )
            .child(
                text(line.clone())
                    .font(theme.kit.ty.mono)
                    .color(theme.colors.text),
            );

        if is_marked {
            line_row = line_row.border_sides([0.0, 0.0, 0.0, 2.0], theme.colors.mauve);
        }

        rows = rows.child(line_row);
    }

    col()
        .key(format!("{block_key}-lines-scroll"))
        .w_full()
        .max_h(520.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .scroll_xy()
        .child(rows)
        .scroll_bars_xy(&theme.kit)
}

fn render_code_diff(block: &CodeBlock, block_key: &str, ctx: &WalkthroughCtx<'_>) -> El {
    let theme = ctx.theme;
    let unified = build_code_excerpt_unified(block);
    if unified.is_empty() {
        return row()
            .key(format!("{block_key}-diff-empty"))
            .w_full()
            .px(12.0)
            .py(10.0)
            .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
            .child(
                text(ctx.strings.unchanged_notice())
                    .font(theme.kit.ty.small)
                    .color(theme.colors.subtext0),
            );
    }

    let mut rows = col().key(format!("{block_key}-diff-rows")).w_full().py(6.0);
    let mut old_line = block.from;
    let mut new_line = block.from;

    for raw_line in unified.lines() {
        // Hide synthetic `---`, `+++`, and `@@` header lines cleanly.
        if raw_line.starts_with("--- ")
            || raw_line.starts_with("+++ ")
            || raw_line.starts_with("@@ ")
        {
            continue;
        }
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
                    theme.colors.overlay0,
                    theme.colors.subtext1,
                )
            };

        rows = rows.child(
            row()
                .w_full()
                .py(1.5)
                .px(8.0)
                .gap(6.0)
                .fill(bg)
                .child(
                    row().w(44.0).justify_end().child(
                        text(old_str)
                            .font(theme.mono_sm())
                            .color(theme.colors.overlay0),
                    ),
                )
                .child(
                    row().w(44.0).justify_end().child(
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
                .child(
                    text(body.to_owned())
                        .font(theme.kit.ty.mono)
                        .color(code_color),
                ),
        );
    }

    col()
        .key(format!("{block_key}-diff-scroll"))
        .w_full()
        .max_h(520.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle)
        .scroll_xy()
        .child(rows)
        .scroll_bars_xy(&theme.kit)
}
