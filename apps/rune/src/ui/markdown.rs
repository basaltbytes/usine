//! Shared rich Markdown renderer with Catppuccin Mocha copyable code frames and inline
//! reference chips (`TaskChip`, `RunChip`, `LabelBadge`, `Source`, `ExternalIssue`, `Loop`,
//! and in full mode `Agent` and `Worker`).

use std::collections::HashMap;
use std::rc::Rc;

use rune::{
    Align, Color, Cursor, El, InlineAlign, InlineBox, Link, LinkPaint, Span, TextStyle, Tx, col,
    el, icon, rich, row, text,
};
use rune_kit::markdown::{Block, CodeFrame, Inline, MarkdownStyle, Style, Table, parse_cached};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Markdown, ScrollBar};
use usine_rune_core::api::types::is_pr_kind;
use usine_rune_core::references::{
    ReferenceCatalog, ReferencePlace, ReferenceScope, ResolvedLabelRef, ResolvedReference,
    ResolvedRunRef, ResolvedTaskRef, has_reference_candidate, parse_code_reference,
    resolve_reference, scan_text_references_with_bounds,
};

use crate::state::{AppState, Route};
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    github_label_chip_with_max_w, is_http_or_https_url, is_root_relative_link, item_state_icon,
    open_external_url, open_markdown_link, usine_mark_running_el,
};

const MAX_SENTENCE_TITLE_WIDTH: f32 = 160.0;
const MAX_HEADING_TITLE_WIDTH: f32 = 220.0;
const MAX_STATUS_TEXT_WIDTH: f32 = 160.0;
const MAX_RUN_LABEL_WIDTH: f32 = 160.0;
const MAX_LABEL_TEXT_WIDTH: f32 = 140.0;
const TABLE_MIN_COL_WIDTH: f32 = 88.0;
const TABLE_MAX_COL_WIDTH: f32 = 320.0;
const CHIP_HEIGHT: f32 = 22.0;
const LABEL_CHIP_HEIGHT: f32 = 20.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TaskCheckbox {
    Open,
    Active,
    Done,
}

struct MarkdownStructure {
    code_langs: Vec<Option<String>>,
    list_checkboxes: Vec<Option<TaskCheckbox>>,
}

#[derive(Clone)]
enum LinkAction {
    MarkdownUrl(String),
    ExternalUrl(String),
    Loop { project_id: String, name: String },
    Agent(String),
    Worker(String),
}

struct InlineReplacement {
    start: usize,
    end: usize,
    resolved: ResolvedReference,
}

/// Sanitizes dynamic DOM key fragments so `scroll_into_view_in` (which splits on `'/'`) never breaks.
pub fn sanitize_key_segment(raw: &str) -> String {
    raw.chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// Shared Catppuccin Mocha `DiagramStyle` for native `rune-mermaid` rendering across all 17
/// supported diagram families.
pub fn catppuccin_diagram_style(theme: &UsineTheme) -> rune_kit::mermaid::DiagramStyle {
    let c = &theme.colors;
    let mut style = rune_kit::mermaid::DiagramStyle::neutral(true).min_scale(0.65);
    style.text = c.text;
    style.muted = c.subtext0;
    // Keep `surface` opaque so `rune-mermaid` flattens translucent strokes cleanly over it.
    style.surface = c.mantle;
    style.surface_border = c.border_subtle;
    style.node_fill = c.surface0;
    style.node_border = c.surface1;
    style.line = c.subtext1;
    style.cluster_fill = c.surface0.alpha(0.32);
    // Opaque warm Catppuccin Mocha amber-tinted card over `mantle` so sequence lifelines
    // and graph edges never bleed behind notes or git tag badges.
    style.note_fill = crate::theme::rgb(0x3a, 0x35, 0x2b);
    style.note_border = c.warning.alpha(0.42);
    style.font = TextStyle {
        size: 12.5,
        line_height: 17.0,
        ..theme.kit.ty.ui
    };
    style.max_width = 760.0;
    style
}

/// Shared Catppuccin Mocha `MarkdownStyle` with themed native `rune-mermaid` diagram styling.
pub fn catppuccin_markdown_style(theme: &UsineTheme, muted: bool) -> MarkdownStyle {
    let c = &theme.colors;
    let diagram = catppuccin_diagram_style(theme);
    let mut style = MarkdownStyle::from_kit(&theme.kit)
        .diagram(diagram.node_fill, diagram.node_border, diagram.line)
        .diagram_surface(diagram.surface, diagram.surface_border, diagram.cluster_fill)
        .diagram_note(diagram.note_fill, diagram.note_border)
        .diagram_font(diagram.font)
        .diagram_max_width(diagram.max_width)
        .diagram_min_scale(0.65)
        .diagram_hover(c.mauve, false);
    if muted {
        style = style.text(c.subtext0);
    }
    style
}

/// Renders Markdown using `rune_kit::Markdown` with copyable Catppuccin Mocha fenced code frames
/// and native Catppuccin-styled `rune-mermaid` diagrams.
pub fn plain_markdown_el(
    body: &str,
    key: &str,
    streaming: bool,
    muted: bool,
    theme: &UsineTheme,
) -> El {
    let kit = theme.kit.clone();
    let mono_sm = theme.mono_sm();
    let mantle = theme.colors.mantle;
    let crust = theme.colors.crust;
    let overlay0 = theme.colors.overlay0;
    let border_subtle = theme.colors.border_subtle;
    let radius_sm = theme.kit.radius.sm;
    let key_safe = sanitize_key_segment(key);

    let md_style = catppuccin_markdown_style(theme, muted);

    let mut md = Markdown::new(body)
        .style(md_style)
        .scroll_wide(true)
        .selectable(true)
        .streaming(streaming)
        .code_frame(move |card: El, frame: &CodeFrame<'_>| {
            let lang_label = frame
                .language
                .filter(|l| !l.trim().is_empty())
                .unwrap_or("text")
                .to_owned();
            let copy_src = frame.source.to_owned();
            let header = row()
                .key(format!("md-code-header-{}", frame.index))
                .w_full()
                .px(10.0)
                .py(4.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .fill(mantle)
                .border_sides([0.0, 0.0, 1.0, 0.0], border_subtle)
                .child(text(lang_label).font(mono_sm).color(overlay0))
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label("Copy code")
                        .help("Copy code")
                        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                            tx.copy(copy_src.clone());
                            s.push_toast("Copied code to clipboard", false);
                        })
                        .build(&kit)
                        .key(format!("md-code-copy-{}", frame.index)),
                );
            col()
                .key(format!("md-code-frame-{}", frame.index))
                .w_full()
                .min_w(0.0)
                .radius(radius_sm)
                .clip_rounded(radius_sm)
                .fill(crust)
                .border(1.0, border_subtle)
                .child(header)
                .child(card)
        })
        .code_frame_key(if muted {
            "mocha-code-frame-muted-v1"
        } else {
            "mocha-code-frame-v1"
        })
        .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_markdown_link(s, url, tx));
    if streaming {
        md = md.reveal(0.16);
    }
    col()
        .w_full()
        .min_w(0.0)
        .child(md.build(&theme.kit).key(key_safe))
}

/// Renders Markdown prose with inline reference chips (`TaskChip`, `RunChip`, `LabelBadge`,
/// `Source`, `ExternalIssue`, and essential-mode `Loop` links) resolved against `scope` and
/// `state`'s loaded catalog.
///
/// Streaming outputs and bodies without reference candidates take the zero-overhead fast path
/// directly through [`plain_markdown_el`].
pub fn usine_markdown_el(
    body: &str,
    scope: ReferenceScope<'_>,
    state: &AppState,
    key: &str,
    streaming: bool,
    muted: bool,
    theme: &UsineTheme,
) -> El {
    if streaming || !has_reference_candidate(body) {
        return plain_markdown_el(body, key, streaming, muted, theme);
    }

    let blocks = parse_cached(body);
    let catalog = state.reference_catalog();
    if !blocks_have_resolved_refs(&blocks, scope, catalog) {
        return plain_markdown_el(body, key, false, muted, theme);
    }

    let structure = scan_markdown_structure(body);
    let mut ctx = RenderCtx {
        scope,
        catalog,
        muted,
        theme,
        fence_langs: &structure.code_langs,
        next_code_fence: 0,
        list_checkboxes: &structure.list_checkboxes,
        next_list_item: 0,
    };

    let root_key = sanitize_key_segment(key);
    render_blocks(&blocks, &root_key, &mut ctx)
}

struct RenderCtx<'a> {
    scope: ReferenceScope<'a>,
    catalog: ReferenceCatalog<'a>,
    muted: bool,
    theme: &'a UsineTheme,
    fence_langs: &'a [Option<String>],
    next_code_fence: usize,
    list_checkboxes: &'a [Option<TaskCheckbox>],
    next_list_item: usize,
}

impl RenderCtx<'_> {
    fn base_ink(&self) -> Color {
        if self.muted {
            self.theme.colors.subtext0
        } else {
            self.theme.colors.text
        }
    }

    fn body_style(&self) -> TextStyle {
        TextStyle {
            line_height: 22.4,
            ..self.theme.kit.ty.body
        }
    }

    fn heading_style(&self, level: u8) -> (TextStyle, Color) {
        let size = match level {
            1 => (17.0, 24.0),
            2 => (15.0, 24.0),
            _ => (13.0, 20.0),
        };
        let color = if level >= 4 || self.muted {
            self.theme.colors.subtext0
        } else {
            self.theme.colors.text
        };
        (
            TextStyle::new(size.0, 600.0).lh(size.1).tracking(-0.1),
            color,
        )
    }

    fn take_code_lang(&mut self) -> Option<&str> {
        let lang = self
            .fence_langs
            .get(self.next_code_fence)
            .and_then(|opt| opt.as_deref());
        self.next_code_fence = self.next_code_fence.saturating_add(1);
        lang
    }

    fn take_list_checkbox(&mut self) -> Option<TaskCheckbox> {
        let check = self
            .list_checkboxes
            .get(self.next_list_item)
            .copied()
            .flatten();
        self.next_list_item = self.next_list_item.saturating_add(1);
        check
    }
}

fn blocks_have_resolved_refs(
    blocks: &[Block],
    scope: ReferenceScope<'_>,
    catalog: ReferenceCatalog<'_>,
) -> bool {
    blocks.iter().any(|block| match block {
        Block::Para(inl) | Block::Heading(_, inl) => inline_has_resolved_refs(inl, scope, catalog),
        Block::List { items, .. } => items
            .iter()
            .any(|item| blocks_have_resolved_refs(item, scope, catalog)),
        Block::Quote(inner) => blocks_have_resolved_refs(inner, scope, catalog),
        Block::Table(tbl) => {
            tbl.head
                .iter()
                .any(|c| inline_has_resolved_refs(c, scope, catalog))
                || tbl.rows.iter().any(|r| {
                    r.iter()
                        .any(|c| inline_has_resolved_refs(c, scope, catalog))
                })
        }
        Block::Code(_) | Block::Diff(_) | Block::Mermaid(_) | Block::Rule | Block::Image { .. } => {
            false
        }
    })
}

fn inline_has_resolved_refs(
    inl: &Inline,
    scope: ReferenceScope<'_>,
    catalog: ReferenceCatalog<'_>,
) -> bool {
    !collect_inline_replacements(inl, scope, catalog).is_empty()
}

fn render_blocks(blocks: &[Block], key_prefix: &str, ctx: &mut RenderCtx<'_>) -> El {
    let mut stack = col().key(key_prefix.to_owned()).w_full().min_w(0.0).gap(10.0);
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
                    .gap(5.0)
                    .center_y()
                    .cursor(Cursor::Pointer)
                    .help(href.clone())
                    .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
                        open_external_url(s, &href, tx);
                    })
                    .child(icon(&icons::EXTERNAL, 12.0).color(ctx.theme.colors.mauve))
                    .child(
                        text(label)
                            .font(ctx.theme.kit.ty.ui)
                            .color(ctx.theme.colors.mauve)
                            .wrap(),
                    )
            } else {
                text(label)
                    .key(block_key.to_owned())
                    .font(ctx.theme.kit.ty.ui)
                    .color(ctx.theme.colors.subtext0)
                    .wrap()
            }
        }
        Block::Quote(inner) => col()
            .key(block_key.to_owned())
            .w_full()
            .min_w(0.0)
            .pl(12.0)
            .py(2.0)
            .border_sides([0.0, 0.0, 0.0, 2.0], ctx.theme.colors.surface1)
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
                                .color(ctx.theme.colors.overlay0),
                        )
                } else {
                    row()
                        .w(14.0)
                        .shrink_by(0.0)
                        .justify_end()
                        .pt(2.0)
                        .child(
                            text("•")
                                .font(ctx.theme.tabular_sm())
                                .color(ctx.theme.colors.overlay0),
                        )
                };
                let item_body =
                    render_blocks(item_blocks, &format!("{block_key}-i{idx}"), ctx);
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
            .radius(3.5)
            .fill(theme.colors.mauve)
            .border(1.0, theme.colors.mauve)
            .label("Checked")
            .child(icon(&icons::CHECK, 10.0).color(theme.colors.crust).a11y_hidden()),
        TaskCheckbox::Open => row()
            .key(key)
            .size(14.0, 14.0)
            .center()
            .radius(3.5)
            .fill(theme.colors.surface0.alpha(0.35))
            .border(1.0, theme.colors.border_input)
            .label("Unchecked"),
        TaskCheckbox::Active => row()
            .key(key)
            .size(14.0, 14.0)
            .center()
            .radius(3.5)
            .fill(theme.colors.surface0.alpha(0.35))
            .border(1.0, theme.colors.mauve.alpha(0.65))
            .label("In progress")
            .child(
                el().size(6.0, 6.0)
                    .radius(3.0)
                    .fill(theme.colors.mauve)
                    .a11y_hidden(),
            ),
    };
    row().pt(4.0).shrink_by(0.0).child(box_el)
}

fn estimate_cell_width(inl: &Inline, font: TextStyle, ctx: &RenderCtx<'_>) -> f32 {
    let replacements = collect_inline_replacements(inl, ctx.scope, ctx.catalog);
    let mono_font = TextStyle {
        size: font.size * 0.9,
        ..font
    }
    .mono();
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
                build_task_chip(task_ref, ReferencePlace::Cell, "est", 0, ctx.theme).1
            }
            ResolvedReference::Run(run_ref) => {
                build_run_chip(run_ref, "est", 0, ctx.theme).1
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

    let cell_font = TextStyle::new(13.0, 400.0).lh(20.0).features("'tnum' 1");
    let head_font = TextStyle::new(12.5, 600.0).lh(18.0).features("'tnum' 1");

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
        .border(1.0, theme.colors.border_subtle);

    if !table.head.is_empty() {
        let mut head_row = row()
            .w_full()
            .fill(theme.colors.mantle)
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
                    .px(10.0)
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
                    .px(10.0)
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
        .scroll_bar(&theme.kit)
}

fn collect_inline_replacements(
    inl: &Inline,
    scope: ReferenceScope<'_>,
    catalog: ReferenceCatalog<'_>,
) -> Vec<InlineReplacement> {
    let text_len = inl.text.len();
    if text_len == 0 {
        return Vec::new();
    }

    // Protected byte intervals (explicit Markdown links and non-prose spans).
    let link_ranges: Vec<(usize, usize)> = inl.links.iter().map(|(a, b, _)| (*a, *b)).collect();
    let overlaps_link = |a: usize, b: usize| link_ranges.iter().any(|&(la, lb)| a < lb && la < b);

    let mut replacements: Vec<InlineReplacement> = Vec::new();
    let mut excluded_from_prose: Vec<(usize, usize)> = link_ranges.clone();

    // 1. Inspect every `Style::Code` span (expanding across adjacent `Style::CodePad` wrappers).
    for &(start, end, st) in &inl.spans {
        if matches!(st, Style::Code | Style::CodePad | Style::Math) {
            excluded_from_prose.push((start, end));
        }
        if st != Style::Code || start >= end || end > text_len {
            continue;
        }
        if overlaps_link(start, end) {
            continue;
        }
        let Some(code_slice) = inl.text.get(start..end) else {
            continue;
        };
        let Some(raw) = parse_code_reference(code_slice) else {
            continue;
        };
        let Some(resolved) = resolve_reference(&raw, scope, catalog) else {
            continue;
        };
        let mut outer_start = start;
        let mut outer_end = end;
        for &(pa, pb, pst) in &inl.spans {
            if pst == Style::CodePad {
                if pb == start {
                    outer_start = outer_start.min(pa);
                }
                if pa == end {
                    outer_end = outer_end.max(pb);
                }
            }
        }
        replacements.push(InlineReplacement {
            start: outer_start,
            end: outer_end,
            resolved,
        });
    }

    // 2. Scan plain prose gaps outside links, code, code padding, and math spans.
    excluded_from_prose.sort_unstable();
    let mut merged_excluded: Vec<(usize, usize)> = Vec::with_capacity(excluded_from_prose.len());
    for (a, b) in excluded_from_prose {
        if a >= b {
            continue;
        }
        match merged_excluded.last_mut() {
            Some((_, last_end)) if a <= *last_end => *last_end = (*last_end).max(b),
            _ => merged_excluded.push((a, b)),
        }
    }

    let prev_char_before = |pos: usize| -> Option<char> {
        let mut cur = pos;
        loop {
            let mut stepped = false;
            for &(sa, sb, st) in &inl.spans {
                if st == Style::CodePad && sb == cur && sa < cur {
                    cur = sa;
                    stepped = true;
                    break;
                }
            }
            if !stepped {
                break;
            }
        }
        inl.text.get(..cur)?.chars().next_back()
    };

    let next_char_after = |pos: usize| -> Option<char> {
        let mut cur = pos;
        loop {
            let mut stepped = false;
            for &(sa, sb, st) in &inl.spans {
                if st == Style::CodePad && sa == cur && sb > cur {
                    cur = sb;
                    stepped = true;
                    break;
                }
            }
            if !stepped {
                break;
            }
        }
        inl.text.get(cur..)?.chars().next()
    };

    let mut prose_cursor = 0usize;
    let mut scan_prose_slice = |from: usize, to: usize| {
        if from >= to || to > text_len {
            return;
        }
        let Some(slice) = inl.text.get(from..to) else {
            return;
        };
        let initial_prev = prev_char_before(from);
        let trailing_next = next_char_after(to);
        for m in scan_text_references_with_bounds(slice, initial_prev, trailing_next) {
            if let Some(resolved) = resolve_reference(&m.reference, scope, catalog) {
                replacements.push(InlineReplacement {
                    start: from + m.start,
                    end: from + m.end,
                    resolved,
                });
            }
        }
    };

    for (ex_start, ex_end) in merged_excluded {
        if prose_cursor < ex_start {
            scan_prose_slice(prose_cursor, ex_start);
        }
        prose_cursor = prose_cursor.max(ex_end);
    }
    if prose_cursor < text_len {
        scan_prose_slice(prose_cursor, text_len);
    }

    replacements.sort_by_key(|r| r.start);
    // Drop any overlapping matches defensively (keeps earliest).
    let mut non_overlapping: Vec<InlineReplacement> = Vec::with_capacity(replacements.len());
    let mut last_end = 0usize;
    for rep in replacements {
        if rep.start >= last_end {
            last_end = rep.end;
            non_overlapping.push(rep);
        }
    }
    non_overlapping
}

fn render_inline_el(
    inl: &Inline,
    place: ReferencePlace,
    font: TextStyle,
    base_color: Color,
    key_prefix: &str,
    ctx: &RenderCtx<'_>,
) -> El {
    let theme = ctx.theme;
    let replacements = collect_inline_replacements(inl, ctx.scope, ctx.catalog);

    let mut out_text = String::with_capacity(inl.text.len());
    let mut out_spans: Vec<Span> = Vec::new();
    let mut out_strikes: Vec<(usize, usize)> = Vec::new();
    let mut out_uncopied: Vec<(usize, usize)> = Vec::new();
    let mut out_links: Vec<Link> = Vec::new();
    let mut link_actions: HashMap<String, LinkAction> = HashMap::new();
    let mut inline_boxes: Vec<(usize, InlineBox, El)> = Vec::new();
    let mut next_link_id = 0usize;
    let mut next_chip_id = 0usize;

    let push_unreplaced = |seg_start: usize,
                               seg_end: usize,
                               out_text: &mut String,
                               out_spans: &mut Vec<Span>,
                               out_strikes: &mut Vec<(usize, usize)>,
                               out_uncopied: &mut Vec<(usize, usize)>,
                               out_links: &mut Vec<Link>,
                               link_actions: &mut HashMap<String, LinkAction>,
                               next_link_id: &mut usize| {
        if seg_start >= seg_end {
            return;
        }
        let Some(slice) = inl.text.get(seg_start..seg_end) else {
            return;
        };
        let out_base = out_text.len();
        out_text.push_str(slice);

        // Emit link spans & interactive Link ranges overlapping this segment.
        let mut segment_links: Vec<(usize, usize)> = Vec::new();
        for (la, lb, url) in &inl.links {
            let a = (*la).max(seg_start);
            let b = (*lb).min(seg_end);
            if a >= b {
                continue;
            }
            let oa = out_base + (a - seg_start);
            let ob = out_base + (b - seg_start);
            segment_links.push((oa, ob));
            let lid = format!("md-link-{next_link_id}");
            *next_link_id += 1;
            link_actions.insert(lid.clone(), LinkAction::MarkdownUrl(url.clone()));
            out_spans.push(
                Span::new(oa, ob)
                    .color(theme.colors.mauve)
                    .underline(theme.colors.mauve.alpha(0.45)),
            );
            let mut link = Link::new(oa..ob, lid)
                .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve));
            if is_http_or_https_url(url) {
                link = link.href(url.clone()).help(url.clone());
            } else if is_root_relative_link(url) {
                link = link.help(url.clone());
            }
            out_links.push(link);
        }

        // Emit non-link markdown styles overlapping this segment.
        for &(sa, sb, st) in &inl.spans {
            let a = sa.max(seg_start);
            let b = sb.min(seg_end);
            if a >= b {
                continue;
            }
            let oa = out_base + (a - seg_start);
            let ob = out_base + (b - seg_start);
            let inside_link = segment_links.iter().any(|&(la, lb)| oa >= la && ob <= lb);
            match st {
                Style::Strong => {
                    out_spans.push(Span::new(oa, ob).weight(670.0));
                }
                Style::Em => {
                    out_spans.push(Span::new(oa, ob).italic());
                }
                Style::Strike => {
                    out_strikes.push((oa, ob));
                }
                Style::Code => {
                    let mut sp = Span::new(oa, ob).mono().size(font.size * 0.9);
                    if !inside_link {
                        sp = sp
                            .color(theme.colors.subtext1)
                            .bg(theme.colors.text.alpha(0.08), 3.0);
                    }
                    out_spans.push(sp);
                }
                Style::CodePad => {
                    out_spans.push(Span::new(oa, ob).size(font.size * 0.45));
                    out_uncopied.push((oa, ob));
                }
                Style::Link | Style::Math => {}
            }
        }
    };

    let mut cursor = 0usize;
    for rep in replacements {
        if cursor < rep.start {
            push_unreplaced(
                cursor,
                rep.start,
                &mut out_text,
                &mut out_spans,
                &mut out_strikes,
                &mut out_uncopied,
                &mut out_links,
                &mut link_actions,
                &mut next_link_id,
            );
        }
        let chip_idx = next_chip_id;
        next_chip_id += 1;

        match rep.resolved {
            ResolvedReference::Task(task_ref) => {
                let (chip_el, width) =
                    build_task_chip(&task_ref, place, key_prefix, chip_idx, theme);
                let at = out_text.len();
                inline_boxes.push((
                    at,
                    InlineBox::new(width, CHIP_HEIGHT).align(InlineAlign::TextCenter),
                    chip_el,
                ));
            }
            ResolvedReference::Run(run_ref) => {
                let (chip_el, width) = build_run_chip(&run_ref, key_prefix, chip_idx, theme);
                let at = out_text.len();
                inline_boxes.push((
                    at,
                    InlineBox::new(width, CHIP_HEIGHT).align(InlineAlign::TextCenter),
                    chip_el,
                ));
            }
            ResolvedReference::Label(label_ref) => {
                let (chip_el, width) = build_label_chip(&label_ref, key_prefix, chip_idx, theme);
                let at = out_text.len();
                inline_boxes.push((
                    at,
                    InlineBox::new(width, LABEL_CHIP_HEIGHT).align(InlineAlign::TextCenter),
                    chip_el,
                ));
            }
            ResolvedReference::Source(src_ref) => {
                let start = out_text.len();
                out_text.push_str(&src_ref.display);
                let end = out_text.len();
                let lid = format!("ref-source-{next_link_id}");
                next_link_id += 1;
                link_actions.insert(lid.clone(), LinkAction::ExternalUrl(src_ref.url.clone()));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(font.size * 0.9)
                        .color(theme.colors.mauve)
                        .underline(theme.colors.mauve.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .href(src_ref.url.clone())
                        .help(src_ref.url)
                        .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve)),
                );
            }
            ResolvedReference::ExternalIssue(ext_ref) => {
                let start = out_text.len();
                out_text.push_str(&ext_ref.display);
                let end = out_text.len();
                let lid = format!("ref-ext-{next_link_id}");
                next_link_id += 1;
                link_actions.insert(lid.clone(), LinkAction::ExternalUrl(ext_ref.url.clone()));
                out_spans.push(
                    Span::new(start, end)
                        .color(theme.colors.mauve)
                        .underline(theme.colors.mauve.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .href(ext_ref.url.clone())
                        .help(ext_ref.url)
                        .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve)),
                );
            }
            ResolvedReference::Loop(loop_ref) => {
                let start = out_text.len();
                out_text.push_str(&loop_ref.name);
                let end = out_text.len();
                let lid = format!("ref-loop-{next_link_id}");
                next_link_id += 1;
                let help = format!("Open loop {}", loop_ref.name);
                link_actions.insert(
                    lid.clone(),
                    LinkAction::Loop {
                        project_id: loop_ref.project_id,
                        name: loop_ref.name,
                    },
                );
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(font.size * 0.9)
                        .color(theme.colors.mauve)
                        .underline(theme.colors.mauve.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .help(help)
                        .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve)),
                );
            }
            ResolvedReference::Agent(name) => {
                let start = out_text.len();
                out_text.push_str(&name);
                let end = out_text.len();
                let lid = format!("ref-agent-{next_link_id}");
                next_link_id += 1;
                let help = format!("Open agent {name}");
                link_actions.insert(lid.clone(), LinkAction::Agent(name));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(font.size * 0.9)
                        .color(theme.colors.mauve)
                        .underline(theme.colors.mauve.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .help(help)
                        .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve)),
                );
            }
            ResolvedReference::Worker(name) => {
                let start = out_text.len();
                out_text.push_str(&name);
                let end = out_text.len();
                let lid = format!("ref-worker-{next_link_id}");
                next_link_id += 1;
                let help = format!("Open worker {name}");
                link_actions.insert(lid.clone(), LinkAction::Worker(name));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(font.size * 0.9)
                        .color(theme.colors.mauve)
                        .underline(theme.colors.mauve.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .help(help)
                        .hover(LinkPaint::default().color(theme.colors.mauve).underline(theme.colors.mauve)),
                );
            }
        }
        cursor = rep.end;
    }

    if cursor < inl.text.len() {
        push_unreplaced(
            cursor,
            inl.text.len(),
            &mut out_text,
            &mut out_spans,
            &mut out_strikes,
            &mut out_uncopied,
            &mut out_links,
            &mut link_actions,
            &mut next_link_id,
        );
    }

    let mut elem = rich(out_text, out_spans)
        .key(key_prefix.to_owned())
        .font(font)
        .color(base_color)
        .wrap_greedy()
        .w_full()
        .min_w(0.0);

    for (a, b) in out_strikes {
        elem = elem.strike(a, b, None);
    }
    for (a, b) in out_uncopied {
        elem = elem.uncopied(a..b);
    }
    for link in out_links {
        elem = elem.link(link);
    }
    if !link_actions.is_empty() {
        let actions = Rc::new(link_actions);
        elem = elem.on_link(move |s: &mut AppState, id: &str, tx: &mut Tx| {
            let Some(action) = actions.get(id) else {
                return;
            };
            match action {
                LinkAction::MarkdownUrl(url) => open_markdown_link(s, url, tx),
                LinkAction::ExternalUrl(url) => open_external_url(s, url, tx),
                LinkAction::Loop { project_id, name } => activate_loop_link(s, project_id, name),
                LinkAction::Agent(name) => {
                    s.close_conversation_panel();
                    s.close_run_drawer();
                    s.request_navigate(Route::AgentDetail {
                        agent: name.clone(),
                    });
                }
                LinkAction::Worker(name) => {
                    s.close_conversation_panel();
                    s.close_run_drawer();
                    s.request_navigate(Route::WorkerDetail {
                        worker: name.clone(),
                    });
                }
            }
        });
    }
    for (at, slot, child) in inline_boxes {
        elem = elem.inline(at, slot, child);
    }

    elem.selectable(true)
        .selection_color(theme.kit.selection())
}

fn activate_loop_link(s: &mut AppState, project_id: &str, name: &str) {
    s.close_conversation_panel();
    s.close_run_drawer();
    let target_project = if !project_id.is_empty() {
        project_id.to_owned()
    } else if let Some(first) = s.ordered_projects().first() {
        first.project_id().into_owned()
    } else {
        return;
    };
    s.request_navigate(Route::Loops {
        project: target_project.clone(),
    });
    if matches!(&s.route, Route::Loops { project } if project == &target_project) {
        s.selected_loop = Some(name.to_owned());
        if s.loops_ui.drawer_loop.as_deref() != Some(name) {
            crate::ui::loops::open_loop_drawer(s, name);
        }
    }
}

fn measure_width(label: &str, style: TextStyle) -> f32 {
    let w = rune::text::measure(label, &[], style, None).0;
    if w.is_finite() { w.max(0.0) } else { 0.0 }
}

fn build_task_chip(
    task: &ResolvedTaskRef,
    place: ReferencePlace,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let cell = place == ReferencePlace::Cell;
    let glyph = item_state_icon(&task.kind, &task.state);
    let tone = theme.colors.item_state_tone(&task.state);
    let num_text = format!("#{}", task.number);
    let num_font = TextStyle::new(11.5, 500.0)
        .mono()
        .lh(16.0)
        .features("'tnum' 1");
    let title_font = theme.kit.ty.small;
    let status_font = theme.kit.ty.small;

    let num_w = measure_width(&num_text, num_font);
    let mark_w = 12.5 + 3.5 + num_w;

    let kind_word = if is_pr_kind(&task.kind) || task.state.starts_with("pr-") {
        "Pull request"
    } else {
        "Issue"
    };
    let tooltip = match task.status_words.as_deref() {
        Some(words) if !task.title.is_empty() => {
            format!("{kind_word} #{} — {} · {words}", task.number, task.title)
        }
        Some(words) => format!("{kind_word} #{} · {words}", task.number),
        None if !task.title.is_empty() => format!("{kind_word} #{} — {}", task.number, task.title),
        None => format!("{kind_word} #{}", task.number),
    };

    let mut content_w = mark_w;
    let mut parts_count = 1usize;

    let title_part: Option<(String, f32)> = if !cell && !task.title.is_empty() {
        let cap = if place == ReferencePlace::Text {
            MAX_SENTENCE_TITLE_WIDTH
        } else {
            MAX_HEADING_TITLE_WIDTH
        };
        let raw_w = measure_width(&task.title, title_font);
        let capped_w = raw_w.min(cap).ceil();
        content_w += capped_w;
        parts_count += 1;
        // Pass `cap` (not tight `capped_w`) to layout so Retina 2× sub-pixel shaping never
        // falsely truncates short titles.
        Some((task.title.clone(), cap))
    } else {
        None
    };

    let is_done = task.linked_done_pr.is_some()
        || task.status_words.as_deref() == Some("Done")
        || task.status_state.as_deref() == Some("Done");

    let status_part: Option<(El, f32)> = if is_done {
        let words = "Done";
        let words_w = if cell {
            0.0
        } else {
            measure_width(words, status_font)
                .min(MAX_STATUS_TEXT_WIDTH)
                .ceil()
        };
        let mut st_row = row()
            .gap(4.0)
            .center_y()
            .shrink_by(0.0)
            .child(icon(&icons::PR_MERGED, 12.0).color(theme.colors.mauve).a11y_hidden());
        let w = if cell {
            12.0
        } else {
            st_row = st_row.child(
                text(words)
                    .font(status_font)
                    .color(theme.colors.subtext0)
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            12.0 + 4.0 + words_w
        };
        content_w += w;
        parts_count += 1;
        Some((st_row, w))
    } else if let (Some(st_state), Some(words)) =
        (task.status_state.as_deref(), task.status_words.as_deref())
    {
        let running = st_state.eq_ignore_ascii_case("running");
        let (indicator, ind_w) = if running {
            (usine_mark_running_el(11.0, theme), 11.0)
        } else {
            (
                el().size(6.0, 6.0)
                    .radius(3.0)
                    .shrink_by(0.0)
                    .fill(theme.colors.state_tone(st_state))
                    .a11y_hidden(),
                6.0,
            )
        };
        let mut st_row = row().gap(4.0).center_y().shrink_by(0.0).child(indicator);
        let w = if cell {
            ind_w
        } else {
            let words_w = measure_width(words, status_font)
                .min(MAX_STATUS_TEXT_WIDTH)
                .ceil();
            st_row = st_row.child(
                text(words.to_owned())
                    .font(status_font)
                    .color(theme.colors.subtext0)
                    .max_w(MAX_STATUS_TEXT_WIDTH)
                    .truncate()
                    .shrink()
                    .min_w(0.0),
            );
            ind_w + 4.0 + words_w
        };
        content_w += w;
        parts_count += 1;
        Some((st_row, w))
    } else {
        None
    };

    let gaps_w = (parts_count.saturating_sub(1) as f32) * 5.0;
    // `El::border` occupies 0 layout width in Rune; size strictly to `px(7.0) * 2` + content + 1px subpixel cushion.
    let total_w = (14.0 + content_w + gaps_w + 1.0).ceil();

    let project = task.project_id.clone();
    let repository = task.repository.clone();
    let number = task.number;

    let mut chip = row()
        .key(format!("ref-task-{key_prefix}-{number}-{idx}"))
        .h(CHIP_HEIGHT)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .justify_center()
        .radius(999.0)
        .fill(theme.colors.surface0.alpha(0.35))
        .hover(theme.colors.surface0.alpha(0.75))
        .border(1.0, theme.colors.border_input)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .on_press(move |s: &mut AppState| {
            s.close_conversation_panel();
            s.close_run_drawer();
            s.request_navigate(Route::TaskDetail {
                project: project.clone(),
                repository: repository.clone(),
                number,
            });
        })
        .child(
            row()
                .gap(3.5)
                .center_y()
                .shrink_by(0.0)
                .child(icon(glyph, 12.5).color(tone).a11y_hidden())
                .child(text(num_text).font(num_font).color(tone)),
        );

    if let Some((title_str, cap)) = title_part {
        chip = chip.child(
            text(title_str)
                .font(title_font)
                .color(theme.colors.text)
                .max_w(cap)
                .truncate()
                .shrink()
                .min_w(0.0),
        );
    }
    if let Some((st_el, _)) = status_part {
        chip = chip.child(st_el);
    }

    (chip, total_w)
}

fn build_run_chip(
    run: &ResolvedRunRef,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let short_id: String = run.run_id.chars().take(8).collect();
    let (label_str, label_font) = match run.loop_name.as_deref() {
        Some(lp) if !lp.is_empty() => (lp.to_owned(), theme.kit.ty.small_medium),
        _ => (short_id.clone(), theme.mono_sm()),
    };
    let (indicator, ind_w) = match run.state.as_deref() {
        Some(st) if st.eq_ignore_ascii_case("running") => {
            (usine_mark_running_el(12.0, theme), 12.0)
        }
        Some(st) => (
            el().size(6.0, 6.0)
                .radius(3.0)
                .shrink_by(0.0)
                .fill(theme.colors.state_tone(st))
                .a11y_hidden(),
            6.0,
        ),
        None => (
            icon(&icons::TERMINAL, 12.0)
                .color(theme.colors.subtext0)
                .a11y_hidden(),
            12.0,
        ),
    };

    let label_w = measure_width(&label_str, label_font)
        .min(MAX_RUN_LABEL_WIDTH)
        .ceil();
    let total_w = (14.0 + ind_w + 5.0 + label_w + 1.0).ceil();
    let tooltip = match run.state.as_deref() {
        Some(st) => format!("Run {short_id} · {st}"),
        None => format!("Open run {short_id}"),
    };
    let run_id = run.run_id.clone();

    let chip = row()
        .key(format!("ref-run-{key_prefix}-{short_id}-{idx}"))
        .h(CHIP_HEIGHT)
        .px(7.0)
        .gap(5.0)
        .center_y()
        .justify_center()
        .radius(999.0)
        .fill(theme.colors.surface0.alpha(0.35))
        .hover(theme.colors.surface0.alpha(0.75))
        .border(1.0, theme.colors.border_input)
        .cursor(Cursor::Pointer)
        .help(tooltip.clone())
        .label(tooltip)
        .on_press(move |s: &mut AppState| {
            s.close_conversation_panel();
            s.open_run_drawer(run_id.clone());
        })
        .child(indicator)
        .child(
            text(label_str)
                .font(label_font)
                .color(theme.colors.text)
                .max_w(MAX_RUN_LABEL_WIDTH)
                .truncate()
                .shrink()
                .min_w(0.0),
        );

    (chip, total_w)
}

fn build_label_chip(
    label: &ResolvedLabelRef,
    key_prefix: &str,
    idx: usize,
    theme: &UsineTheme,
) -> (El, f32) {
    let text_w = measure_width(&label.name, theme.kit.ty.small_medium)
        .min(MAX_LABEL_TEXT_WIDTH)
        .ceil();
    // `El::border` occupies 0 layout width in Rune; size strictly to `px(7.0) * 2` + text + 1px cushion.
    let total_w = (14.0 + text_w + 1.0).ceil();
    let safe_name = sanitize_key_segment(&label.name);
    let chip = github_label_chip_with_max_w(
        &label.name,
        label.color_hex.as_deref(),
        Some(MAX_LABEL_TEXT_WIDTH),
        theme,
    )
    .key(format!("ref-label-{key_prefix}-{safe_name}-{idx}"));
    (chip, total_w)
}

fn wrap_in_fence(lang: &str, code: &str) -> String {
    let mut max_run = 0usize;
    let mut cur = 0usize;
    for b in code.bytes() {
        if b == b'`' {
            cur += 1;
            max_run = max_run.max(cur);
        } else {
            cur = 0;
        }
    }
    let fence_len = max_run.max(2) + 1;
    let fence = "`".repeat(fence_len);
    if code.ends_with('\n') {
        format!("{fence}{lang}\n{code}{fence}")
    } else {
        format!("{fence}{lang}\n{code}\n{fence}")
    }
}

fn strip_blockquote_markers(mut line: &str) -> &str {
    loop {
        let mut spaces = 0usize;
        let bytes = line.as_bytes();
        while spaces < bytes.len() && spaces < 3 && bytes[spaces] == b' ' {
            spaces += 1;
        }
        if bytes.get(spaces) == Some(&b'>') {
            let mut next = spaces + 1;
            if bytes.get(next) == Some(&b' ') {
                next += 1;
            }
            line = &line[next..];
        } else {
            return line;
        }
    }
}

fn leading_indent_cols(line: &str) -> (usize, &str) {
    let mut cols = 0usize;
    let mut byte_idx = 0usize;
    for (idx, ch) in line.char_indices() {
        match ch {
            ' ' => {
                cols += 1;
                byte_idx = idx + 1;
            }
            '\t' => {
                cols += 4 - (cols % 4);
                byte_idx = idx + 1;
            }
            _ => break,
        }
    }
    (cols, &line[byte_idx..])
}

fn is_thematic_break(trimmed: &str) -> bool {
    let bytes = trimmed.as_bytes();
    let Some(&marker) = bytes.first() else {
        return false;
    };
    if !matches!(marker, b'-' | b'*' | b'_') {
        return false;
    }
    let mut count = 0usize;
    for &b in bytes {
        if b == marker {
            count += 1;
        } else if !matches!(b, b' ' | b'\t') {
            return false;
        }
    }
    count >= 3
}

/// Parses a list item marker at the start of `rest` (after leading indentation), returning
/// `(marker_cols, after_marker_slice)` when `rest` begins a bullet or ordered list item.
fn parse_list_marker(rest: &str) -> Option<(usize, &str)> {
    if is_thematic_break(rest) {
        return None;
    }
    let bytes = rest.as_bytes();
    let first = *bytes.first()?;
    if matches!(first, b'-' | b'*' | b'+') {
        return match bytes.get(1) {
            None => Some((1, "")),
            Some(b' ' | b'\t') => Some((1, &rest[1..])),
            _ => None,
        };
    }
    if first.is_ascii_digit() {
        let mut digits = 0usize;
        while digits < bytes.len() && digits < 9 && bytes[digits].is_ascii_digit() {
            digits += 1;
        }
        if matches!(bytes.get(digits), Some(b'.' | b')')) {
            let delim_end = digits + 1;
            return match bytes.get(delim_end) {
                None => Some((delim_end, "")),
                Some(b' ' | b'\t') => Some((delim_end, &rest[delim_end..])),
                _ => None,
            };
        }
    }
    None
}

fn parse_task_checkbox(after_marker: &str) -> Option<TaskCheckbox> {
    let (gap, tail) = leading_indent_cols(after_marker);
    // Five or more columns after a bullet start an indented code block instead of task text.
    if gap == 0 || gap > 4 {
        return None;
    }
    let (kind, rest) = if let Some(r) = tail.strip_prefix("[x]").or_else(|| tail.strip_prefix("[X]"))
    {
        (TaskCheckbox::Done, r)
    } else if let Some(r) = tail.strip_prefix("[ ]") {
        (TaskCheckbox::Open, r)
    } else {
        let r = tail.strip_prefix("[~]")?;
        (TaskCheckbox::Active, r)
    };
    let (after_box_gap, after_box_text) = leading_indent_cols(rest);
    if kind == TaskCheckbox::Active {
        // Matches `rune-kit::markdown::task::active_box`: requires whitespace + non-empty text.
        if after_box_gap > 0 && !after_box_text.trim().is_empty() {
            Some(TaskCheckbox::Active)
        } else {
            None
        }
    } else if rest.is_empty() || after_box_gap > 0 {
        Some(kind)
    } else {
        None
    }
}

/// Scans `body` in CommonMark block order to extract:
/// 1. Language labels for every `Block::Code` (fenced code blocks indented `<= 3` spaces plus
///    `None` entries for 4-space indented code blocks so indices never drift off-by-one).
/// 2. GFM task list checkbox states (`[ ]`, `[x]`, `[~]`) in document order of list items.
fn scan_markdown_structure(body: &str) -> MarkdownStructure {
    let mut code_langs: Vec<Option<String>> = Vec::new();
    let mut list_checkboxes: Vec<Option<TaskCheckbox>> = Vec::new();
    let mut open_fence: Option<(u8, usize)> = None;
    let mut in_indented_code = false;
    let mut prev_line_blank = true;
    let mut list_content_col = 0usize;

    for raw_line in body.lines() {
        let stripped = strip_blockquote_markers(raw_line);
        let (indent, rest) = leading_indent_cols(stripped);
        let is_blank = rest.trim().is_empty();

        if let Some((fence_ch, fence_len)) = open_fence {
            if !is_blank && indent <= list_content_col + 3 {
                let bytes = rest.as_bytes();
                let count = bytes.iter().take_while(|&&b| b == fence_ch).count();
                if count >= fence_len && rest[count..].trim().is_empty() {
                    open_fence = None;
                    prev_line_blank = false;
                }
            }
            continue;
        }

        if in_indented_code {
            if is_blank {
                prev_line_blank = true;
                continue;
            }
            if indent >= list_content_col + 4 {
                prev_line_blank = false;
                continue;
            }
            in_indented_code = false;
        }

        if is_blank {
            prev_line_blank = true;
            continue;
        }

        if indent < list_content_col {
            list_content_col = 0;
        }

        // CommonMark §4.4: 4+ spaces past active list content indent after a blank line starts an
        // indented code block (taking precedence over code fences).
        if prev_line_blank && indent >= list_content_col + 4 {
            code_langs.push(None);
            in_indented_code = true;
            prev_line_blank = false;
            continue;
        }

        // Check for a CommonMark code fence (`<= 3` spaces past list content indent).
        if indent <= list_content_col + 3 {
            let bytes = rest.as_bytes();
            let first = bytes.first().copied();
            if matches!(first, Some(b'`' | b'~')) {
                let ch = first.unwrap_or(b'`');
                let count = bytes.iter().take_while(|&&b| b == ch).count();
                if count >= 3 {
                    let info = rest[count..].trim();
                    // Backtick info strings cannot contain backticks (CommonMark §4.5).
                    if !(ch == b'`' && info.contains('`')) {
                        let lang_word = info
                            .split(|c: char| c.is_whitespace() || c == ',')
                            .next()
                            .unwrap_or("");
                        let is_special = matches!(
                            lang_word.to_ascii_lowercase().as_str(),
                            "diff" | "patch" | "mermaid"
                        );
                        if !is_special {
                            code_langs.push((!lang_word.is_empty()).then(|| lang_word.to_owned()));
                        }
                        open_fence = Some((ch, count));
                        prev_line_blank = false;
                        continue;
                    }
                }
            }
        }

        // Track list items and GFM task checkboxes.
        if indent <= list_content_col + 3
            && let Some((marker_cols, after_marker)) = parse_list_marker(rest)
        {
            list_checkboxes.push(parse_task_checkbox(after_marker));
            let (after_gap, _) = leading_indent_cols(after_marker);
            let content_gap = if after_gap == 0 || after_gap > 4 {
                1
            } else {
                after_gap
            };
            list_content_col = indent + marker_cols + content_gap;
            prev_line_blank = false;
            continue;
        }

        prev_line_blank = false;
    }

    MarkdownStructure {
        code_langs,
        list_checkboxes,
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::path::PathBuf;

    use rune::{Cx, El, Env, Runtime, col};
    use tokio::sync::mpsc;
    use usine_rune_core::api::types::TurnSourceView;
    use usine_rune_core::references::ReferenceScope;

    use super::usine_markdown_el;
    use crate::state::{AppState, Route};
    use crate::ui::scenes::seed_ready_base;

    #[test]
    fn renders_task_run_label_source_and_loop_chips_and_keeps_agents_plain() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-md-test"), Some(tx));
        seed_ready_base(&mut state);
        crate::ui::scenes_detail::scene_loops(&mut state);
        // Add a 32-hex run id on the project board so RunChip resolves directly.
        let sample_runs = vec![crate::ui::scenes::sample_run_summary(
            "0123456789abcdef0123456789abcdef",
            "core/implement",
            "Running",
        )];
        if let Some(proj) = state.projects.get_mut("core") {
            proj.runs = Some(sample_runs.clone());
        }
        if let Some(proj) = state.projects_full.get_mut("core") {
            proj.runs = Some(sample_runs);
        }

        fn render_markdown_test(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let sources = [TurnSourceView {
                repository: "acme/core".to_owned(),
                revision: "a91f4c82d1b20e310123456789abcdef01234567".to_owned(),
            }];
            let scope = ReferenceScope {
                project: Some("core"),
                repository: Some("acme/core"),
                sources: &sources,
            };
            let md_body = concat!(
                "Checked #142 and `0123456789abcdef0123456789abcdef` with label `review`, ",
                "loop `core/implement`, agent `coding-agent`, and source `acme/core/src/state.rs:42-50`.\n\n",
                "Also see #999 for external fallback."
            );
            col()
                .w(780.0)
                .h(520.0)
                .padding(16.0)
                .child(usine_markdown_el(
                    md_body,
                    scope,
                    s,
                    "test-md",
                    false,
                    false,
                    &s.theme,
                ))
        }

        let mut rt = Runtime::new(
            state,
            render_markdown_test,
            (780.0, 520.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // TaskChip (#142), RunChip (01234567...), and LabelBadge (`review`) must mount as interactive chips.
        assert!(
            rt.find("ref-task-test-md-b0-142-0").is_some(),
            "TaskChip for #142 should mount"
        );
        assert!(
            rt.find("ref-run-test-md-b0-01234567-1").is_some(),
            "RunChip for 32-hex run should mount"
        );
        assert!(
            rt.find("ref-label-test-md-b0-review-2").is_some(),
            "LabelBadge for `review` should mount"
        );

        // Source link (`src/state.rs:42-50`), loop link (`core/implement`), external issue (`#999`),
        // and plain code `coding-agent` must all appear in rendered text.
        let texts: Vec<String> = rt
            .elements()
            .into_iter()
            .filter_map(|e| e.text)
            .collect();
        let joined = texts.join("\n");
        assert!(
            joined.contains("src/state.rs:42-50"),
            "Source reference should display shortened repo-relative path: {joined}"
        );
        assert!(
            joined.contains("core/implement"),
            "Loop reference should appear: {joined}"
        );
        assert!(
            joined.contains("#999"),
            "ExternalIssue fallback should display #999: {joined}"
        );
        assert!(
            joined.contains("coding-agent"),
            "Agent name must stay rendered as plain code in essential mode: {joined}"
        );
        assert!(
            rt.find("ref-loop-test-md-b0-coding-agent").is_none(),
            "Agent name must never become a link in essential mode"
        );

        // Clicking RunChip opens RunDrawer for that run.
        let (rx, ry) = rt
            .find("ref-run-test-md-b0-01234567-1")
            .expect("RunChip visible");
        rt.pointer_move(rx, ry);
        rt.pointer_down(rx, ry);
        rt.pointer_up(rx, ry);
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
            Some("0123456789abcdef0123456789abcdef")
        );

        // Clicking TaskChip navigates to TaskDetail for #142 and closes RunDrawer.
        let (tx_pt, ty_pt) = rt
            .find("ref-task-test-md-b0-142-0")
            .expect("TaskChip visible");
        rt.pointer_move(tx_pt, ty_pt);
        rt.pointer_down(tx_pt, ty_pt);
        rt.pointer_up(tx_pt, ty_pt);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.run_drawer.is_none());
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "core".to_owned(),
                repository: "acme/core".to_owned(),
                number: 142,
            }
        );
    }

    #[test]
    fn preserves_task_checkboxes_commonmark_code_langs_boundaries_table_alignment_and_leave_guard()
    {
        // 1. CommonMark structure scanner: 4-space indented code block before a fenced `rust`
        //    block must record `None` then `Some("rust")`, and GFM task list items must retain
        //    Done / Open / Active checkbox states.
        let structure_src = concat!(
            "Intro #142\n\n",
            "    let indented_block = 1;\n\n",
            "```rust\n",
            "fn fenced() {}\n",
            "```\n\n",
            "- [x] Fix #142\n",
            "- [ ] Review #139\n",
            "- [~] Watch #142\n",
            "- Plain bullet\n"
        );
        let st = super::scan_markdown_structure(structure_src);
        assert_eq!(
            st.code_langs,
            vec![None, Some("rust".to_owned())],
            "4-space indented code block must not shift subsequent fence language labels"
        );
        assert_eq!(
            st.list_checkboxes,
            vec![
                Some(super::TaskCheckbox::Done),
                Some(super::TaskCheckbox::Open),
                Some(super::TaskCheckbox::Active),
                None,
            ],
            "GFM task list checkboxes must be preserved in list item order"
        );

        // 2. Render task list, inline code boundary (`` `foo`#142 ``), fenced code language,
        //    aligned table columns, and loop link LeaveGuard protection.
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-md-hardening"), Some(tx));
        seed_ready_base(&mut state);
        crate::ui::scenes_detail::scene_loops(&mut state);

        fn render_hardening_md(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let scope = ReferenceScope {
                project: Some("core"),
                repository: Some("acme/core"),
                sources: &[],
            };
            let body = concat!(
                "Boundary check `foo`#142 and real #142 and loop `core/implement`.\n\n",
                "    indented_code();\n\n",
                "```rust\n",
                "let ok = true;\n",
                "```\n\n",
                "- [x] Checked #142\n",
                "- [ ] Open item\n",
                "- [~] Active item\n\n",
                "| Task | Loop | Status |\n",
                "| :--- | :--- | ---: |\n",
                "| #142 | `core/implement` | Ready |\n",
                "| #139 | `core/review` | Running |\n"
            );
            col()
                .w(780.0)
                .h(720.0)
                .padding(16.0)
                .child(usine_markdown_el(
                    body,
                    scope,
                    s,
                    "hard-md",
                    false,
                    false,
                    &s.theme,
                ))
        }

        let mut rt = Runtime::new(
            state,
            render_hardening_md,
            (780.0, 720.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // `foo`#142 must NOT produce a TaskChip; only the standalone #142 (index 0) mounts in b0.
        assert!(
            rt.find("ref-task-hard-md-b0-142-0").is_some(),
            "standalone #142 must mount as a TaskChip"
        );
        assert!(
            rt.find("ref-task-hard-md-b0-142-1").is_none(),
            "`foo`#142 immediately following inline code must NOT resolve #142"
        );

        // Checkboxes mount with distinct keys and a11y labels.
        assert!(rt.find("hard-md-b3-chk0").is_some());
        assert!(rt.find("hard-md-b3-chk1").is_some());
        assert!(rt.find("hard-md-b3-chk2").is_some());

        // Table header cells and body row cells must share identical x coordinates per column.
        let mut head_cols: Vec<(usize, f32, f32)> = Vec::new();
        let mut row0_cols: Vec<(usize, f32, f32)> = Vec::new();
        for el in rt.elements() {
            if let Some(k) = el.key.as_deref() {
                if let Some(suffix) = k.strip_prefix("hard-md-b4-th-cell-")
                    && let Ok(c) = suffix.parse::<usize>()
                {
                    head_cols.push((c, el.rect[0], el.rect[2]));
                }
                if let Some(suffix) = k.strip_prefix("hard-md-b4-td-cell-0-")
                    && let Ok(c) = suffix.parse::<usize>()
                {
                    row0_cols.push((c, el.rect[0], el.rect[2]));
                }
            }
        }
        head_cols.sort_by_key(|(c, _, _)| *c);
        row0_cols.sort_by_key(|(c, _, _)| *c);
        assert_eq!(head_cols.len(), 3, "expected 3 table header columns");
        assert_eq!(row0_cols.len(), 3, "expected 3 table body columns");
        for ((_, hx, hw), (_, bx, bw)) in head_cols.iter().zip(row0_cols.iter()) {
            assert!(
                (hx - bx).abs() < 1.0 && (hw - bw).abs() < 1.0,
                "table header ({hx}, {hw}) and body cell ({bx}, {bw}) must share aligned column geometry"
            );
        }

        // Loop link click respects active LeaveGuard when Loops editor has unsaved edits on
        // the current project (must open leave_guard and NOT bypass it to open the target loop drawer).
        rt.state.route = Route::Loops {
            project: "core".to_owned(),
        };
        crate::ui::loops::open_loop_drawer(&mut rt.state, "core/implement");
        rt.state.loops_ui.drawer_mode = crate::ui::loops::DrawerEditorMode::Yaml;
        rt.state.loops_ui.yaml_edit = rune::TextEdit::new("modified: true".to_owned());
        assert!(
            rt.state.loops_ui.has_unsaved_changes(),
            "dirty YAML editor must report unsaved changes"
        );

        super::activate_loop_link(&mut rt.state, "other-proj", "other-proj/build");

        assert!(
            rt.state.loops_ui.leave_guard.is_some(),
            "clicking a cross-project loop link while dirty must trigger LeaveGuard"
        );
        assert_eq!(
            rt.state.loops_ui.drawer_loop.as_deref(),
            Some("core/implement"),
            "blocked LeaveGuard must NOT overwrite drawer_loop with target loop"
        );
        assert_eq!(
            rt.state.route,
            Route::Loops {
                project: "core".to_owned(),
            }
        );
    }

    #[test]
    fn agent_and_worker_references_stay_plain_in_essential_and_link_in_full_mode() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-md-dual"), Some(tx));
        crate::ui::scenes_detail::scene_conversations(&mut state);

        // Essential mode: shows_configuration is false so agent & worker names stay plain code.
        let essential_catalog = state.reference_catalog();
        assert!(!essential_catalog.shows_configuration);
        let scope = ReferenceScope {
            project: Some("core"),
            repository: Some("acme/core"),
            sources: &[],
        };
        let agent_ref = super::parse_code_reference("coding-agent").expect("agent code candidate");
        let worker_ref =
            super::parse_code_reference("local-worker").expect("worker code candidate");
        assert!(
            super::resolve_reference(&agent_ref, scope, essential_catalog).is_none(),
            "essential mode must keep agent names plain"
        );
        assert!(
            super::resolve_reference(&worker_ref, scope, essential_catalog).is_none(),
            "essential mode must keep worker names plain"
        );

        // Full mode: shows_configuration is true so agent & worker resolve and navigate on click.
        if let Some(usine_rune_core::api::types::FactoryOverview::Ready { web_pages, .. }) =
            state.overview.as_mut()
        {
            *web_pages = "all".to_owned();
        }
        let full_catalog = state.reference_catalog();
        assert!(full_catalog.shows_configuration);
        assert_eq!(
            super::resolve_reference(&agent_ref, scope, full_catalog),
            Some(super::ResolvedReference::Agent("coding-agent".to_owned()))
        );
        assert_eq!(
            super::resolve_reference(&worker_ref, scope, full_catalog),
            Some(super::ResolvedReference::Worker("local-worker".to_owned()))
        );

        fn render_dual_md(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let scope = ReferenceScope {
                project: Some("core"),
                repository: Some("acme/core"),
                sources: &[],
            };
            col()
                .w(420.0)
                .h(260.0)
                .padding(16.0)
                .gap(12.0)
                .child(usine_markdown_el(
                    "`coding-agent`",
                    scope,
                    s,
                    "dual-agent",
                    false,
                    false,
                    &s.theme,
                ))
                .child(usine_markdown_el(
                    "`local-worker`",
                    scope,
                    s,
                    "dual-worker",
                    false,
                    false,
                    &s.theme,
                ))
        }

        state.open_conversation_panel(crate::state::ConversationPanelView::Inbox);
        let mut rt = Runtime::new(state, render_dual_md, (420.0, 260.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        // Click rendered agent link -> closes ConversationPanel and navigates to AgentDetail.
        // Click near the left edge of the w_full paragraph so the pointer lands directly on the
        // inline link text (`coding-agent`).
        let agent_rect = rt
            .elements()
            .into_iter()
            .find(|el| el.key.as_deref() == Some("dual-agent-b0"))
            .map(|el| el.rect)
            .expect("agent reference paragraph visible");
        let (ax, ay) = (agent_rect[0] + 18.0, agent_rect[1] + agent_rect[3] * 0.5);
        rt.pointer_move(ax, ay);
        rt.pointer_down(ax, ay);
        rt.pointer_up(ax, ay);
        rt.frame(1.0 / 60.0);
        assert!(
            !rt.state.conversation_panel.open,
            "clicking Agent link must close ConversationPanel"
        );
        assert_eq!(
            rt.state.route,
            Route::AgentDetail {
                agent: "coding-agent".to_owned(),
            }
        );

        // Re-open ConversationPanel and click rendered worker link -> closes panel and navigates to WorkerDetail.
        rt.state
            .open_conversation_panel(crate::state::ConversationPanelView::Inbox);
        let worker_rect = rt
            .elements()
            .into_iter()
            .find(|el| el.key.as_deref() == Some("dual-worker-b0"))
            .map(|el| el.rect)
            .expect("worker reference paragraph visible");
        let (wx, wy) = (worker_rect[0] + 18.0, worker_rect[1] + worker_rect[3] * 0.5);
        rt.pointer_move(wx, wy);
        rt.pointer_down(wx, wy);
        rt.pointer_up(wx, wy);
        rt.frame(1.0 / 60.0);
        assert!(
            !rt.state.conversation_panel.open,
            "clicking Worker link must close ConversationPanel"
        );
        assert_eq!(
            rt.state.route,
            Route::WorkerDetail {
                worker: "local-worker".to_owned(),
            }
        );
    }

    #[test]
    fn markdown_links_route_ui_url_and_relative_in_place_and_block_non_http_schemes() {
        use usine_rune_core::api::types::AuthInfoView;

        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-md-links"), Some(tx));
        seed_ready_base(&mut state);
        state.auth_info = Some(AuthInfoView {
            github: true,
            ui_url: Some("https://usine.example.com".to_owned()),
        });

        fn render_links_md(s: &AppState, _cx: &mut Cx<AppState>) -> El {
            let scope = ReferenceScope {
                project: Some("core"),
                repository: Some("acme/core"),
                sources: &[],
            };
            // Top block uses `plain_markdown_el` (no reference candidates); bottom block includes
            // `#142` so it exercises `usine_markdown_el`'s custom `render_inline_el` path too!
            col()
                .w(680.0)
                .h(420.0)
                .padding(16.0)
                .gap(12.0)
                .child(super::plain_markdown_el(
                    "[Open task](https://usine.example.com/projects/p/tasks/12?repository=o/r)\n\n\
                     [Open run](/runs/run-42)\n\n\
                     [GitHub PR](https://github.com/o/r/pull/3)\n\n\
                     [Local file](file:///etc/passwd)\n\n\
                     [Script link](javascript:alert(1))",
                    "plain-links",
                    false,
                    false,
                    &s.theme,
                ))
                .child(usine_markdown_el(
                    "See #142\n\n\
                     [Rich run](/runs/run-99)\n\n\
                     [Rich task](https://usine.example.com/projects/p/tasks/12?repository=o/r)\n\n\
                     [Rich PR](https://github.com/o/r/pull/3)\n\n\
                     [Rich file](file:///etc/passwd)",
                    scope,
                    s,
                    "rich-links",
                    false,
                    false,
                    &s.theme,
                ))
        }

        let mut rt = Runtime::new(state, render_links_md, (680.0, 420.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let click_link_text = |rt: &mut Runtime<AppState>, label: &str| {
            let rect = rt
                .elements()
                .into_iter()
                .find(|el| el.text.as_deref() == Some(label))
                .map(|el| el.rect)
                .unwrap_or_else(|| panic!("expected rendered link text `{label}`"));
            let (x, y) = (rect[0] + 16.0, rect[1] + rect[3] * 0.5);
            rt.pointer_move(x, y);
            rt.pointer_down(x, y);
            rt.pointer_up(x, y);
            rt.frame(1.0 / 60.0);
        };

        // --- plain_markdown_el path ---
        // 1. `<uiUrl>/projects/p/tasks/12?repository=o/r` navigates in place with 0 open_url calls.
        click_link_text(&mut rt, "Open task");
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            }
        );
        assert!(rt.take_url_requests().is_empty());

        // 2. Root-relative `/runs/run-42` navigates in place with 0 open_url calls.
        click_link_text(&mut rt, "Open run");
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-42".to_owned(),
            }
        );
        assert!(rt.take_url_requests().is_empty());

        // 3. External `https://github.com/o/r/pull/3` keeps route and records URL request.
        click_link_text(&mut rt, "GitHub PR");
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-42".to_owned(),
            }
        );
        assert_eq!(
            rt.take_url_requests(),
            vec!["https://github.com/o/r/pull/3".to_owned()]
        );

        // 4. `file:///etc/passwd` and `javascript:alert(1)` refuse with error toast & 0 open_url.
        for label in ["Local file", "Script link"] {
            rt.state.toast_stack = rune_kit::ToastStack::default();
            click_link_text(&mut rt, label);
            assert_eq!(
                rt.state.route,
                Route::RunDetail {
                    project: None,
                    run_id: "run-42".to_owned(),
                }
            );
            assert!(rt.take_url_requests().is_empty());
            assert!(
                rt.state.has_error_toast("non-HTTP(S)"),
                "expected non-HTTP(S) error toast for {label}"
            );
        }

        // --- usine_markdown_el custom render_inline_el path ---
        click_link_text(&mut rt, "Rich run");
        assert_eq!(
            rt.state.route,
            Route::RunDetail {
                project: None,
                run_id: "run-99".to_owned(),
            }
        );
        assert!(rt.take_url_requests().is_empty());

        click_link_text(&mut rt, "Rich task");
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            }
        );
        assert!(rt.take_url_requests().is_empty());

        click_link_text(&mut rt, "Rich PR");
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            }
        );
        assert_eq!(
            rt.take_url_requests(),
            vec!["https://github.com/o/r/pull/3".to_owned()]
        );

        rt.state.toast_stack = rune_kit::ToastStack::default();
        click_link_text(&mut rt, "Rich file");
        assert_eq!(
            rt.state.route,
            Route::TaskDetail {
                project: "p".to_owned(),
                repository: "o/r".to_owned(),
                number: 12,
            }
        );
        assert!(rt.take_url_requests().is_empty());
        assert!(rt.state.has_error_toast("non-HTTP(S)"));
    }
}
