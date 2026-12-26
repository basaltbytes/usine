//! Shared form layouts: vertical field blocks, horizontal setting rows, read-only fact rows,
//! and right-aligned dialog footers.

use rune::{El, TextEdit, col, el, row, text};
use rune_kit::TextInput;

use crate::state::AppState;
use crate::theme::{UsineTheme, icons};

fn field_label(label: &str, theme: &UsineTheme) -> El {
    text(label.to_owned())
        .font(theme.field_label.font)
        .color(theme.field_label.color)
        .wrap()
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
                .color(theme.ink(theme.colors.run_failed))
                .wrap_anywhere(),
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
    let mut left = col()
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(field_label(label, theme));
    if let Some(h) = hint
        && !h.trim().is_empty()
    {
        left = left.grow(1.0).min_w(180.0).child(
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
                .child(value.shrink().min_w(0.0)),
        )
}

/// A field that filters a list, `width` points wide or as wide as its parent. It has a button to
/// clear it while there is something to clear.
pub fn filter_field(
    edit: &TextEdit,
    placeholder: &str,
    width: Option<f32>,
    of: impl Fn(&mut AppState) -> &mut TextEdit + Clone + 'static,
    theme: &UsineTheme,
) -> El {
    let mut field = TextInput::new(edit)
        .placeholder(placeholder)
        .leading_icon(&icons::SEARCH)
        .width(width)
        .on_edit(of.clone());
    if !edit.text.is_empty() {
        field = field
            .clear_button()
            .clear_button_label("Clear filter")
            .on_action(move |s: &mut AppState, _| *of(s) = TextEdit::default());
    }
    field.build(&theme.kit)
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
