//! Shared rich Markdown renderer with themed copyable code frames and inline
//! reference chips (`TaskChip`, `RunChip`, `LabelBadge`, `Source`, `ExternalIssue`, `Loop`,
//! and in full mode `Agent` and `Worker`).

mod blocks;
mod chips;
mod inline;
mod structure;

use crate::state::{AppState, MenuAnchor};
use crate::theme::{UsineTheme, icons, tone_border};
use crate::ui::components::code_lines::syntax_theme;
use crate::ui::components::row_menu::link_item;
use crate::ui::components::{inset_header_corners, open_markdown_link};
use blocks::render_blocks;
pub(crate) use chips::run_chip;
use rune::{Color, El, TextStyle, Tx, col, row, text};
use rune_kit::markdown::{
    Block, CodeFrame, DiagramFrame, Inline, MarkdownStyle, Style, parse_cached,
};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Markdown, ScrollBar};
use structure::scan_markdown_structure;
use usine_rune_core::references::{
    ReferenceCatalog, ReferenceScope, ResolvedReference, has_reference_candidate,
    parse_code_reference, resolve_reference, scan_text_references_with_bounds,
};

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

/// Shared themed `DiagramStyle` for native `rune-mermaid` rendering across all 17
/// supported diagram families.
pub fn diagram_style(theme: &UsineTheme) -> rune_kit::mermaid::DiagramStyle {
    let c = &theme.colors;
    let mut style = rune_kit::mermaid::DiagramStyle::neutral(theme.kit.dark).min_scale(0.65);
    style.text = c.text;
    style.muted = c.text_muted;
    // Keep `surface` opaque so `rune-mermaid` flattens translucent strokes cleanly over it.
    style.surface = c.panel;
    style.surface_border = c.border_subtle;
    style.node_fill = c.surface;
    style.node_border = c.border_strong;
    style.line = c.text_secondary;
    style.cluster_fill = c.surface.alpha(0.32);
    style.note_fill = c.note_fill;
    style.note_border = tone_border(c.warning);
    style.font = TextStyle {
        size: 12.5,
        line_height: 17.0,
        ..theme.kit.ty.ui
    };
    style.max_width = 760.0;
    style
}

/// Frames a diagram's `card` from the kit. The card fills `viewport`, a `row()` with
/// [`El::scroll_x`], and scrolls sideways from its start when it is wider.
pub fn diagram_frame(viewport: El, card: El, theme: &UsineTheme) -> El {
    let radius = theme.kit.radius.sm;
    // The kit centres a drawing in its card and clips what doesn't fit, so the card has to be at
    // least as wide as the drawing. `min_w` stays automatic to make it so.
    let content = col()
        .grow(1.0)
        .child(card.border(0.0, theme.colors.border_subtle));
    col()
        .w_full()
        .min_w(0.0)
        .radius(radius)
        .clip_rounded(radius)
        .fill(theme.colors.panel)
        .border_layout()
        .border(1.0, theme.colors.border_subtle)
        .child(
            viewport
                .child(content)
                .scroll_bar_styled(theme.scroll_bar().horizontal()),
        )
}

/// Shared Markdown and Mermaid styles for the active theme.
pub fn markdown_style(theme: &UsineTheme, muted: bool) -> MarkdownStyle {
    let c = &theme.colors;
    let diagram = diagram_style(theme);
    let mut style = MarkdownStyle::from_kit(&theme.kit)
        .body_font(theme.body())
        .code_block_font(theme.kit.ty.mono)
        .syntax_theme(syntax_theme(theme))
        .heading_font(1, theme.heading_lg())
        .heading_font(2, theme.heading_lg())
        .heading_font(3, theme.kit.ty.ui_medium)
        .heading_font(4, theme.kit.ty.ui_medium)
        .diagram(diagram.node_fill, diagram.node_border, diagram.line)
        .diagram_surface(
            diagram.surface,
            diagram.surface_border,
            diagram.cluster_fill,
        )
        .diagram_note(diagram.note_fill, diagram.note_border)
        .diagram_font(diagram.font)
        .diagram_max_width(diagram.max_width)
        .diagram_min_scale(0.65)
        .diagram_hover(theme.ink(c.accent), false);
    if muted {
        style = style.text(c.text_muted);
    }
    style
}

/// Renders Markdown using `rune_kit::Markdown` with copyable themed fenced code frames
/// and native `rune-mermaid` diagrams.
pub fn plain_markdown_el(
    body: &str,
    key: &str,
    streaming: bool,
    muted: bool,
    theme: &UsineTheme,
) -> El {
    let options = MarkdownOptions {
        streaming,
        muted,
        ..MarkdownOptions::default()
    };
    markdown_el(body, key, options, theme)
}

/// Like [`plain_markdown_el`], for a text that shows its HTML as text instead of leaving it out.
pub(crate) fn markdown_with_html_el(body: &str, key: &str, theme: &UsineTheme) -> El {
    let options = MarkdownOptions {
        html_as_text: true,
        ..MarkdownOptions::default()
    };
    markdown_el(body, key, options, theme)
}

#[derive(Clone, Copy, Default)]
struct MarkdownOptions {
    streaming: bool,
    muted: bool,
    /// Shows HTML as text instead of leaving it out.
    html_as_text: bool,
}

fn markdown_el(body: &str, key: &str, options: MarkdownOptions, theme: &UsineTheme) -> El {
    let markdown = themed_markdown(body, options, theme);
    col()
        .w_full()
        .min_w(0.0)
        .child(markdown.build(&theme.kit).key(sanitize_key_segment(key)))
}

fn themed_markdown(body: &str, options: MarkdownOptions, theme: &UsineTheme) -> Markdown {
    let MarkdownOptions {
        streaming,
        muted,
        html_as_text,
    } = options;
    let kit = theme.kit.clone();
    let diagram_theme = theme.clone();
    let mono_sm = theme.mono_sm();
    let panel = theme.colors.panel;
    let sunken = theme.colors.sunken;
    let text_faint = theme.detail_ink;
    let border_subtle = theme.colors.border_subtle;
    let radius_sm = theme.kit.radius.sm;

    let md_style = markdown_style(theme, muted);

    let mut md = Markdown::new(body)
        .style(md_style)
        .scroll_wide(true)
        .wrap_anywhere(true)
        .selectable(true)
        .streaming(streaming)
        .html_as_text(html_as_text)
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
                .px(8.0)
                .py(4.0)
                .gap(8.0)
                .center_y()
                .justify_between()
                .corners(inset_header_corners(radius_sm))
                .fill(panel)
                .border_sides([0.0, 0.0, 1.0, 0.0], border_subtle)
                .child(text(lang_label).font(mono_sm).color(text_faint))
                .child(
                    IconButton::new(&icons::COPY)
                        .variant(IconButtonVariant::GhostMuted)
                        .control_size(ControlSize::Small)
                        .label("Copy code")
                        .help("Copy code")
                        .on_press(move |s: &mut AppState, tx: &mut Tx| {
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
                .fill(sunken)
                .border_layout()
                .border(1.0, border_subtle)
                .child(header)
                .child(
                    // The frame has the border and the corners of the block.
                    card.border(0.0, border_subtle)
                        .corners([0.0, 0.0, radius_sm, radius_sm]),
                )
        })
        .code_frame_key((muted, theme.colors))
        .diagram_frame(move |card: El, frame: &DiagramFrame<'_>| {
            let viewport = row()
                .key(format!("md-diagram-scroll-{}", frame.index))
                .w_full()
                .scroll_x();
            diagram_frame(viewport, card, &diagram_theme)
        })
        .diagram_frame_key(theme.colors)
        .on_link_tx(|s: &mut AppState, url, tx: &mut Tx| open_markdown_link(s, url, tx))
        .on_link_secondary(|s: &mut AppState, url, at, _: &mut Tx| {
            let of = link_item(s, url);
            s.open_row_menu(of, MenuAnchor::Row { at, row: None });
        });
    if streaming {
        md = md.reveal(0.16);
    }
    md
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
        state,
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
    state: &'a AppState,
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
            self.theme.colors.text_muted
        } else {
            self.theme.colors.text
        }
    }

    fn body_style(&self) -> TextStyle {
        self.theme.body()
    }

    fn heading_style(&self, level: u8) -> (TextStyle, Color) {
        let heading = match level {
            1 | 2 => self.theme.heading_lg(),
            _ => self.theme.kit.ty.ui_medium,
        };
        let color = if level >= 4 || self.muted {
            self.theme.colors.text_muted
        } else {
            self.theme.colors.text
        };
        (heading, color)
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

/// The style of each byte range of the text. A range can be inside another one.
fn styled_ranges(inl: &Inline) -> impl Iterator<Item = (usize, usize, Style)> {
    let spans = inl.spans.iter();
    spans.map(|&(start, end, style)| (start as usize, end as usize, style))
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
    for (start, end, st) in styled_ranges(inl) {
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
        for (pa, pb, pst) in styled_ranges(inl) {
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
            for (sa, sb, st) in styled_ranges(inl) {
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
            for (sa, sb, st) in styled_ranges(inl) {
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

#[cfg(test)]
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
        crate::ui::scenes::detail::scene_loops(&mut state);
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
                    md_body, scope, s, "test-md", false, false, &s.theme,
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
        let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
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
        crate::ui::scenes::detail::scene_loops(&mut state);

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
                    body, scope, s, "hard-md", false, false, &s.theme,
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
        rt.state.loops_ui.yaml.edit = rune::TextEdit::new("modified: true".to_owned());
        assert!(
            rt.state.loops_ui.has_unsaved_changes(),
            "dirty YAML editor must report unsaved changes"
        );

        rt.update(|state, tx| {
            assert!(state.run_command("loop.open:other-proj/build", tx));
        });

        assert!(
            rt.state.leave_guard.is_some(),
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
        crate::ui::scenes::detail::scene_conversations(&mut state);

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

        state.toggle_conversation_panel();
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
        rt.state.toggle_conversation_panel();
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
