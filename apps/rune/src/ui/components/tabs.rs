use crate::theme::UsineTheme;
use rune::{Cursor, El, el, row, text};

const HEIGHT: f32 = 38.0;
/// The part of a tab that lights under the pointer, between the line and the content above.
const FACE_H: f32 = 28.0;
/// The space on each side of a label. The row starts this much to the left, so that the first label
/// starts where the page does.
const PADDING: f32 = 8.0;

/// Tabs with a line under them that spans the page.
pub(crate) fn page_tabs(
    key: impl Into<String>,
    tabs: impl IntoIterator<Item = El>,
    theme: &UsineTheme,
) -> El {
    page_tabs_beside(key, tabs, None, theme)
}

/// Tabs that share their row with `trailing`. The row has the line, so it spans both.
pub(crate) fn page_tabs_beside(
    key: impl Into<String>,
    tabs: impl IntoIterator<Item = El>,
    trailing: Option<El>,
    theme: &UsineTheme,
) -> El {
    let list = row()
        .key(key.into())
        .role("tablist")
        .h(HEIGHT)
        .ml(-PADDING)
        .gap(4.0)
        .children(tabs);
    row()
        .w_full()
        .center_y()
        .justify_between()
        .gap(12.0)
        .flex_wrap()
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(list)
        .children(trailing)
}

pub(crate) fn page_tab(
    key: impl Into<String>,
    label: &str,
    active: bool,
    theme: &UsineTheme,
) -> El {
    let colors = &theme.colors;
    let label = text(label.to_owned()).font(theme.kit.ty.ui_medium).nowrap();
    let face = row()
        .h(FACE_H)
        .px(PADDING)
        .center_y()
        .radius(theme.kit.radius.sm);
    let face = if active {
        face.child(label.color(colors.text))
    } else {
        face.group_fill(colors.hover_subtle)
            .child(label.color(colors.text_muted).group_color(colors.text))
    };
    let line = active.then(|| {
        el().h(2.0)
            .pin(Some(PADDING), None, Some(PADDING), Some(0.0))
            .fill(colors.accent)
            .inert()
            .a11y_hidden()
    });
    row()
        .key(key.into())
        .role("tab")
        .a11y_selected(active)
        .h(HEIGHT)
        .center_y()
        .shrink_by(0.0)
        .cursor(Cursor::Pointer)
        .focusable(true)
        .hover_group()
        .child(theme.kit.focus_ring(face, 2.0, -2.0))
        .children(line)
}
