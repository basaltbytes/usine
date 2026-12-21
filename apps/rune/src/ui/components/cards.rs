use super::usine_mark_running_el;
use crate::theme::{UsineTheme, icons};
use rune::{El, Icon, col, icon, row, text};
use rune_kit::Skeleton;

/// Applies the dual-layer `--shadow-raised` elevation token matching `apps/web/src/index.css`.
pub fn with_raised_shadow(theme: &UsineTheme, el: El) -> El {
    crate::theme::raised_shadow(theme.colors.shadow, theme.kit.dark)
        .into_iter()
        .rev()
        .fold(el, El::box_shadow)
}

pub fn overlay_surface(frame: El, theme: &UsineTheme) -> El {
    with_raised_shadow(
        theme,
        frame
            .fill(theme.colors.canvas)
            .radius(theme.kit.radius.lg)
            .clip_rounded(theme.kit.radius.lg)
            .border(1.0, theme.colors.border_overlay)
            .border_layout(),
    )
}

/// Top corners of a header inside a one-point card border.
pub fn inset_header_corners(radius: f32) -> [f32; 4] {
    [radius, radius, 0.0, 0.0]
}

fn standard_card_column(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(theme.layout.card_pad)
        .gap(theme.layout.card_gap)
}

pub fn standard_card(theme: &UsineTheme) -> El {
    panel_card(standard_card_column(theme), theme)
}

pub fn nested_standard_card(theme: &UsineTheme) -> El {
    surface_card(standard_card_column(theme), theme)
}

pub fn panel_card(frame: El, theme: &UsineTheme) -> El {
    frame
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
}

pub fn surface_card(frame: El, theme: &UsineTheme) -> El {
    frame
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.canvas)
        .border(1.0, theme.colors.border_subtle)
}

/// A single line of guidance in a card or list that already provides a frame.
pub fn compact_empty_state(message: impl Into<String>, theme: &UsineTheme) -> El {
    row()
        .key("empty-state")
        .w_full()
        .gap(8.0)
        .py(4.0)
        .center_y()
        .child(
            icon(&icons::INFO, 14.0)
                .color(theme.colors.text_muted)
                .a11y_hidden(),
        )
        .child(
            text(message.into())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .grow(1.0)
                .min_w(0.0)
                .wrap(),
        )
}

pub fn empty_state(
    glyph: &'static Icon,
    title: &str,
    description: &str,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut inner = panel_card(col(), theme)
        .key("empty-state")
        .w_full()
        .py(24.0)
        .px(20.0)
        .gap(8.0)
        .items_center()
        .child(
            row()
                .size(34.0, 34.0)
                .radius(theme.kit.radius.md)
                .center()
                .fill(theme.colors.surface)
                .child(icon(glyph, 16.0).color(theme.colors.text_muted)),
        )
        .child(
            text(title.to_owned())
                .font(theme.kit.ty.body_medium)
                .color(theme.colors.text),
        );
    if !description.trim().is_empty() {
        inner = inner.child(
            text(description.to_owned())
                .font(theme.kit.ty.ui)
                .color(theme.colors.text_muted)
                .wrap()
                .max_w(460.0),
        );
    }
    if let Some(btn) = action {
        inner = inner.child(row().pt(6.0).child(btn));
    }
    inner
}

/// Renders subtle `Skeleton` shimmer lines alongside a clean loading header.
pub fn loading_skeleton_panel(title: &str, lines: usize, theme: &UsineTheme) -> El {
    standard_card(theme)
        .key("loading-skeleton")
        .child(
            row()
                .gap(12.0)
                .center_y()
                .child(usine_mark_running_el(16.0, theme))
                .child(
                    text(title.to_owned())
                        .grow(1.0)
                        .min_w(0.0)
                        .wrap()
                        .font(theme.kit.ty.ui_medium)
                        .color(theme.colors.text),
                ),
        )
        .child(loading_skeleton_row(lines, theme))
}

pub fn loading_skeleton_row(lines: usize, theme: &UsineTheme) -> El {
    let shimmer = theme.colors.surface.alpha(0.70);
    col()
        .w_full()
        .gap(8.0)
        .child(
            Skeleton::new()
                .width(180.0)
                .height(14.0)
                .color(shimmer)
                .build(&theme.kit)
                .key("loading-skeleton-heading"),
        )
        .child(
            Skeleton::new()
                .lines(lines)
                .height(11.0)
                .color(shimmer)
                .build(&theme.kit)
                .key("loading-skeleton-lines"),
        )
}

pub fn titled_card(
    title: &str,
    description: Option<&str>,
    header_action: Option<El>,
    body: El,
    theme: &UsineTheme,
) -> El {
    let mut title_col = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(
        text(title.to_owned())
            .font(theme.kit.ty.body_medium)
            .color(theme.colors.text),
    );
    if let Some(desc) = description
        && !desc.trim().is_empty()
    {
        title_col = title_col.child(
            text(desc.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    }

    let mut header = row()
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(12.0)
        .justify_between()
        .center_y()
        .flex_wrap()
        .corners(inset_header_corners(theme.kit.radius.md))
        .fill(theme.colors.surface.alpha(0.28))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(title_col);
    if let Some(action) = header_action {
        header = header.child(row().gap(8.0).center_y().shrink_by(0.0).child(action));
    }

    panel_card(col(), theme)
        .w_full()
        .border_layout()
        .clip_soft(0.0)
        .child(header)
        .child(standard_card_column(theme).child(body))
}
