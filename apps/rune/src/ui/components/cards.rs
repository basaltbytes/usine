//! Shared card containers, inset code boxes, empty states, loading skeletons, and error callouts.

use rune::{El, Icon, col, icon, row, text};
use rune_kit::{Button, ButtonVariant, Callout, ControlSize, Skeleton};

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::brand::usine_mark_running_el;

/// Standard panel card with hairline border and uniform `16px` padding.
pub fn panel_card(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(16.0)
        .gap(12.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
}

/// Elevated surface card for nested or highlighted items.
pub fn surface_card(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .padding(14.0)
        .gap(10.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.surface)
        .border(1.0, theme.colors.border_subtle)
}

/// Grouped card with tinted header bar, bottom hairline divider, optional trailing action, and
/// `16px` padded body.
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
        .fill(theme.colors.surface.alpha(0.28))
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(title_col);
    if let Some(action) = header_action {
        header = header.child(row().gap(8.0).center_y().shrink_by(0.0).child(action));
    }

    col()
        .w_full()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
        .clip_soft(0.0)
        .child(header)
        .child(col().w_full().padding(16.0).gap(14.0).child(body))
}

/// Sunken inset container for code snippets, JSON payloads, or secret previews.
pub fn inset_box(theme: &UsineTheme) -> El {
    col()
        .w_full()
        .px(12.0)
        .py(10.0)
        .gap(6.0)
        .radius(theme.kit.radius.sm)
        .fill(theme.colors.sunken.alpha(0.75))
        .border(1.0, theme.colors.border_subtle)
}

/// Centered empty state card. Omits the description row when `description` is empty.
pub fn empty_state(
    glyph: &'static Icon,
    title: &str,
    description: &str,
    action: Option<El>,
    theme: &UsineTheme,
) -> El {
    let mut inner = col()
        .w_full()
        .py(28.0)
        .px(20.0)
        .gap(8.0)
        .items_center()
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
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

/// Renders `Skeleton` shimmer lines alongside a compact loading header. Omits the subtitle row
/// when `subtitle` is empty.
pub fn loading_skeleton_panel(title: &str, subtitle: &str, lines: usize, theme: &UsineTheme) -> El {
    let shimmer_color = theme.colors.surface.alpha(0.70);
    let mut header_text = col().gap(2.0).child(
        text(title.to_owned())
            .font(theme.kit.ty.ui_medium)
            .color(theme.colors.text),
    );
    if !subtitle.trim().is_empty() {
        header_text = header_text.child(
            text(subtitle.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted),
        );
    }

    col()
        .w_full()
        .padding(18.0)
        .gap(14.0)
        .radius(theme.kit.radius.md)
        .fill(theme.colors.panel)
        .border(1.0, theme.colors.border_subtle)
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(usine_mark_running_el(16.0, theme))
                .child(header_text),
        )
        .child(
            col()
                .w_full()
                .gap(10.0)
                .child(
                    Skeleton::new()
                        .width(220.0)
                        .height(14.0)
                        .color(shimmer_color)
                        .build(&theme.kit)
                        .key("loading-skeleton-heading"),
                )
                .child(
                    Skeleton::new()
                        .lines(lines.max(2))
                        .height(11.0)
                        .color(shimmer_color)
                        .build(&theme.kit)
                        .key("loading-skeleton-lines"),
                ),
        )
}

/// Standard danger callout paired with a `Retry` button for failed async loads.
pub fn error_retry_callout(
    key: &str,
    title: &str,
    message: impl Into<String>,
    retry_key: &str,
    on_retry: impl Fn(&mut AppState) + 'static,
    theme: &UsineTheme,
) -> El {
    col()
        .w_full()
        .gap(10.0)
        .child(
            Callout::danger()
                .role("alert")
                .title(title.to_owned())
                .description(message.into())
                .build(&theme.kit)
                .key(key.to_owned()),
        )
        .child(
            row().child(
                Button::new("Retry")
                    .icon(&icons::REFRESH)
                    .variant(ButtonVariant::Outline)
                    .control_size(ControlSize::Regular)
                    .on_press(on_retry)
                    .build(&theme.kit)
                    .key(retry_key.to_owned()),
            ),
        )
}
