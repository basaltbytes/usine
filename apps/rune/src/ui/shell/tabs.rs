//! The tabs in the toolbar row, and the menu of one of them.

use rune::{Cx, El, Icon, PointerPress, Tx, el};
use rune_kit::shell::{TabItem, TabOrientation, TabOverflow, TabReorder, TabStrip};
use rune_kit::{
    ControlSize, IconButton, IconButtonVariant, MenuItem, context_menu, shell::TabDensity,
};

use crate::commands::{CommandId, ids, tab_target};
use crate::state::{AppState, Tab, TabId};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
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
    let tabs = workspace
        .tabs()
        .iter()
        .map(|tab| item(state, tab, several, theme));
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
        state.commands.chord(ids::TAB_NEW),
    );
    let strip = TabStrip::new(STRIP, TabOrientation::Horizontal)
        .tabs(tabs)
        .active(Some(&selected))
        .viewport_width(width)
        .overflow(OVERFLOW)
        .drag_state(&workspace.drag, |s: &mut AppState| &mut s.workspace.drag)
        .fill(theme.kit.c.bg_base)
        .close_icon(&icons::CLOSE)
        .trailing_action(add)
        .on_select(|s: &mut AppState, id, tx| run_on(s, ids::TAB_SELECT, id, tx))
        .on_close(|s: &mut AppState, id, tx| run_on(s, ids::TAB_CLOSE, id, tx))
        .on_reorder(|s: &mut AppState, moved, tx| reorder(s, &moved, tx))
        .build(&theme.kit);
    match width {
        Some(width) => strip.w(width),
        None => strip,
    }
}

fn item<'a>(
    state: &AppState,
    tab: &Tab,
    several: bool,
    theme: &'a UsineTheme,
) -> TabItem<'a, AppState> {
    let id = tab.id;
    let lit = state.workspace.menu.is_some_and(|(open, _)| open == id);
    let mut item = TabItem::new(id.to_string(), state.tab_title(id))
        .icon(state.tab_icon(id))
        .closable(several)
        .pulse(tab.rings)
        .marked(lit)
        .decorate(move |el: El, _: TabDensity| {
            let el =
                el.on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
                    s.close_menus();
                    s.workspace.menu = Some((id, at));
                });
            context_menu(menu_key(id), el, None).build_trigger(&theme.kit)
        });
    if state.tab_unsaved(id) {
        item = item.help_detail("Unsaved changes");
    }
    item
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

fn menu_key(id: TabId) -> String {
    format!("tab-menu-{id}")
}

pub(super) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let Some((id, press)) = state.workspace.menu else {
        return;
    };
    let Some(at) = state.workspace.position(id) else {
        return;
    };
    let item = |label: &str, glyph: Option<&'static Icon>, access: char, command: CommandId| {
        let call = command.on(tab_target(at));
        let item = MenuItem::new(label)
            .key(label.to_lowercase().replace(' ', "-"))
            .access_key(access)
            .shortcut(access.to_ascii_uppercase().to_string())
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.workspace.menu = None;
                s.run_command(call.clone(), tx);
            });
        match glyph {
            Some(glyph) => item.icon(glyph),
            None => item,
        }
    };
    let count = state.workspace.len();
    let mut menu = context_menu(menu_key(id), el(), Some(press)).label(state.tab_title(id));
    if count > 1 {
        menu = menu
            .item(item("Close", Some(&icons::CLOSE), 'c', ids::TAB_CLOSE))
            .item(item("Close others", None, 'o', ids::TAB_CLOSE_OTHERS));
    }
    if at + 1 < count {
        menu = menu.item(item("Close to the right", None, 'r', ids::TAB_CLOSE_RIGHT));
    }
    menu.min_width(MENU_WIDTH)
        .on_close(|s: &mut AppState| s.workspace.menu = None)
        .mount(theme, overlays);
}

const MENU_WIDTH: f32 = 208.0;
