//! Safe recursive renderer for `@balade/core` [`Inline`] and [`MdNode`] AST values.
//!
//! Renders every node through typed Rune text/span primitives without interpreting raw HTML.

use rune::{Color, El, Span, TextStyle, col, rich, row, text};
use usine_rune_core::walkthrough::{Inline, MdNode};

use crate::theme::UsineTheme;
use crate::ui::components::tone_pill;

#[derive(Clone, Copy, Default)]
struct ActiveStyle {
    bold: bool,
    italic: bool,
}

/// No-break spaces on each side of inline code. They make room for its background, which would
/// otherwise cover most of the space between the code and the words around it.
const CODE_PAD: &str = "\u{202f}\u{202f}";
/// The size of [`CODE_PAD`] relative to the text around the code, as in other Markdown.
const CODE_PAD_SCALE: f32 = 0.45;

/// Appends code in `(ink, background)`.
fn push_code(
    code: &str,
    (ink, background): (Color, Color),
    pad_size: f32,
    active: ActiveStyle,
    out: &mut String,
    spans: &mut Vec<Span>,
) {
    if code.is_empty() {
        return;
    }
    let pad = |out: &mut String, spans: &mut Vec<Span>| {
        let start = out.len();
        out.push_str(CODE_PAD);
        spans.push(Span::new(start, out.len()).size(pad_size));
    };
    pad(out, spans);
    let start = out.len();
    out.push_str(code);
    let mut span = Span::new(start, out.len())
        .mono()
        .size(12.0)
        .color(ink)
        .bg(background, 3.0);
    if active.bold {
        span = span.bold();
    }
    if active.italic {
        span = span.italic();
    }
    spans.push(span);
    pad(out, spans);
}

fn push_inline_into_rich(
    inline: &Inline,
    active: ActiveStyle,
    pad_size: f32,
    theme: &UsineTheme,
    out: &mut String,
    spans: &mut Vec<Span>,
) {
    match inline {
        Inline::Text(s) => {
            if s.is_empty() {
                return;
            }
            let start = out.len();
            out.push_str(s);
            let end = out.len();
            if active.bold || active.italic {
                let mut sp = Span::new(start, end);
                if active.bold {
                    sp = sp.bold().color(theme.colors.text);
                }
                if active.italic {
                    sp = sp.italic();
                }
                spans.push(sp);
            }
        }
        Inline::Code(s) => {
            let paint = (
                theme.ink(theme.colors.accent),
                theme.colors.surface.alpha(0.85),
            );
            push_code(s, paint, pad_size, active, out, spans);
        }
        Inline::Model(s) => {
            let paint = (theme.ink(theme.colors.info), theme.colors.info.alpha(0.11));
            push_code(s, paint, pad_size, active, out, spans);
        }
        Inline::Tag(s) => {
            if s.is_empty() {
                return;
            }
            let start = out.len();
            out.push(' ');
            out.push_str(s);
            out.push(' ');
            let end = out.len();
            let mut sp = Span::new(start, end)
                .size(11.5)
                .weight(500.0)
                .color(theme.colors.text_secondary)
                .bg(theme.colors.surface, 4.0);
            if active.bold {
                sp = sp.bold();
            }
            if active.italic {
                sp = sp.italic();
            }
            spans.push(sp);
        }
        Inline::Fragment(items) => {
            for item in items {
                push_inline_into_rich(item, active, pad_size, theme, out, spans);
            }
        }
        Inline::Bold(items) => {
            let next = ActiveStyle {
                bold: true,
                ..active
            };
            for item in items {
                push_inline_into_rich(item, next, pad_size, theme, out, spans);
            }
        }
        Inline::Italic(items) => {
            let next = ActiveStyle {
                italic: true,
                ..active
            };
            for item in items {
                push_inline_into_rich(item, next, pad_size, theme, out, spans);
            }
        }
    }
}

/// Renders a field badge, a tag, or a method chip.
pub fn tag_pill(label: &str, theme: &UsineTheme) -> El {
    tone_pill(label, theme.colors.accent, theme)
}

/// Renders a slice of [`Inline`] nodes with explicit font and base text color.
pub fn render_inlines_styled(
    inlines: &[Inline],
    font: TextStyle,
    base_color: Color,
    theme: &UsineTheme,
) -> El {
    if inlines.is_empty() {
        return text("").font(font).color(base_color);
    }

    let mut content = String::new();
    let mut spans = Vec::new();
    for item in inlines {
        push_inline_into_rich(
            item,
            ActiveStyle::default(),
            font.size * CODE_PAD_SCALE,
            theme,
            &mut content,
            &mut spans,
        );
    }
    if spans.is_empty() {
        text(content)
            .font(font)
            .color(base_color)
            .wrap_anywhere()
            .shrink()
    } else {
        rich(content, spans)
            .font(font)
            .color(base_color)
            .wrap_anywhere()
            .shrink()
    }
}

/// Renders a slice of [`Inline`] nodes in standard walkthrough body prose styling.
pub fn render_inlines(inlines: &[Inline], theme: &UsineTheme) -> El {
    let prose = theme.body();
    render_inlines_styled(inlines, prose, theme.colors.text_secondary, theme)
}

/// Renders a single [`Inline`] node in small secondary styling (e.g. file rationale line).
pub fn render_inline_small(inline: &Inline, theme: &UsineTheme) -> El {
    let small = theme.kit.ty.small;
    render_inlines_styled(
        std::slice::from_ref(inline),
        small,
        theme.colors.text_muted,
        theme,
    )
}

/// Renders a sequence of structured [`MdNode`] elements (`Paragraph`, `Heading`, `List`).
pub fn render_md_nodes(nodes: &[MdNode], key_prefix: &str, theme: &UsineTheme) -> El {
    let prose = theme.body();
    let mut stack = col().key(key_prefix).w_full().gap(12.0);

    for (idx, node) in nodes.iter().enumerate() {
        let item = match node {
            MdNode::Paragraph(inlines) => col()
                .key(format!("{key_prefix}-p-{idx}"))
                .w_full()
                .max_w(720.0)
                .child(render_inlines_styled(
                    inlines,
                    prose,
                    theme.colors.text_secondary,
                    theme,
                )),
            MdNode::Heading(heading) => text(heading.clone())
                .key(format!("{key_prefix}-h-{idx}"))
                .font(theme.heading_lg())
                .color(theme.colors.text)
                .wrap()
                .w_full()
                .max_w(720.0),
            MdNode::List { items, ordered } => {
                let mut list = col()
                    .key(format!("{key_prefix}-list-{idx}"))
                    .w_full()
                    .max_w(720.0)
                    .gap(6.0)
                    .pl(4.0);
                for (li, entry) in items.iter().enumerate() {
                    let marker = if *ordered {
                        format!("{}.", li + 1)
                    } else {
                        "•".to_owned()
                    };
                    list = list.child(
                        row()
                            .w_full()
                            .gap(8.0)
                            .items_start()
                            .child(
                                row()
                                    .w(if *ordered { 20.0 } else { 12.0 })
                                    .justify_end()
                                    .pt(2.0)
                                    .child(
                                        text(marker)
                                            .font(theme.tabular_sm())
                                            .color(theme.detail_ink),
                                    ),
                            )
                            .child(col().grow(1.0).shrink().min_w(0.0).child(
                                render_inlines_styled(
                                    entry,
                                    prose,
                                    theme.colors.text_secondary,
                                    theme,
                                ),
                            )),
                    );
                }
                list
            }
        };
        stack = stack.child(item);
    }

    stack
}
