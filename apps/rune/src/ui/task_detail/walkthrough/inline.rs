//! Safe recursive renderer for `@balade/core` [`Inline`] and [`MdNode`] AST values.
//!
//! Renders every node through typed Rune text/span primitives without interpreting raw HTML.

use rune::{Color, El, Span, TextStyle, col, rich, row, text};
use usine_rune_core::walkthrough::{Inline, MdNode};

use crate::theme::UsineTheme;

#[derive(Clone, Copy, Default)]
struct ActiveStyle {
    bold: bool,
    italic: bool,
}

fn push_inline_into_rich(
    inline: &Inline,
    active: ActiveStyle,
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
            if s.is_empty() {
                return;
            }
            let start = out.len();
            out.push_str(s);
            let end = out.len();
            let mut sp = Span::new(start, end)
                .mono()
                .size(12.0)
                .color(theme.colors.mauve)
                .bg(theme.colors.surface0.alpha(0.85), 3.0);
            if active.bold {
                sp = sp.bold();
            }
            if active.italic {
                sp = sp.italic();
            }
            spans.push(sp);
        }
        Inline::Model(s) => {
            if s.is_empty() {
                return;
            }
            let start = out.len();
            out.push_str(s);
            let end = out.len();
            let mut sp = Span::new(start, end)
                .mono()
                .size(12.0)
                .color(theme.colors.sapphire)
                .bg(theme.colors.sapphire.alpha(0.11), 3.0);
            if active.bold {
                sp = sp.bold();
            }
            if active.italic {
                sp = sp.italic();
            }
            spans.push(sp);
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
                .color(theme.colors.subtext1)
                .bg(theme.colors.surface0, 4.0);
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
                push_inline_into_rich(item, active, theme, out, spans);
            }
        }
        Inline::Bold(items) => {
            let next = ActiveStyle {
                bold: true,
                ..active
            };
            for item in items {
                push_inline_into_rich(item, next, theme, out, spans);
            }
        }
        Inline::Italic(items) => {
            let next = ActiveStyle {
                italic: true,
                ..active
            };
            for item in items {
                push_inline_into_rich(item, next, theme, out, spans);
            }
        }
    }
}

/// Renders a single standalone tag pill (used for field badges/tags, method chips, and i18n langs).
pub fn tag_pill(label: &str, theme: &UsineTheme) -> El {
    row()
        .h(19.0)
        .px(7.0)
        .center_y()
        .radius(999.0)
        .fill(theme.colors.mauve.alpha(0.14))
        .border(1.0, theme.colors.mauve.alpha(0.28))
        .child(
            text(label.to_owned())
                .font(TextStyle::new(11.0, 500.0).lh(14.0))
                .color(theme.colors.mauve),
        )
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
        push_inline_into_rich(item, ActiveStyle::default(), theme, &mut content, &mut spans);
    }
    if spans.is_empty() {
        text(content)
            .font(font)
            .color(base_color)
            .wrap()
            .shrink()
    } else {
        rich(content, spans)
            .font(font)
            .color(base_color)
            .wrap()
            .shrink()
    }
}

/// Renders a slice of [`Inline`] nodes in standard walkthrough body prose styling (`14px`, `lh 22px`).
pub fn render_inlines(inlines: &[Inline], theme: &UsineTheme) -> El {
    let prose = TextStyle::new(14.0, 400.0).lh(22.0);
    render_inlines_styled(inlines, prose, theme.colors.subtext1, theme)
}

/// Renders a single [`Inline`] node in small secondary styling (e.g. file rationale line).
pub fn render_inline_small(inline: &Inline, theme: &UsineTheme) -> El {
    let small = TextStyle::new(12.5, 400.0).lh(18.0);
    render_inlines_styled(std::slice::from_ref(inline), small, theme.colors.subtext0, theme)
}

/// Renders a sequence of structured [`MdNode`] elements (`Paragraph`, `Heading`, `List`).
pub fn render_md_nodes(nodes: &[MdNode], key_prefix: &str, theme: &UsineTheme) -> El {
    let prose = TextStyle::new(14.0, 400.0).lh(22.0);
    let mut stack = col().key(key_prefix).w_full().gap(10.0);

    for (idx, node) in nodes.iter().enumerate() {
        let item = match node {
            MdNode::Paragraph(inlines) => col()
                .key(format!("{key_prefix}-p-{idx}"))
                .w_full()
                .max_w(720.0)
                .child(render_inlines_styled(
                    inlines,
                    prose,
                    theme.colors.subtext1,
                    theme,
                )),
            MdNode::Heading(heading) => text(heading.clone())
                .key(format!("{key_prefix}-h-{idx}"))
                .font(TextStyle::new(17.0, 600.0).lh(24.0).tracking(-0.15))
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
                                    .pt(1.0)
                                    .child(
                                        text(marker)
                                            .font(theme.tabular_sm())
                                            .color(theme.colors.overlay0),
                                    ),
                            )
                            .child(
                                col()
                                    .grow(1.0)
                                    .shrink()
                                    .min_w(0.0)
                                    .child(render_inlines_styled(
                                        entry,
                                        prose,
                                        theme.colors.subtext1,
                                        theme,
                                    )),
                            ),
                    );
                }
                list
            }
        };
        stack = stack.child(item);
    }

    stack
}
