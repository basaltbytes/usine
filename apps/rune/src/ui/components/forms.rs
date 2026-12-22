//! Shared form layouts: vertical field blocks, horizontal setting rows, read-only fact rows,
//! and right-aligned dialog footers.

use rune::{El, col, el, row, text};

use crate::theme::UsineTheme;

fn field_label(label: &str, theme: &UsineTheme) -> El {
    let label = text(label.to_owned());
    if theme.layout.compact_fields {
        label
            .font(theme.kit.ty.small_medium)
            .color(theme.colors.text_secondary)
    } else {
        label.font(theme.kit.ty.ui_medium).color(theme.colors.text)
    }
}

/// Renders a vertical form field: medium label, control, optional inline error, and optional hint.
pub fn field_block(
    label: &str,
    hint: Option<&str>,
    error: Option<&str>,
    control: El,
    theme: &UsineTheme,
) -> El {
    let mut block = col()
        .w_full()
        .gap(6.0)
        .child(field_label(label, theme))
        .child(control);

    if let Some(err) = error
        && !err.trim().is_empty()
    {
        block = block.child(
            text(err.to_owned())
                .role("alert")
                .font(theme.kit.ty.small_medium)
                .color(theme.colors.run_failed)
                .wrap(),
        );
    }
    if let Some(h) = hint
        && !h.trim().is_empty()
    {
        block = block.child(
            text(h.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    }
    block
}

/// Renders a horizontal settings row: label and optional hint on the left, control on the right.
pub fn field_row(label: &str, hint: Option<&str>, control: El, theme: &UsineTheme) -> El {
    // In a narrow pane the label column gives way before the row overflows the pane.
    let label_min_w = if theme.layout.compact_fields {
        0.0
    } else {
        180.0
    };
    let mut left = col()
        .grow(1.0)
        .shrink()
        .min_w(label_min_w)
        .gap(2.0)
        .child(field_label(label, theme));
    if let Some(h) = hint
        && !h.trim().is_empty()
    {
        left = left.child(
            text(h.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .wrap(),
        );
    }

    row()
        .w_full()
        .py(8.0)
        .gap(16.0)
        .justify_between()
        .center_y()
        .flex_wrap()
        .child(left)
        .child(row().shrink_by(0.0).center_y().child(control))
}

/// Renders a key-value fact row for read-only inspection panels and dialogs.
pub fn fact_row(label: &str, value: El, theme: &UsineTheme) -> El {
    row()
        .w_full()
        .py(5.0)
        .gap(16.0)
        .justify_between()
        .center_y()
        .child(
            text(label.to_owned())
                .font(theme.kit.ty.small)
                .color(theme.colors.text_muted)
                .shrink_by(0.0),
        )
        .child(
            row()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .justify_end()
                .center_y()
                .child(value),
        )
}

/// Standard right-aligned wrapping footer bar for modal dialogs.
pub fn dialog_footer(buttons: Vec<El>) -> El {
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .justify_end()
        .children(buttons)
}
/// Subtle horizontal hairline divider between grouped [`field_row`] entries inside a card.
pub fn field_divider(theme: &UsineTheme) -> El {
    el().w_full()
        .h(1.0)
        .fill(theme.colors.border_subtle)
        .a11y_hidden()
}
