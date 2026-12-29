//! The tabs in the toolbar row, the menu of one of them, and the list of all of them.

use rune::{Cx, El, Key, KeyEvent, PointerPress, Tx, el, icon, row, text};
use rune_kit::shell::{
    TabItem, TabItemStatus, TabOrientation, TabOverflow, TabReorder, TabStrip, TabWords,
};
use rune_kit::{
    Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Menu, MenuItem,
    Placement, context_menu,
};

use super::tab_switcher;
use crate::commands::{CommandCall, CommandId, ids, page_call, tab_target};
use crate::state::{AppState, Tab, TabId};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::row_menu::MENU_WIDTH;
use crate::ui::components::with_shortcut_help;

pub(crate) const STRIP: &str = "tabs";
const LIST: &str = "tab-list";
/// The part of a tab of Rune Kit that has its name and takes the focus.
pub(crate) const PILL: &str = "pill";
/// The width of a tab before the strip scrolls.
const MIN_WIDTH: f32 = 120.0;
const OVERFLOW: TabOverflow = TabOverflow::ShrinkThenScroll {
    min_width: MIN_WIDTH,
    max_width: 224.0,
    // No tab uses it: a pinned one keeps its title.
    pinned_width: MIN_WIDTH,
    fade_width: 24.0,
};
/// Between two tabs, and between the last one and the buttons after it.
const GAP: f32 = 6.0;
const ADD_WIDTH: f32 = 28.0;
/// Between the button of the list and **+**.
const BUTTON_GAP: f32 = 4.0;
const MAX_LIST_WIDTH: f32 = 320.0;

/// The tabs, across the space that the controls on the right leave.
pub(super) fn strip(state: &AppState, cx: &Cx<AppState>, theme: &UsineTheme) -> El {
    let start = cx.layout_in("toolbar", "leading").map(|[x, ..]| x);
    let end = cx.layout_in("toolbar", "trailing").map(|[x, ..]| x);
    // The slot on the right starts with the space between the strip and the controls. A strip that
    // is too wide narrows that slot a little, and whole points keep the strip from following it.
    let width = start
        .zip(end)
        .map(|(start, end)| (end - start).max(0.0).floor());
    state.workspace.set_strip_width(width.unwrap_or_default());

    let workspace = &state.workspace;
    let selected = workspace.selected().to_string();
    let tabs = workspace.tabs().iter().map(|tab| item(state, tab));
    let add = with_shortcut_help(
        IconButton::new(&icons::PLUS)
            .variant(IconButtonVariant::GhostMuted)
            .control_size(ControlSize::Small)
            .label("New tab")
            .help("New tab")
            .on_press(|s: &mut AppState, tx: &mut Tx| {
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
        .on_close(|s: &mut AppState, id, tx| {
            run_on(s, ids::TAB_CLOSE, id, tx);
            s.forget_press();
        })
        .on_double_click(|s: &mut AppState, id, tx| run_on(s, ids::TAB_KEEP, id, tx))
        .on_reorder(|s: &mut AppState, moved, tx| reorder(s, &moved, tx));
    let count = workspace.len();
    let strip = if width.is_some_and(|width| overflows(count, width)) {
        let list_width = list_width(count);
        let list = list_button(state, list_width, theme);
        let buttons = row().gap(BUTTON_GAP).center_y().child(list).child(add);
        strip
            .trailing_action(buttons)
            .trailing_width(list_width + BUTTON_GAP + ADD_WIDTH)
    } else if state.can_add_tabs() {
        strip.trailing_action(add).trailing_width(ADD_WIDTH)
    } else {
        strip
    };
    let strip = strip.build(&theme.detail_kit());
    match width {
        Some(width) => strip.w(width),
        None => strip,
    }
}

/// Whether `count` tabs at their smallest need more than the `width` of the strip.
fn overflows(count: usize, width: f32) -> bool {
    let tabs = count as f32 * (MIN_WIDTH + GAP);
    tabs + ADD_WIDTH > width
}

/// A strip with the look of the one in the toolbar row, without tabs. Build it with
/// [`UsineTheme::detail_kit`].
pub(crate) fn styled<'a>(width: Option<f32>, theme: &UsineTheme) -> TabStrip<'a, AppState> {
    TabStrip::new(STRIP, TabOrientation::Horizontal)
        .viewport_width(width)
        .overflow(OVERFLOW)
        .gap(GAP)
        .tab_radius(theme.kit.radius.sm)
        .fill(theme.kit.c.bg_base)
        .close_icon(&icons::CLOSE)
        // RUNE-PIN: the kit's pinned tabs show no title. This is the one mark in the place of the
        // close button that the app can draw.
        .busy_indicator(pin)
        .words(TabWords {
            busy: "Pinned",
            ..TabWords::default()
        })
}

fn item(state: &AppState, tab: &Tab) -> TabItem<'static, AppState> {
    let id = tab.id;
    let several = state.workspace.len() > 1;
    let lit = state.workspace.menu.is_some_and(|(open, _)| open == id);
    let title = state.tab_title(id);
    let label = tab.is_temporary().then(|| format!("{title}, temporary"));
    let item = TabItem::new(id.to_string(), title)
        .icon(state.tab_icon(id))
        .italic(tab.is_temporary())
        .status(tab.is_pinned().then_some(TabItemStatus::Busy))
        .closable(several && !tab.is_pinned())
        .pulse(tab.rings)
        .marked(lit)
        .on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
            s.close_menus();
            s.workspace.menu = Some((id, at));
        })
        .decorate(move |mut slot, _| {
            let mut parts = slot.children.iter_mut();
            if let Some(pill) = parts.find(|part| part.key_ref() == Some(PILL)) {
                *pill = with_keys(std::mem::replace(pill, el()), id, label);
            }
            slot
        });
    if state.tab_unsaved(id) {
        item.help_detail("Unsaved changes")
    } else {
        item
    }
}

/// Lets Enter select tab `id` and keep it open, and names the tab `label`.
///
/// RUNE-PIN: the kit has no option for either, so this changes the part of a built tab that takes
/// the focus.
fn with_keys(pill: El, id: TabId, label: Option<String>) -> El {
    let pill = match label {
        Some(label) => pill.label(label),
        None => pill,
    };
    pill.press_on_return()
        .chain_on_key(move |s: &mut AppState, ev: &KeyEvent, tx: &mut Tx| {
            if ev.key == Key::Enter && tx.key_on_focused() {
                run_on(s, ids::TAB_KEEP, &id.to_string(), tx);
            }
            // The key also selects the tab.
            false
        })
}

/// The pin in the place of the close button. A press unpins the tab under the pointer.
fn pin(kit: &Kit) -> El {
    IconButton::from_el_with(|ink| icon(&icons::PIN, 12.0).color(ink))
        .control_size(ControlSize::Small)
        .variant(IconButtonVariant::GhostMuted)
        .label("Unpin")
        .on_press(|s: &mut AppState, tx: &mut Tx| {
            if let Some(id) = s.workspace.drag.hovered().map(str::to_owned) {
                run_on(s, ids::TAB_UNPIN, &id, tx);
            }
        })
        .build(kit)
        .focusable(false)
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

/// Mounts the menu of a tab, the list of all tabs, and the list of recent tabs.
pub(super) fn mount_overlays(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    mount_menu(state, theme, overlays);
    mount_list(state, theme, overlays);
    tab_switcher::mount(state, theme, overlays);
}

fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    let workspace = &state.workspace;
    let Some((id, press)) = workspace.menu else {
        return;
    };
    let Some(at) = workspace.position(id) else {
        return;
    };
    let tab = &workspace.tabs()[at];
    let on_tab = |command: CommandId| command.on(tab_target(at));
    let item = |label: &str, access: char, call: CommandCall| {
        MenuItem::new(label)
            .key(label.to_lowercase().replace(' ', "-"))
            .access_key(access)
            .shortcut(access.to_ascii_uppercase().to_string())
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close_menu(s, id, tx);
                s.run_command(call.clone(), tx);
            })
    };
    let close = || item("Close", 'w', on_tab(ids::TAB_CLOSE)).icon(&icons::CLOSE);
    // Lines the label up with those after an icon.
    let indented = |item: MenuItem| item.lead(row().size(14.0, 14.0));
    let others = || indented(item("Close others", 'o', on_tab(ids::TAB_CLOSE_OTHERS)));
    let right = || {
        indented(item(
            "Close to the right",
            'r',
            on_tab(ids::TAB_CLOSE_RIGHT),
        ))
    };
    let keep = || indented(item("Keep open", 'k', on_tab(ids::TAB_KEEP)));
    let pin = if tab.is_pinned() {
        item("Unpin", 'p', on_tab(ids::TAB_UNPIN))
    } else {
        item("Pin", 'p', on_tab(ids::TAB_PIN))
    };
    let page = page_of(state, id).filter(|page| state.page_link(page).is_some());
    let copy = page.map(|page| {
        let copy = ids::LINK_COPY.on(page.to_string());
        item("Copy link", 'c', copy).icon(&icons::LINK)
    });
    let groups = [
        vec![
            (workspace.len() > 1).then(close),
            (!workspace.others(id).is_empty()).then(others),
            (!workspace.right_of(id).is_empty()).then(right),
        ],
        vec![tab.is_temporary().then(keep), Some(pin.icon(&icons::PIN))],
        vec![copy],
    ];
    let mut menu =
        context_menu(format!("tab-menu-{id}"), row(), Some(press)).label(state.tab_title(id));
    let groups = groups
        .into_iter()
        .map(|group| group.into_iter().flatten().collect::<Vec<_>>())
        .filter(|group| !group.is_empty());
    for (index, group) in groups.enumerate() {
        if index > 0 {
            menu = menu.separator();
        }
        menu = group.into_iter().fold(menu, Menu::item);
    }
    menu.min_width(MENU_WIDTH)
        .on_close_tx(move |s: &mut AppState, tx: &mut Tx| close_menu(s, id, tx))
        .mount(theme, overlays);
}

/// The command that opens the page of a tab.
fn page_of(state: &AppState, id: TabId) -> Option<CommandCall> {
    match state.tab_conversation(id) {
        Some(conversation) => Some(ids::CONVERSATION_OPEN.on(conversation)),
        None => state.tab_route(id).map(page_call),
    }
}

/// Closes the menu of tab `id` and gives the focus to that tab, if it stays. Rune Kit can't do it,
/// because the menu has no trigger of its own in the strip.
fn close_menu(state: &mut AppState, id: TabId, tx: &mut Tx) {
    state.workspace.menu = None;
    // Without the ring, a tab wouldn't take the focus after a press: see `keyboard_focus_only`.
    tx.return_focus(tab_key(id), true);
}

/// As wide as the number of tabs and the arrow after it.
fn list_width(count: usize) -> f32 {
    const DIGIT: f32 = 8.0;
    let digits = count.to_string().len();
    32.0 + digits as f32 * DIGIT
}

/// The button with the number of tabs, which opens the list of them.
fn list_button(state: &AppState, width: f32, theme: &UsineTheme) -> El {
    let count = state.workspace.len();
    let open = state.workspace.list_open;
    let arrow = icon(&icons::CHEVRON_DOWN, 12.0).color(theme.colors.text_muted);
    let button = Button::new(count.to_string())
        .variant(ButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .trailing(arrow)
        .on_press(|s: &mut AppState| {
            s.close_menus();
            s.workspace.list_open = true;
        })
        .build(&theme.kit)
        .w(width)
        .label(format!("All {count} tabs"))
        .expanded(open)
        .key("tab-list-button");
    Menu::new(LIST)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

fn mount_list(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.workspace.list_open {
        return;
    }
    let close = |s: &mut AppState| s.workspace.list_open = false;
    let menu = Menu::new(LIST)
        .label("All tabs")
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .min_width(MENU_WIDTH)
        .max_width(MAX_LIST_WIDTH)
        .open(true)
        .on_close(close);
    let selected = state.workspace.selected();
    let tabs = state.workspace.tabs().iter().enumerate();
    let items = tabs.map(|(at, tab)| {
        MenuItem::new(state.tab_title(tab.id))
            .key(format!("{LIST}-{}", tab.id))
            .icon(state.tab_icon(tab.id))
            .checked(tab.id == selected)
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                close(s);
                s.run_command(ids::TAB_SELECT.on(tab_target(at)), tx);
            })
    });
    items.fold(menu, Menu::item).mount(theme, overlays);
}

/// The icon and the title of a tab in a list of tabs, in italics for the temporary one.
pub(super) fn listed(state: &AppState, tab: &Tab, theme: &UsineTheme) -> [El; 2] {
    let font = theme.kit.ty.ui;
    let font = if tab.is_temporary() {
        font.italic()
    } else {
        font
    };
    [
        icon(state.tab_icon(tab.id), 16.0).color(theme.colors.text_muted),
        text(state.tab_title(tab.id))
            .font(font)
            .color(theme.colors.text)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(0.0),
    ]
}
