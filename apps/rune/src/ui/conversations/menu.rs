//! The filters of the conversation lists, and the menu of one of their rows.

use rune::{Chord, ChordKey, ChordMod, El, Icon, Key, KeyEvent, PointerPress, Tx, el, icon, row};
use rune_kit::{
    ControlSize, IconButton, IconButtonVariant, Menu, MenuItem, Placement, context_menu,
};
use usine_rune_core::api::types::ConversationListEntry;

use crate::commands::{CommandCall, CommandId, ids, is_plain, may_type};
use crate::state::{AppState, ConversationFilter, ConversationList, ConversationMenu, ScopeFilter};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::{repository_mark_with_pixels, with_shortcut_help};
use crate::ui::markdown::sanitize_key_segment;
use crate::ui::shell::on_key;

pub(crate) const FILTER_LABEL: &str = "Filter conversations";

/// Every scope to filter by, with its label.
pub(crate) fn scope_filters(state: &AppState) -> Vec<(ScopeFilter, String)> {
    let projects = state.ordered_projects().into_iter().map(|project| {
        let id = project.project_id().into_owned();
        (ScopeFilter::Project(id), project.display_name().to_owned())
    });
    let fixed = [
        (ScopeFilter::All, "All projects".to_owned()),
        (ScopeFilter::Instance, "Instance".to_owned()),
    ];
    fixed.into_iter().chain(projects).collect()
}

fn filter_key(list: ConversationList) -> &'static str {
    match list {
        ConversationList::Sidebar => "nav-filter-conversations",
        ConversationList::Inbox => "panel-conv-filter",
    }
}

fn filter_open(state: &AppState, list: ConversationList) -> bool {
    state.conversation_ui.menu == Some(ConversationMenu::Filter(list))
}

/// The button that opens the filters. It uses the accent colour while one is on.
pub(crate) fn filter_button(state: &AppState, list: ConversationList, size: ControlSize) -> El {
    let theme = &state.theme;
    let button = if state.conversation_ui.filter.is_on() {
        IconButton::from_el(icon(&icons::FUNNEL, 16.0).color(theme.colors.accent))
    } else {
        IconButton::new(&icons::FUNNEL)
    };
    let key = filter_key(list);
    let open = filter_open(state, list);
    let button = button
        .variant(IconButtonVariant::GhostMuted)
        .control_size(size)
        .label(FILTER_LABEL)
        .help(FILTER_LABEL)
        .expanded(open)
        .on_press(move |s: &mut AppState| {
            s.conversation_ui.menu = Some(ConversationMenu::Filter(list));
        })
        .build(&theme.kit)
        .key(key);
    Menu::new(key)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

/// What a row offers for its conversation.
struct RowAction {
    label: &'static str,
    /// Picks the action while the menu of the row is open.
    access: char,
    glyph: &'static Icon,
    command: CommandId,
}

/// Archives the conversation or returns it to the lists. A credential without a member has no
/// archive.
fn archive_action(entry: &ConversationListEntry) -> Option<RowAction> {
    Some(match entry.archived? {
        true => RowAction {
            label: "Unarchive",
            access: 'u',
            glyph: &icons::UNARCHIVE,
            command: ids::CONVERSATION_UNARCHIVE,
        },
        false => RowAction {
            label: "Archive",
            access: 'a',
            glyph: &icons::ARCHIVE,
            command: ids::CONVERSATION_ARCHIVE,
        },
    })
}

fn row_menu_key(id: &str) -> String {
    format!("conversation-menu-{}", sanitize_key_segment(id))
}

/// Whether the menu of this conversation's row is open. The row stays lit under it.
pub(crate) fn row_menu_open(state: &AppState, conversation_id: &str) -> bool {
    matches!(&state.conversation_ui.menu, Some(ConversationMenu::Row { id, .. }) if id == conversation_id)
}

/// The button that archives a row's conversation, or returns it to the lists, in one press.
pub(crate) fn archive_button(
    state: &AppState,
    entry: &ConversationListEntry,
    list: ConversationList,
) -> Option<El> {
    let archive = archive_action(entry)?;
    let id = entry.conversation.id.clone();
    let key = format!("{}-archive-{}", filter_key(list), sanitize_key_segment(&id));
    let call = archive.command.on(id);
    let chord = state.chord(call.clone());
    let button = IconButton::new(archive.glyph)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(archive.label)
        .help(archive.label)
        .on_press_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .build(&state.theme.kit)
        .key(key);
    Some(with_shortcut_help(button, chord))
}

/// Shows `action` in the place of `rest` while the pointer or the keyboard is on the row, which
/// has to be a hover group. `held` shows it without either. The space is the same in both states
/// and takes no height from the action, so the row's text does not move.
pub(crate) fn swap_on_hover(rest: El, action: El, held: bool) -> El {
    let (rest_opacity, action_opacity) = if held { (0.0, 1.0) } else { (1.0, 0.0) };
    row()
        .min_w(HOVER_ACTION)
        .center_y()
        .justify_end()
        .shrink_by(0.0)
        .child(rest.group_opacity(rest_opacity, 0.0))
        .child(
            row()
                .pin(None, Some(0.0), Some(0.0), Some(0.0))
                .center()
                .child(action)
                .group_opacity(action_opacity, 1.0),
        )
}

/// The side of a small icon button.
const HOVER_ACTION: f32 = 24.0;

/// Opens the menu of `entry` on a secondary press of its row, and offers the menu's entry to
/// assistive technology.
pub(crate) fn with_menu(row: El, entry: &ConversationListEntry, theme: &UsineTheme) -> El {
    let id = entry.conversation.id.clone();
    let key = row_menu_key(&id);
    let row = match archive_action(entry) {
        Some(archive) => {
            let call = archive.command.on(id.clone());
            row.a11y_action(
                "archive",
                archive.label,
                move |s: &mut AppState, tx: &mut Tx| {
                    s.run_command(call.clone(), tx);
                },
            )
        }
        None => row,
    };
    let row = row.on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
        let id = id.clone();
        s.conversation_ui.menu = Some(ConversationMenu::Row { id, at });
    });
    context_menu(key, row, None)
        .build_trigger(&theme.kit)
        .w_full()
}

fn row_entry<'a>(state: &'a AppState, id: &str) -> Option<&'a ConversationListEntry> {
    let mut entries = state.conversations.iter();
    entries.find(|entry| entry.conversation.id == id)
}

/// Whether a menu of [`mount_menu`] is on screen. It has the keyboard: a key that it leaves goes to
/// the commands, not to the list under it.
pub(crate) fn has_keyboard(state: &AppState) -> bool {
    state.shows_conversations()
        && match &state.conversation_ui.menu {
            Some(ConversationMenu::Filter(_)) => true,
            Some(ConversationMenu::Row { id, .. }) => row_entry(state, id).is_some(),
            None => false,
        }
}

/// Mounts the open menu of a list of conversations.
pub(crate) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.shows_conversations() {
        return;
    }
    let menu = match &state.conversation_ui.menu {
        Some(ConversationMenu::Filter(list)) => filter_menu(state, *list),
        Some(ConversationMenu::Row { id, at }) => {
            let Some(entry) = row_entry(state, id) else {
                return;
            };
            row_menu(state, entry, *at)
        }
        None => return,
    };
    menu.min_width(MENU_WIDTH)
        .on_close(|s: &mut AppState| s.conversation_ui.menu = None)
        .mount(theme, overlays);
    if let Some(ConversationMenu::Filter(_)) = &state.conversation_ui.menu
        && let Some(surface) = overlays.pop()
    {
        overlays.push(surface.chain_on_key_preview(type_in_filter_menu));
    }
}

/// Moves the highlight of the filter menu to the name being typed, and leaves every other character
/// to the commands. Rune would do the same, but it keeps one name for all the lists of the window
/// and doesn't show it to the app, so the menu couldn't tell which keys still run a command.
fn type_in_filter_menu(state: &mut AppState, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let mods = ev.mods;
    if mods.cmd || mods.ctrl || mods.alt || mods.logo {
        return false;
    }
    let typed = match &ev.key {
        Key::Text(typed) if !typed.trim().is_empty() => typed,
        Key::Up | Key::Down | Key::Home | Key::End | Key::PageUp | Key::PageDown if !mods.shift => {
            state.conversation_ui.type_select.clear();
            return false;
        }
        _ => return false,
    };
    let entries = filter_entries(state);
    let labels: Vec<&str> = entries.iter().map(|(_, label)| label.as_str()).collect();
    let focused = tx.focused();
    let current = entries
        .iter()
        .position(|(key, _)| Some(key.as_str()) == focused);
    let names = &mut state.conversation_ui.type_select;
    match names.typed(typed, &labels, current, tx) {
        Some(found) => {
            let (key, _) = &entries[found];
            tx.focus(key.clone(), true);
            tx.scroll_into_view(key.clone());
        }
        None => {
            on_key(state, ev, tx);
        }
    }
    true
}

const MENU_WIDTH: f32 = 208.0;
/// The side of an icon in a menu of Rune Kit. A mark of that side lines up with the icons.
const MENU_ICON: f32 = 14.0;

/// Whether an open menu uses `chord` itself, so that the chord runs no command. The characters in
/// `taken` pick or highlight an entry. Rune leaves every other key to the commands.
fn menu_takes(chord: &Chord, taken: &[char]) -> bool {
    let shift = chord.has(ChordMod::Shift);
    is_plain(chord)
        && match chord.key() {
            // These move the highlight or pick its entry, but not with Shift.
            ChordKey::Up
            | ChordKey::Down
            | ChordKey::Home
            | ChordKey::End
            | ChordKey::PageUp
            | ChordKey::PageDown
            | ChordKey::Enter
            | ChordKey::Char(' ') => !shift,
            ChordKey::Tab | ChordKey::Escape => true,
            ChordKey::Char(_) => taken.iter().any(|typed| may_type(chord, *typed)),
            _ => false,
        }
}

/// The menu of one conversation: each entry runs a command on it, and shows the letter that picks
/// the entry while the menu is open. Before the letter comes the shortcut that runs the command on
/// this conversation, unless the menu [takes](menu_takes) its key.
fn row_menu(state: &AppState, entry: &ConversationListEntry, at: PointerPress) -> Menu {
    let id = &entry.conversation.id;
    let open = RowAction {
        label: "Open",
        access: 'o',
        glyph: &icons::CONVERSATIONS,
        command: ids::CONVERSATION_OPEN,
    };
    let copy_link = state.server.url.is_some().then_some(RowAction {
        label: "Copy link",
        access: 'c',
        glyph: &icons::LINK,
        command: ids::CONVERSATION_COPY_LINK,
    });
    let archive = archive_action(entry);
    let shown = [Some(&open), copy_link.as_ref(), archive.as_ref()];
    let letters: Vec<char> = shown.into_iter().flatten().map(|a| a.access).collect();
    let item = |action: RowAction| {
        let call = action.command.on(id.clone());
        let letter = action.access.to_ascii_uppercase();
        let usable = |chord: &Chord| !menu_takes(chord, &letters);
        let shortcut = match state.chords(&call).find(usable) {
            Some(chord) => format!("{} or {letter}", chord.label()),
            None => letter.to_string(),
        };
        MenuItem::new(action.label)
            .key(action.label.to_lowercase().replace(' ', "-"))
            .icon(action.glyph)
            .access_key(action.access)
            .shortcut(shortcut)
            .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
                s.conversation_ui.menu = None;
                s.run_command(call.clone(), tx);
            })
    };
    let menu = context_menu(row_menu_key(id), el(), Some(at))
        .label(entry.conversation.title.clone())
        .item(item(open));
    let menu = match copy_link {
        Some(copy_link) => menu.item(item(copy_link)),
        None => menu,
    };
    match archive {
        Some(archive) => menu.separator().item(item(archive)),
        None => menu,
    }
}

const UNREAD_LABEL: &str = "Unread";
const ARCHIVED_LABEL: &str = "Archived";
const CLEAR_LABEL: &str = "Clear filters";
const CLEAR_KEY: &str = "clear";

fn filter_entry_key(name: &str) -> String {
    format!("conversation-filter-{name}")
}

fn scope_key(scope: &ScopeFilter) -> String {
    filter_entry_key(&format!("scope-{}", sanitize_key_segment(&scope.target())))
}

/// The key and the label of each entry of the filter menu, in the order of the menu.
fn filter_entries(state: &AppState) -> Vec<(String, String)> {
    let filters = [
        (ConversationFilter::UNREAD, UNREAD_LABEL),
        (ConversationFilter::ARCHIVED, ARCHIVED_LABEL),
    ];
    let clear = state.conversation_ui.filter.is_on();
    let clear = clear.then_some((CLEAR_KEY, CLEAR_LABEL));
    let fixed = |(name, label): (&str, &str)| (filter_entry_key(name), label.to_owned());
    let scopes = scope_filters(state).into_iter();
    filters
        .into_iter()
        .map(fixed)
        .chain(scopes.map(|(scope, label)| (scope_key(&scope), label)))
        .chain(clear.map(fixed))
        .collect()
}

fn filter_menu(state: &AppState, list: ConversationList) -> Menu {
    let theme = &state.theme;
    let filter = &state.conversation_ui.filter;
    let scopes = scope_filters(state);
    let entries = filter_entries(state);
    let labels: Vec<&str> = entries.iter().map(|(_, label)| label.as_str()).collect();
    let taken = state.conversation_ui.type_select.next_chars(&labels);
    // Beside the sidebar's button and at the right of the panel, so that the titles of the list it
    // filters stay in view.
    let placement = match list {
        ConversationList::Sidebar => Placement::RightStart,
        ConversationList::Inbox => Placement::Bottom,
    };
    let menu = Menu::new(filter_key(list))
        .label(FILTER_LABEL)
        .placement(placement)
        .gutter(6.0)
        .open(true)
        .item(
            check_item(
                state,
                UNREAD_LABEL,
                filter.unread,
                ids::CONVERSATION_TOGGLE_FILTER.on(ConversationFilter::UNREAD),
                &taken,
            )
            .lead(unread_lead(theme))
            .key(filter_entry_key(ConversationFilter::UNREAD)),
        )
        .item(
            check_item(
                state,
                ARCHIVED_LABEL,
                filter.archived,
                ids::CONVERSATION_TOGGLE_FILTER.on(ConversationFilter::ARCHIVED),
                &taken,
            )
            .icon(&icons::ARCHIVE)
            .key(filter_entry_key(ConversationFilter::ARCHIVED)),
        )
        .separator();
    let menu = scopes.iter().fold(menu, |menu, (scope, label)| {
        let call = ids::CONVERSATION_FILTER_PROJECT.on(scope.target());
        let item =
            check_item(state, label, filter.scope == *scope, call, &taken).key(scope_key(scope));
        menu.item(match scope_lead(state, scope, theme) {
            ScopeLead::Glyph(glyph) => item.icon(glyph),
            ScopeLead::Mark(mark) => item.lead(mark),
        })
    });
    if !filter.is_on() {
        return menu;
    }
    let clear = CommandCall::from(ids::CONVERSATION_CLEAR_FILTERS);
    let item = with_shortcut(MenuItem::new(CLEAR_LABEL), state, &clear, &taken)
        .key(filter_entry_key(CLEAR_KEY))
        .icon(&icons::CLOSE)
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.conversation_ui.menu = None;
            s.run_command(clear.clone(), tx);
        });
    menu.separator().item(item)
}

/// The dot of an unread row, in the space of an icon.
fn unread_lead(theme: &UsineTheme) -> El {
    row()
        .size(MENU_ICON, MENU_ICON)
        .center()
        .child(el().size(7.0, 7.0).radius(999.0).fill(theme.colors.accent))
}

enum ScopeLead {
    Glyph(&'static Icon),
    Mark(El),
}

/// What stands before a scope in the menu: the mark its conversations carry in the lists.
fn scope_lead(state: &AppState, scope: &ScopeFilter, theme: &UsineTheme) -> ScopeLead {
    let id = match scope {
        ScopeFilter::All => return ScopeLead::Glyph(&icons::LAYERS),
        ScopeFilter::Instance => return ScopeLead::Glyph(&icons::CONVERSATIONS),
        ScopeFilter::Project(id) => id,
    };
    let projects = state.ordered_projects();
    let project = projects.iter().find(|project| project.project_id() == *id);
    match project {
        Some(project) => ScopeLead::Mark(repository_mark_with_pixels(
            &project.repository,
            MENU_ICON,
            state.owner_avatar_pixels(&project.repository),
            theme,
        )),
        None => ScopeLead::Glyph(&icons::FOLDER),
    }
}

/// An entry with a check while it is on. The menu stays open, so that filters can be combined.
fn check_item(
    state: &AppState,
    label: &str,
    on: bool,
    call: CommandCall,
    taken: &[char],
) -> MenuItem {
    with_shortcut(MenuItem::new(label), state, &call, taken)
        .checked(on)
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
}

/// Shows the first key that runs `call`, the command of `item`, and that the filter menu doesn't
/// [take](menu_takes) while the characters in `taken` move its highlight.
fn with_shortcut(item: MenuItem, state: &AppState, call: &CommandCall, taken: &[char]) -> MenuItem {
    let usable = |chord: &Chord| !menu_takes(chord, taken);
    match state.chords(call).find(usable) {
        Some(chord) => item.shortcut(chord.label()),
        None => item,
    }
}
