use crate::theme::UsineTheme;
use rune::{Cursor, El, row, text};

/// Tabs with a line under them that spans the page.
pub(crate) fn page_tabs(key: impl Into<String>, theme: &UsineTheme) -> El {
    page_tab_line(tab_list(key), theme)
}

/// Tabs that share their row with `trailing`. The row has the line, so it spans both.
pub(crate) fn page_tabs_beside(
    key: impl Into<String>,
    tabs: impl IntoIterator<Item = El>,
    trailing: Option<El>,
    theme: &UsineTheme,
) -> El {
    let bar = row()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .child(tab_list(key).children(tabs))
        .children(trailing);
    page_tab_line(bar, theme)
}

fn tab_list(key: impl Into<String>) -> El {
    row()
        .key(key.into())
        .role("tablist")
        .h(38.0)
        .gap(20.0)
        .center_y()
}

fn page_tab_line(bar: El, theme: &UsineTheme) -> El {
    bar.w_full()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
}

pub(crate) fn page_tab(
    key: impl Into<String>,
    label: &str,
    active: bool,
    theme: &UsineTheme,
) -> El {
    let mut tab = row()
        .key(key.into())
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
                    theme.colors.text_muted
                }),
        );

    if active {
        tab = tab.border_sides([0.0, 0.0, 2.0, 0.0], theme.colors.accent);
    } else {
        tab = tab.hover_fill(theme.colors.hover_subtle);
    }
    tab
}
