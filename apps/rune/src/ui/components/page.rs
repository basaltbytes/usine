use super::pill::Pill;
use super::{header, page_heading};
use crate::state::AppState;
use crate::theme::UsineTheme;
use rune::{El, ScrollSpec, col, row, text};
use rune_kit::ScrollBar;
/// Section header with title, optional count badge, and optional trailing control.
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
        left = left.child(Pill::new(n.to_string()).build(theme));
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

pub fn page_header(
    state: &AppState,
    title: El,
    mark: Option<(El, f32)>,
    subtitle: Option<El>,
    actions: Option<El>,
    theme: &UsineTheme,
) -> El {
    page_heading(title, mark, subtitle, actions, theme).child(header::page_status(state, theme))
}

/// Shared content insets for scrolling pages and fixed headers above separate viewports.
pub fn page_frame(content: El, theme: &UsineTheme) -> El {
    content
        .w_full()
        .px(theme.layout.page_pad_x)
        .py(theme.layout.page_pad_y)
        .gap(theme.layout.page_gap)
}

/// Standard vertical scrolling page container with balanced padding and native scroll bar.
pub fn page_scroll(state: &AppState, key: &str, content: El, theme: &UsineTheme) -> El {
    page_scroll_with(state, key, content, theme, |area| area)
}

/// [`page_scroll`] with `setup` applied to its scrolling area, which the scroll bar wraps.
pub fn page_scroll_with(
    state: &AppState,
    key: &str,
    content: El,
    theme: &UsineTheme,
    setup: impl FnOnce(El) -> El,
) -> El {
    let area = col()
        .key(key)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(page_frame(content, theme));
    keep_scroll(setup(area), key, state).scroll_bar_styled(theme.scroll_bar())
}

/// Keeps the position of a scrolling area with the tab, which brings it back with the page. `key`
/// is the key of the area. Goes before a scroll bar, which puts the area in another element.
pub fn keep_scroll(area: El, key: &str, state: &AppState) -> El {
    area.chain_scroll_offset(state.offsets().keeper(key, false))
}
