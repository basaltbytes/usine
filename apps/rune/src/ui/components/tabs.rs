use crate::theme::UsineTheme;
use rune::{Color, Cursor, El, row, text};

pub(crate) fn page_tabs(key: impl Into<String>, theme: &UsineTheme) -> El {
    row()
        .key(key)
        .role("tablist")
        .h(38.0)
        .gap(20.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
}

pub(crate) fn page_tab(
    key: impl Into<String>,
    label: &str,
    active: bool,
    theme: &UsineTheme,
) -> El {
    let mut tab = row()
        .key(key)
        .role("tab")
        .a11y_selected(active)
        .h(38.0)
        .center_y()
        .cursor(Cursor::Pointer)
        .focusable(true)
        .child(
            text(label.to_owned())
                .font(if active {
                    theme.kit.ty.ui_medium
                } else {
                    theme.kit.ty.ui
                })
                .color(if active {
                    theme.colors.text
                } else {
                    theme.colors.subtext0
                }),
        );

    if active {
        tab = tab.border_sides([0.0, 0.0, 2.0, 0.0], theme.colors.mauve);
    } else {
        tab = tab.hover_fill(Color::WHITE.alpha(0.04));
    }
    tab
}
