//! The page of a desktop plugin or of `init.js`: the app's header, and what the script draws.

use rune::{El, ScrollSpec, Tx, col, text};
use rune_kit::{Button, ButtonVariant, ControlSize, ScrollBar};

use crate::commands::ids;
use crate::plugins::ShownPage;
use crate::state::AppState;
use crate::theme::{UsineTheme, icons};
use crate::ui::components::{
    empty_state, keep_scroll, loading_skeleton_row, page_frame, page_heading, page_scroll,
    refresh_warning,
};

const SCROLL: &str = "plugin-page-scroll";
const LOADING_LINES: usize = 3;

pub(super) fn view(state: &AppState, plugin: &str, page: &str, theme: &UsineTheme) -> El {
    let title = state.tab_title(state.workspace.selected());
    let body = match state.script_page(plugin, page, &title) {
        ShownPage::Missing => return missing(theme),
        ShownPage::Body {
            body: Some(list),
            fills: true,
        } => return with_list(state, &title, list, theme),
        ShownPage::Body { body, .. } => body,
        ShownPage::Loading => Some(loading_skeleton_row(LOADING_LINES, theme)),
        ShownPage::Failed(error) => Some(error),
    };
    let content = col()
        .key("plugin-page-content")
        .child(header(state, &title, theme))
        .children(body);
    page_scroll(state, SCROLL, content, theme)
}

/// The app reads no data for the page, so its header doesn't say when that was last updated.
fn header(state: &AppState, title: &str, theme: &UsineTheme) -> El {
    page_heading(text(title.to_owned()).wrap(), None, None, None, theme)
        .children(refresh_warning(state, theme))
}

/// The header stays in place, and the list scrolls in the height that is left.
fn with_list(state: &AppState, title: &str, list: El, theme: &UsineTheme) -> El {
    let header = page_frame(col().key("plugin-page-header"), theme)
        .shrink_by(0.0)
        .border_sides([0.0, 0.0, 1.0, 0.0], theme.colors.border_subtle)
        .child(header(state, title, theme));
    let rows = page_frame(col().key("plugin-page-content"), theme).child(list);
    let area = col()
        .key(SCROLL)
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(rows);
    col()
        .key("plugin-page")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(header)
        .child(keep_scroll(area, SCROLL, state).scroll_bar_styled(theme.scroll_bar()))
}

fn missing(theme: &UsineTheme) -> El {
    let plugins = Button::new("Desktop plugins")
        .variant(ButtonVariant::Contrast)
        .control_size(ControlSize::Regular)
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            s.run_command(ids::DESKTOP_PLUGINS_OPEN, tx);
        })
        .build(&theme.kit)
        .key("plugin-page-plugins");
    let notice = empty_state(
        &icons::PLUG,
        "This page isn't available",
        "",
        Some(plugins),
        theme,
    );
    col()
        .key("plugin-page-missing")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .padding(24.0)
        .center()
        .child(col().w_full().max_w(520.0).child(notice))
}
