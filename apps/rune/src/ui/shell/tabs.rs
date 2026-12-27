//! The tabs in the toolbar row, and the menu of one of them.

use rune::{Cx, El, PointerPress, Tx, el};
use rune_kit::shell::{TabItem, TabOrientation, TabOverflow, TabReorder, TabStrip};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, MenuItem, context_menu};

use crate::commands::{CommandId, ids, tab_target};
use crate::state::{AppState, Tab, TabId};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::row_menu::MENU_WIDTH;
use crate::ui::components::with_shortcut_help;

pub(crate) const STRIP: &str = "tabs";
const OVERFLOW: TabOverflow = TabOverflow::ShrinkThenScroll {
    min_width: 88.0,
    max_width: 224.0,
    pinned_width: 36.0,
    fade_width: 24.0,
};
/// The gaps of the toolbar row between the strip, the free area, and the controls on the right.
const GAPS: f32 = 16.0;

/// The tabs, across the space that the controls on the right leave.
pub(super) fn strip(state: &AppState, cx: &Cx<AppState>, theme: &UsineTheme) -> El {
    let start = cx.layout_in("toolbar", "leading").map(|[x, ..]| x);
    let end = cx.layout_in("toolbar", "trailing").map(|[x, ..]| x);
    let width = start
        .zip(end)
        .map(|(start, end)| (end - start - GAPS).max(0.0));
    state.workspace.set_strip_width(width.unwrap_or_default());

    let workspace = &state.workspace;
    let selected = workspace.selected().to_string();
    let several = workspace.len() > 1;
    let tabs = workspace.tabs().iter().map(|tab| item(state, tab, several));
    let add = with_shortcut_help(
        IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New tab")
            .help("New tab")
            .on_press_tx(|s: &mut AppState, tx: &mut Tx| {
                s.run_command(ids::TAB_NEW, tx);
            })
            .build(&theme.kit)
            .key("tab-new"),
        state.chord(ids::TAB_NEW),
    );
    let strip = styled(width, theme)
        .tabs(tabs)
        .active(Some(&selected))
        .drag_state(&workspace.drag, |s: &mut AppState| &mut s.workspace.drag)
        .on_select(|s: &mut AppState, id, tx| run_on(s, ids::TAB_SELECT, id, tx))
        .on_close(|s: &mut AppState, id, tx| run_on(s, ids::TAB_CLOSE, id, tx))
        .on_reorder(|s: &mut AppState, moved, tx| reorder(s, &moved, tx));
    let strip = if state.can_add_tabs() {
        strip.trailing_action(add)
    } else {
        strip
    };
    let strip = strip.build(&theme.detail_kit());
    match width {
        Some(width) => strip.w(width),
        None => strip,
    }
}

/// A strip with the look of the one in the toolbar row, without tabs. Build it with
/// [`UsineTheme::detail_kit`].
pub(crate) fn styled<'a>(width: Option<f32>, theme: &UsineTheme) -> TabStrip<'a, AppState> {
    TabStrip::new(STRIP, TabOrientation::Horizontal)
        .viewport_width(width)
        .overflow(OVERFLOW)
        .fill(theme.kit.c.bg_base)
        .close_icon(&icons::CLOSE)
}

fn item(state: &AppState, tab: &Tab, several: bool) -> TabItem<'static, AppState> {
    let id = tab.id;
    let lit = state.workspace.menu.is_some_and(|(open, _)| open == id);
    let item = TabItem::new(id.to_string(), state.tab_title(id))
        .icon(state.tab_icon(id))
        .closable(several)
        .pulse(tab.rings)
        .marked(lit)
        // The strip gives the focus to the element that this returns, so it can't be a wrapper.
        .decorate(move |el, _| {
            let el = el.press_on_return();
            // The only tab can't close, so its menu would be empty.
            if !several {
                return el;
            }
            el.on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
                s.close_menus();
                s.workspace.menu = Some((id, at));
            })
        });
    if state.tab_unsaved(id) {
        item.help_detail("Unsaved changes")
    } else {
        item
    }
}

/// Runs `command` on the tab that a control of the strip names.
fn run_on(state: &mut AppState, command: CommandId, id: &str, tx: &mut Tx) {
    let mut tabs = state.workspace.tabs().iter();
    if let Some(at) = tabs.position(|tab| tab.id.to_string() == id) {
        state.run_command(command.on(tab_target(at)), tx);
    }
}

fn reorder(state: &mut AppState, moved: &TabReorder, tx: &mut Tx) {
    let mut at = moved.from;
    while at != moved.to {
        let right = at < moved.to;
        let command = if right {
            ids::TAB_MOVE_RIGHT
        } else {
            ids::TAB_MOVE_LEFT
        };
        if !state.run_command(command.on(tab_target(at)), tx) {
            return;
        }
        at = if right { at + 1 } else { at - 1 };
    }
}

/// The key of a tab in the strip.
pub(crate) fn tab_key(id: TabId) -> String {
    format!("t-{id}")
}

pub(super) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some((id, press)) = state.workspace.menu else {
        return;
    };
    let Some(at) = state.workspace.position(id) else {
        return;
    };
    let item = |label: &str, access: char, command: CommandId| {
        let call = command.on(tab_target(at));
        MenuItem::new(label)
            .key(label.to_lowercase().replace(' ', "-"))
            .access_key(access)
            .shortcut(access.to_ascii_uppercase().to_string())
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close_menu(s, id, tx);
                s.run_command(call.clone(), tx);
            })
    };
    let mut menu = context_menu(format!("tab-menu-{id}"), el(), Some(press))
        .label(state.tab_title(id))
        .item(item("Close", 'c', ids::TAB_CLOSE))
        .item(item("Close others", 'o', ids::TAB_CLOSE_OTHERS));
    if at + 1 < state.workspace.len() {
        menu = menu.item(item("Close to the right", 'r', ids::TAB_CLOSE_RIGHT));
    }
    menu.min_width(MENU_WIDTH)
        .on_close_tx(move |s: &mut AppState, tx: &mut Tx| close_menu(s, id, tx))
        .mount(theme, overlays);
}

/// Closes the menu of tab `id` and gives the focus to that tab, if it stays. Rune Kit can't do it,
/// because the menu has no trigger of its own in the strip.
fn close_menu(state: &mut AppState, id: TabId, tx: &mut Tx) {
    state.workspace.menu = None;
    // Without the ring, a tab wouldn't take the focus after a press: see `keyboard_focus_only`.
    tx.return_focus(tab_key(id), true);
}
