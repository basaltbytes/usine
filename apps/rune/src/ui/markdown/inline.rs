use super::chips::{CHIP_HEIGHT, build_label_chip, build_run_chip, build_task_chip};
use super::{RenderCtx, collect_inline_replacements, styled_ranges};
use crate::commands::{CommandCall, CommandId, ids};
use crate::state::{AppState, MenuAnchor, RowItem};
use crate::ui::components::row_menu::{link_item, page_link};
use crate::ui::components::{
    in_app_link, is_http_or_https_url, is_root_relative_link, open_external_url, open_markdown_link,
};
use rune::{
    Color, El, InlineAlign, InlineBox, Link, LinkPaint, PointerPress, Span, TextStyle, Tx, rich,
};
use rune_kit::markdown::{Inline, Style};
use std::collections::HashMap;
use std::rc::Rc;
use usine_rune_core::references::{ReferencePlace, ResolvedReference};

#[derive(Clone)]
enum LinkAction {
    MarkdownUrl(String),
    ExternalUrl(String),
    Loop(String),
    Agent(String),
    Worker(String),
}

pub(super) fn render_inline_el(
    inl: &Inline,
    place: ReferencePlace,
    font: TextStyle,
    base_color: Color,
    key_prefix: &str,
    ctx: &RenderCtx<'_>,
) -> El {
    let theme = ctx.theme;
    let replacements = collect_inline_replacements(inl, ctx.scope, ctx.catalog);
    // The tooltip of a link has no keycaps, so its shortcut is text.
    let with_key = |help: String, call: CommandCall| match ctx.state.chord(call) {
        Some(chord) => format!("{help} ({})", chord.label()),
        None => help,
    };
    let open_help = |kind: &str, open: CommandId, name: &str| {
        with_key(format!("Open {kind} {name}"), open.on(name))
    };
    let address_help = |url: &str| match in_app_link(ctx.state, url) {
        Some(link) => with_key(url.to_owned(), link),
        None => url.to_owned(),
    };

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
                    .color(theme.ink(theme.colors.accent))
                    .underline(theme.colors.accent.alpha(0.45)),
            );
            let mut link = Link::new(oa..ob, lid).hover(
                LinkPaint::default()
                    .color(theme.ink(theme.colors.accent))
                    .underline(theme.colors.accent),
            );
            if is_http_or_https_url(url) {
                link = link.href(url.clone()).help(address_help(url));
            } else if is_root_relative_link(url) {
                link = link.help(address_help(url));
            }
            out_links.push(link);
        }

        // Emit non-link markdown styles overlapping this segment.
        for (sa, sb, st) in styled_ranges(inl) {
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
                    let mut sp = Span::new(oa, ob).mono().size(theme.kit.ty.mono.size);
                    if !inside_link {
                        sp = sp
                            .color(theme.colors.text_secondary)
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
                    build_task_chip(&task_ref, place, key_prefix, chip_idx, ctx.state, theme);
                let at = out_text.len();
                inline_boxes.push((
                    at,
                    InlineBox::new(width, CHIP_HEIGHT).align(InlineAlign::TextCenter),
                    chip_el,
                ));
            }
            ResolvedReference::Run(run_ref) => {
                let (chip_el, width) =
                    build_run_chip(&run_ref, key_prefix, chip_idx, ctx.state, theme);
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
                    InlineBox::new(width, CHIP_HEIGHT).align(InlineAlign::TextCenter),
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
                        .size(theme.kit.ty.mono.size)
                        .color(theme.ink(theme.colors.accent))
                        .underline(theme.colors.accent.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .href(src_ref.url.clone())
                        .help(src_ref.url)
                        .hover(
                            LinkPaint::default()
                                .color(theme.ink(theme.colors.accent))
                                .underline(theme.colors.accent),
                        ),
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
                        .color(theme.ink(theme.colors.accent))
                        .underline(theme.colors.accent.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid)
                        .href(ext_ref.url.clone())
                        .help(ext_ref.url)
                        .hover(
                            LinkPaint::default()
                                .color(theme.ink(theme.colors.accent))
                                .underline(theme.colors.accent),
                        ),
                );
            }
            ResolvedReference::Loop(loop_ref) => {
                let start = out_text.len();
                out_text.push_str(&loop_ref.name);
                let end = out_text.len();
                let lid = format!("ref-loop-{next_link_id}");
                next_link_id += 1;
                let help = open_help("loop", ids::LOOP_OPEN, &loop_ref.name);
                link_actions.insert(lid.clone(), LinkAction::Loop(loop_ref.name));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(theme.kit.ty.mono.size)
                        .color(theme.ink(theme.colors.accent))
                        .underline(theme.colors.accent.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid).help(help).hover(
                        LinkPaint::default()
                            .color(theme.ink(theme.colors.accent))
                            .underline(theme.colors.accent),
                    ),
                );
            }
            ResolvedReference::Agent(name) => {
                let start = out_text.len();
                out_text.push_str(&name);
                let end = out_text.len();
                let lid = format!("ref-agent-{next_link_id}");
                next_link_id += 1;
                let help = open_help("agent", ids::AGENT_OPEN, &name);
                link_actions.insert(lid.clone(), LinkAction::Agent(name));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(theme.kit.ty.mono.size)
                        .color(theme.ink(theme.colors.accent))
                        .underline(theme.colors.accent.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid).help(help).hover(
                        LinkPaint::default()
                            .color(theme.ink(theme.colors.accent))
                            .underline(theme.colors.accent),
                    ),
                );
            }
            ResolvedReference::Worker(name) => {
                let start = out_text.len();
                out_text.push_str(&name);
                let end = out_text.len();
                let lid = format!("ref-worker-{next_link_id}");
                next_link_id += 1;
                let help = open_help("worker", ids::WORKER_OPEN, &name);
                link_actions.insert(lid.clone(), LinkAction::Worker(name));
                out_spans.push(
                    Span::new(start, end)
                        .mono()
                        .size(theme.kit.ty.mono.size)
                        .color(theme.ink(theme.colors.accent))
                        .underline(theme.colors.accent.alpha(0.45)),
                );
                out_links.push(
                    Link::new(start..end, lid).help(help).hover(
                        LinkPaint::default()
                            .color(theme.ink(theme.colors.accent))
                            .underline(theme.colors.accent),
                    ),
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
        .wrap_anywhere()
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
        let targets = actions.clone();
        elem = elem.on_link_secondary(
            move |s: &mut AppState, id: &str, at: PointerPress, _: &mut Tx| {
                let Some(action) = targets.get(id) else {
                    return;
                };
                let of = match action {
                    LinkAction::MarkdownUrl(url) => link_item(s, url),
                    LinkAction::ExternalUrl(url) => RowItem::Address(url.clone()),
                    LinkAction::Loop(name) => page_link(ids::LOOP_OPEN.on(name.as_str())),
                    LinkAction::Agent(name) => page_link(ids::AGENT_OPEN.on(name.as_str())),
                    LinkAction::Worker(name) => page_link(ids::WORKER_OPEN.on(name.as_str())),
                };
                s.open_row_menu(of, MenuAnchor::Row { at, row: None });
            },
        );
        elem = elem.on_link(move |s: &mut AppState, id: &str, tx: &mut Tx| {
            let Some(action) = actions.get(id) else {
                return;
            };
            let reference = match action {
                LinkAction::MarkdownUrl(url) => return open_markdown_link(s, url, tx),
                LinkAction::ExternalUrl(url) => return open_external_url(s, url, tx),
                LinkAction::Loop(name) => ids::LOOP_OPEN.on(name.as_str()),
                LinkAction::Agent(name) => ids::AGENT_OPEN.on(name.as_str()),
                LinkAction::Worker(name) => ids::WORKER_OPEN.on(name.as_str()),
            };
            s.follow_from_cover(reference, tx);
        });
    }
    for (at, slot, child) in inline_boxes {
        elem = elem.inline(at, slot, child);
    }

    elem.selectable(true).selection_color(theme.kit.selection())
}
