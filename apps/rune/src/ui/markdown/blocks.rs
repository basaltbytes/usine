use super::chips::{build_label_chip, build_run_chip, build_task_chip, measure_width};
use super::inline::render_inline_el;
use super::structure::wrap_in_fence;
use super::{RenderCtx, TaskCheckbox, collect_inline_replacements, plain_markdown_el};
use crate::state::AppState;
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::{inset_header_corners, is_http_or_https_url, open_external_url};
use rune::{Align, Cursor, El, TextStyle, Tx, col, el, icon, row, text};
use rune_kit::ScrollBar;
use rune_kit::markdown::{Block, Inline, Table};
use usine_rune_core::references::{ReferencePlace, ResolvedReference};

const TABLE_MIN_COL_WIDTH: f32 = 88.0;
const TABLE_MAX_COL_WIDTH: f32 = 320.0;

pub(super) fn render_blocks(blocks: &[Block], key_prefix: &str, ctx: &mut RenderCtx<'_>) -> El {
    let mut stack = col()
        .key(key_prefix.to_owned())
        .w_full()
        .min_w(0.0)
        .gap(12.0);
    for (idx, block) in blocks.iter().enumerate() {
        let bkey = format!("{key_prefix}-b{idx}");
        stack = stack.child(render_block(block, &bkey, ctx));
    }
    stack
}

fn render_block(block: &Block, block_key: &str, ctx: &mut RenderCtx<'_>) -> El {
    match block {
        Block::Para(inl) => {
            let font = ctx.body_style();
            let ink = ctx.base_ink();
            render_inline_el(inl, ReferencePlace::Text, font, ink, block_key, ctx)
        }
        Block::Heading(level, inl) => {
            let (font, ink) = ctx.heading_style(*level);
            col()
                .key(block_key.to_owned())
                .w_full()
                .pt(if *level <= 2 { 6.0 } else { 4.0 })
                .child(render_inline_el(
                    inl,
                    ReferencePlace::Heading,
                    font,
                    ink,
                    &format!("{block_key}-h"),
                    ctx,
                ))
        }
        Block::Code(code) => {
            let lang = ctx.take_code_lang();
            let fenced = wrap_in_fence(lang.unwrap_or(""), code);
            plain_markdown_el(&fenced, block_key, false, ctx.muted, ctx.theme)
        }
        Block::Diff(diff) => {
            let fenced = wrap_in_fence("diff", diff);
            plain_markdown_el(&fenced, block_key, false, ctx.muted, ctx.theme)
        }
        Block::Mermaid(src) => {
            let fenced = wrap_in_fence("mermaid", src);
            plain_markdown_el(&fenced, block_key, false, ctx.muted, ctx.theme)
        }
        Block::Rule => col()
            .key(block_key.to_owned())
            .w_full()
            .py(6.0)
            .child(el().w_full().h(1.0).fill(ctx.theme.colors.border_subtle)),
        Block::Image { src, alt, title } => {
            let label = if !alt.trim().is_empty() {
                alt.clone()
            } else if !title.trim().is_empty() {
                title.clone()
            } else {
                src.clone()
            };
            if is_http_or_https_url(src) {
                let href = src.clone();
                row()
                    .key(block_key.to_owned())
                    .gap(4.0)
                    .center_y()
                    .cursor(Cursor::Pointer)
                    .help(href.clone())
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        open_external_url(s, &href, tx);
                    })
                    .child(icon(&icons::EXTERNAL, 12.0).color(ctx.theme.colors.accent))
                    .child(
                        text(label)
                            .font(ctx.theme.kit.ty.ui)
                            .color(ctx.theme.colors.accent)
                            .wrap_anywhere(),
                    )
            } else {
                text(label)
                    .key(block_key.to_owned())
                    .font(ctx.theme.kit.ty.ui)
                    .color(ctx.theme.colors.text_muted)
                    .wrap_anywhere()
            }
        }
        Block::Quote(inner) => col()
            .key(block_key.to_owned())
            .w_full()
            .min_w(0.0)
            .pl(12.0)
            .py(2.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], ctx.theme.colors.border_strong)
            .child(render_blocks(inner, &format!("{block_key}-q"), ctx)),
        Block::List { start, items } => {
            let mut list = col().key(block_key.to_owned()).w_full().min_w(0.0).gap(6.0);
            for (idx, item_blocks) in items.iter().enumerate() {
                let checkbox = ctx.take_list_checkbox();
                let marker_el = if let Some(cb) = checkbox {
                    render_task_checkbox(cb, &format!("{block_key}-chk{idx}"), ctx.theme)
                } else if let Some(n) = start {
                    row()
                        .min_w(22.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .pt(2.0)
                        .child(
                            text(format!("{}.", n.saturating_add(idx as u64)))
                                .font(ctx.theme.tabular_sm())
                                .color(ctx.theme.colors.text_faint),
                        )
                } else {
                    row().w(14.0).shrink_by(0.0).justify_end().pt(2.0).child(
                        text("•")
                            .font(ctx.theme.tabular_sm())
                            .color(ctx.theme.colors.text_faint),
                    )
                };
                let item_body = render_blocks(item_blocks, &format!("{block_key}-i{idx}"), ctx);
                list = list.child(
                    row()
                        .key(format!("{block_key}-li{idx}"))
                        .w_full()
                        .min_w(0.0)
                        .gap(6.0)
                        .items_start()
                        .child(marker_el)
                        .child(col().grow(1.0).shrink().min_w(0.0).child(item_body)),
                );
            }
            list
        }
        Block::Table(table) => render_table(table, block_key, ctx),
    }
}

fn render_task_checkbox(state: TaskCheckbox, key: &str, theme: &UsineTheme) -> El {
    let box_el = match state {
        TaskCheckbox::Done => row()
            .key(key)
            .size(14.0, 14.0)
            .center()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.accent)
            .border(1.0, tone_border(theme.colors.accent))
            .label("Checked")
            .child(
                icon(&icons::CHECK, 10.0)
                    .color(theme.colors.ink_on_accent)
                    .a11y_hidden(),
            ),
        TaskCheckbox::Open => row()
            .key(key)
            .size(14.0, 14.0)
            .center()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface.alpha(0.35))
            .border(1.0, theme.colors.border_input)
            .label("Unchecked"),
        TaskCheckbox::Active => row()
            .key(key)
            .size(14.0, 14.0)
            .center()
            .radius(theme.kit.radius.xs)
            .fill(theme.colors.surface.alpha(0.35))
            .border(1.0, tone_border(theme.colors.accent))
            .label("In progress")
            .child(
                el().size(6.0, 6.0)
                    .radius(999.0)
                    .fill(theme.colors.accent)
                    .a11y_hidden(),
            ),
    };
    row().pt(4.0).shrink_by(0.0).child(box_el)
}

fn estimate_cell_width(inl: &Inline, font: TextStyle, ctx: &RenderCtx<'_>) -> f32 {
    let replacements = collect_inline_replacements(inl, ctx.scope, ctx.catalog);
    let mono_font = ctx.theme.kit.ty.mono;
    let mut content_w = 0.0_f32;
    let mut cursor = 0usize;
    for rep in replacements {
        if cursor < rep.start
            && let Some(slice) = inl.text.get(cursor..rep.start)
        {
            content_w += measure_width(slice, font);
        }
        content_w += match &rep.resolved {
            ResolvedReference::Task(task_ref) => {
                build_task_chip(
                    task_ref,
                    ReferencePlace::Cell,
                    "est",
                    0,
                    &ctx.state.commands,
                    ctx.theme,
                )
                .1
            }
            ResolvedReference::Run(run_ref) => {
                build_run_chip(run_ref, "est", 0, &ctx.state.commands, ctx.theme).1
            }
            ResolvedReference::Label(label_ref) => {
                build_label_chip(label_ref, "est", 0, ctx.theme).1
            }
            ResolvedReference::Source(src_ref) => measure_width(&src_ref.display, mono_font),
            ResolvedReference::ExternalIssue(ext_ref) => measure_width(&ext_ref.display, font),
            ResolvedReference::Loop(loop_ref) => measure_width(&loop_ref.name, mono_font),
            ResolvedReference::Agent(name) => measure_width(name, mono_font),
            ResolvedReference::Worker(name) => measure_width(name, mono_font),
        };
        cursor = rep.end;
    }
    if cursor < inl.text.len()
        && let Some(slice) = inl.text.get(cursor..inl.text.len())
    {
        content_w += measure_width(slice, font);
    }
    // Cell horizontal padding (`px(10.0) * 2`) + small breathing margin.
    content_w + 24.0
}

fn render_table(table: &Table, block_key: &str, ctx: &mut RenderCtx<'_>) -> El {
    let theme = ctx.theme;
    let col_count = table
        .head
        .len()
        .max(table.rows.iter().map(Vec::len).max().unwrap_or(0));
    if col_count == 0 {
        return el().key(block_key.to_owned());
    }

    let cell_font = theme.kit.ty.ui;
    let head_font = theme.kit.ty.ui_medium;

    // Compute shared column widths across header and all rows so every column aligns strictly.
    let mut col_widths = vec![TABLE_MIN_COL_WIDTH; col_count];
    for (c_idx, inl) in table.head.iter().enumerate() {
        if let Some(slot) = col_widths.get_mut(c_idx) {
            *slot = slot.max(estimate_cell_width(inl, head_font, ctx));
        }
    }
    for cells in &table.rows {
        for (c_idx, inl) in cells.iter().enumerate() {
            if let Some(slot) = col_widths.get_mut(c_idx) {
                *slot = slot.max(estimate_cell_width(inl, cell_font, ctx));
            }
        }
    }
    for w in &mut col_widths {
        *w = w.clamp(TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH).ceil();
    }
    let total_w: f32 = col_widths.iter().sum::<f32>().max(1.0);

    let mut tbl = col()
        .w_full()
        .min_w(total_w)
        .radius(theme.kit.radius.sm)
        .clip_rounded(theme.kit.radius.sm)
        .border_layout()
        .border(1.0, theme.colors.border_subtle);

    if !table.head.is_empty() {
        let mut head_row = row()
            .w_full()
            .corners(inset_header_corners(theme.kit.radius.sm))
            .fill(theme.colors.panel)
            .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle);
        for (c_idx, &col_w) in col_widths.iter().enumerate() {
            let align = table.align.get(c_idx).copied().unwrap_or(Align::Start);
            let cell_el = match table.head.get(c_idx) {
                Some(inl) => render_inline_el(
                    inl,
                    ReferencePlace::Cell,
                    head_font,
                    theme.colors.text,
                    &format!("{block_key}-th{c_idx}"),
                    ctx,
                )
                .align(align),
                None => text("").font(head_font),
            };
            head_row = head_row.child(
                col()
                    .key(format!("{block_key}-th-cell-{c_idx}"))
                    .w_frac(col_w / total_w)
                    .shrink()
                    .min_w(col_w)
                    .px(8.0)
                    .py(6.0)
                    .clip_soft(0.0)
                    .child(cell_el),
            );
        }
        tbl = tbl.child(head_row);
    }

    for (r_idx, cells) in table.rows.iter().enumerate() {
        let mut body_row = row().w_full();
        if r_idx > 0 {
            body_row = body_row.border_sides([1.0, 0.0, 0.0, 0.0], theme.colors.border_subtle);
        }
        for (c_idx, &col_w) in col_widths.iter().enumerate() {
            let align = table.align.get(c_idx).copied().unwrap_or(Align::Start);
            let cell_el = match cells.get(c_idx) {
                Some(inl) => render_inline_el(
                    inl,
                    ReferencePlace::Cell,
                    cell_font,
                    ctx.base_ink(),
                    &format!("{block_key}-td{r_idx}-{c_idx}"),
                    ctx,
                )
                .align(align),
                None => text("").font(cell_font),
            };
            body_row = body_row.child(
                col()
                    .key(format!("{block_key}-td-cell-{r_idx}-{c_idx}"))
                    .w_frac(col_w / total_w)
                    .shrink()
                    .min_w(col_w)
                    .px(8.0)
                    .py(6.0)
                    .clip_soft(0.0)
                    .child(cell_el),
            );
        }
        tbl = tbl.child(body_row);
    }

    col()
        .key(block_key.to_owned())
        .w_full()
        .min_w(0.0)
        .scroll_x()
        .child(tbl)
        .scroll_bar_styled(theme.scroll_bar())
}
