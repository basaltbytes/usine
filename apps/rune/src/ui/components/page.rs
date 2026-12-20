//! Shared page layout chrome: headers, frames, scroll containers, section headings, dividers,
//! and floating right-side drawers.

use rune::{El, InlineAlign, InlineBox, ScrollSpec, col, el, row, text};
use rune_kit::ScrollBar;

use crate::theme::UsineTheme;
use crate::ui::components::brand::with_raised_shadow;

/// A leading mark occupies the start of the first line, including when the title wraps.
pub fn page_header(
    title: El,
    mark: Option<(El, f32)>,
    subtitle: Option<El>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let style = theme.heading_xl();
    let mut title = title
        .key("page-title")
        .role("heading")
        .font(style)
        .color(theme.colors.text)
        .grow(1.0)
        .shrink()
        .min_w(0.0);
    if let Some((mark, width)) = mark {
        title = title.inline(
            0,
            InlineBox::new(width + 10.0, 20.0).align(InlineAlign::TextCenter),
            row().center_y().child(mark),
        );
    }
    let mut line = row().w_full().gap(12.0).items_start().child(title);
    if let Some(actions) = actions {
        line = line.child(
            row()
                .key("page-actions")
                .min_h(style.line_height)
                .center_y()
                .shrink()
                .min_w(0.0)
                .child(actions),
        );
    }
    let mut header = col().key("page-header").w_full().gap(4.0).child(line);
    if let Some(subtitle) = subtitle {
        header = header.child(col().key("page-subtitle").w_full().child(subtitle));
    }
    header
}

/// Convenience wrapper for [`page_header`] with plain string title and optional string subtitle.
pub fn page_header_text(
    title: &str,
    subtitle: Option<&str>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    let subtitle_el = subtitle.filter(|s| !s.trim().is_empty()).map(|s| {
        text(s.to_owned())
            .font(theme.kit.ty.ui)
            .color(theme.colors.text_muted)
            .wrap()
    });
    page_header(
        text(title.to_owned()).wrap(),
        None,
        subtitle_el,
        actions,
        theme,
    )
}

/// Shared content insets for scrolling pages and fixed headers above separate viewports.
pub fn page_frame(content: El) -> El {
    content.w_full().px(24.0).pt(20.0).gap(20.0)
}

/// Standard full-width vertical scrolling page container with balanced padding and native scroll bar.
pub fn page_scroll(key: &str, content: El, theme: &UsineTheme) -> El {
    col()
        .key(key)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(page_frame(content).pb(20.0))
        .scroll_bar(&theme.kit)
}

/// Section header with title, optional count pill, and optional trailing control.
pub fn section_heading(
    title: &str,
    count: Option<usize>,
    trailing: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut left = row().gap(8.0).center_y().shrink().child(
        text(title.to_owned())
            .font(theme.heading_lg())
            .color(theme.colors.text),
    );
    if let Some(n) = count {
        left = left.child(
            row()
                .h(20.0)
                .px(7.0)
                .center()
                .radius(999.0)
                .fill(theme.colors.surface)
                .child(
                    text(n.to_string())
                        .font(theme.tabular_sm())
                        .color(theme.colors.text_muted),
                ),
        );
    }
    let mut bar = row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .child(left);
    if let Some(right) = trailing {
        bar = bar.child(right);
    }
    bar
}

/// Subtle horizontal hairline divider (`1px`, theme-aware).
pub fn divider(theme: &UsineTheme) -> El {
    el().w_full()
        .h(1.0)
        .fill(theme.colors.border_subtle)
        .a11y_hidden()
}

/// Floating right-side drawer chrome shared across Loops, Conversations, and Run drawers.
pub fn floating_drawer(
    key: &str,
    width: f32,
    top_inset: f32,
    content: El,
    theme: &UsineTheme,
) -> El {
    let card = col()
        .key(key)
        .pin(None, Some(top_inset), Some(16.0), Some(16.0))
        .w(width)
        .radius(theme.kit.radius.lg)
        .fill(theme.colors.canvas)
        .border(1.0, theme.colors.border_overlay)
        .border_layout()
        .clip_soft(0.0)
        .child(content);
    with_raised_shadow(card, theme)
}
