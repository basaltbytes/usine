//! The list of tabs in the order of their last use, while Control is held.

use rune::{El, Key, KeyEvent, Modifier, ScrollSpec, Tx, col, el, row};

use super::tabs::listed;
use crate::commands::leave_page_focus;
use crate::state::{AppState, TabId};
use crate::theme::UsineTheme;
use crate::ui::components::overlay_surface;

pub(crate) const LIST: &str = "tab-switcher-list";
const WIDTH: f32 = 420.0;
const MAX_HEIGHT: f32 = 400.0;
const ROW_HEIGHT: f32 = 32.0;
const TOP: f32 = 112.0;

/// Selects the chosen tab once Control comes up, and closes the list on Escape. Returns whether it
/// took the key.
pub(super) fn handle_key(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if state.workspace.switcher.is_none() {
        return false;
    }
    match ev.key {
        Key::Escape => {
            state.workspace.switcher = None;
            true
        }
        Key::Modifier {
            modifier: Modifier::ControlLeft | Modifier::ControlRight,
            pressed: false,
        } => {
            let before = state.workspace.selected();
            state.select_chosen_tab(tx);
            if state.workspace.selected() != before {
                leave_page_focus(tx);
            }
            true
        }
        _ => false,
    }
}

pub(super) fn mount(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let switcher = state.workspace.switcher.as_ref();
    let Some(switcher) = switcher.filter(|switcher| switcher.is_shown()) else {
        return;
    };
    let rows = switcher.tabs().iter().filter_map(|id| {
        let mut tabs = state.workspace.tabs().iter();
        let tab = tabs.find(|tab| tab.id == *id)?;
        let line = row()
            .key(row_key(*id))
            .w_full()
            .h(ROW_HEIGHT)
            .px(8.0)
            .gap(8.0)
            .center_y()
            .shrink_by(0.0)
            .radius(theme.kit.radius.md)
            .children(listed(state, tab, theme));
        Some(if switcher.chosen() == Some(*id) {
            line.fill(theme.kit.c.pressed)
        } else {
            line
        })
    });
    let list = col()
        .key(LIST)
        .w_full()
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec {
            stick_bottom: false,
        })
        .child(col().w_full().padding(4.0).children(rows));
    let panel = overlay_surface(col(), theme)
        .key("tab-switcher")
        .w(WIDTH)
        .max_h(MAX_HEIGHT)
        .child(list);
    // The pointer goes on with what is under the list.
    overlays.push(
        el().key("tab-switcher-layer")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .inert()
            .child(col().w_full().pt(TOP).items_center().child(panel)),
    );
}

/// The key of a tab in the list.
pub(crate) fn row_key(id: TabId) -> String {
    format!("recent-tab-{id}")
}
