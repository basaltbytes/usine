//! The filters of the conversation lists, and the archive button of their rows.

use rune::{Chord, ChordMod, El, Icon, Tx, el, icon, row};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Menu, MenuItem, Placement};
use usine_rune_core::api::types::ConversationListEntry;

use crate::commands::{CommandCall, ids};
use crate::state::{AppState, ConversationFilter, ConversationList, RowItem, ScopeFilter};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
use crate::ui::components::row_menu::{MENU_WIDTH, menu_takes};
use crate::ui::components::{HasRowMenu, repository_mark_with_pixels, with_shortcut_help};
use crate::ui::markdown::sanitize_key_segment;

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
    state.conversation_ui.filter_menu == Some(list)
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
            s.conversation_ui.filter_menu = Some(list);
        })
        .build(&theme.kit)
        .key(key);
    Menu::new(key)
        .trigger(button)
        .open(open)
        .build_trigger(&theme.kit)
        .shrink_by(0.0)
}

/// The command that the button and the menu of a conversation offer.
pub(crate) struct ArchiveAction {
    pub(crate) label: &'static str,
    pub(crate) glyph: &'static Icon,
    pub(crate) call: CommandCall,
    /// Picks the entry while the menu is open.
    pub(crate) access: char,
}

/// Archives the conversation or returns it to the lists. A credential without a member has no
/// archive.
pub(crate) fn archive_action(entry: &ConversationListEntry) -> Option<ArchiveAction> {
    let id = entry.conversation.id.as_str();
    Some(match entry.archived? {
        true => ArchiveAction {
            label: "Unarchive",
            glyph: &icons::UNARCHIVE,
            call: ids::CONVERSATION_UNARCHIVE.on(id),
            access: 'u',
        },
        false => ArchiveAction {
            label: "Archive",
            glyph: &icons::ARCHIVE,
            call: ids::CONVERSATION_ARCHIVE.on(id),
            access: 'a',
        },
    })
}

/// The button that archives a row's conversation, or returns it to the lists, in one press.
pub(crate) fn archive_button(
    state: &AppState,
    entry: &ConversationListEntry,
    list: ConversationList,
) -> Option<El> {
    let archive = archive_action(entry)?;
    let id = sanitize_key_segment(&entry.conversation.id);
    let key = format!("{}-archive-{id}", filter_key(list));
    let call = archive.call;
    let chord = state.chord(call.clone());
    let button = IconButton::new(archive.glyph)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label(archive.label)
        .help(archive.label)
        .on_press(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .build(&state.theme.kit)
        .key(key);
    Some(with_shortcut_help(button, chord))
}

/// Shows `action` in the place of `rest` while the pointer or the keyboard is on the row, which
/// has to be a hover group. `held` shows it without either. The space is the same in both states
/// and takes no height from the action, so the row's text does not move. The action goes `reach`
/// past the end of `rest`, which puts it in line with the icons at the end of other rows. The
/// caller sets the least width, which leaves room for the action.
pub(crate) fn swap_on_hover(rest: El, action: El, held: bool, reach: f32) -> El {
    let (rest_opacity, action_opacity) = if held { (0.0, 1.0) } else { (1.0, 0.0) };
    row()
        .center_y()
        .justify_end()
        .shrink_by(0.0)
        .child(rest.group_opacity(rest_opacity, 0.0))
        .child(
            row()
                .pin(None, Some(0.0), Some(-reach), Some(0.0))
                .center()
                .child(action)
                .group_opacity(action_opacity, 1.0),
        )
}

/// The conversation of a row, for its menu.
pub(crate) fn row_item(entry: &ConversationListEntry) -> RowItem {
    RowItem::Conversation(entry.conversation.id.clone())
}

/// Gives the row of `entry` its menu, and offers the archive to assistive technology.
pub(crate) fn with_menu(row: El, entry: &ConversationListEntry) -> El {
    let row = match archive_action(entry) {
        Some(archive) => {
            let call = archive.call;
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
    row.row_menu(row_item(entry))
}

/// Whether the filters of a list are on screen. They have the keyboard, as the menu of a row does.
pub(crate) fn filters_have_keyboard(state: &AppState) -> bool {
    state.shows_conversations() && state.conversation_ui.filter_menu.is_some()
}

/// Mounts the open filters of a list of conversations.
pub(crate) fn mount_filters(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.shows_conversations() {
        return;
    }
    if let Some(list) = state.conversation_ui.filter_menu {
        filter_menu(state, list)
            .min_width(MENU_WIDTH)
            .on_close(|s: &mut AppState| s.conversation_ui.filter_menu = None)
            .mount(theme, overlays);
    }
}

/// The side of an icon in a menu of Rune Kit. A mark of that side lines up with the icons.
const MENU_ICON: f32 = 14.0;

fn filter_menu(state: &AppState, list: ConversationList) -> Menu {
    let theme = &state.theme;
    let filter = &state.conversation_ui.filter;
    let toggle = |label: &str, glyph: &'static Icon, target: &'static str, on: bool| {
        check_item(state, label, on, ids::CONVERSATION_TOGGLE_FILTER.on(target))
            .icon(glyph)
            .key(target)
    };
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
                "Unread",
                filter.unread,
                ids::CONVERSATION_TOGGLE_FILTER.on(ConversationFilter::UNREAD),
            )
            .lead(unread_lead(theme))
            .key(ConversationFilter::UNREAD),
        )
        .item(toggle(
            "Archived",
            &icons::ARCHIVE,
            ConversationFilter::ARCHIVED,
            filter.archived,
        ))
        .separator();
    let menu = scope_filters(state)
        .into_iter()
        .fold(menu, |menu, (scope, label)| {
            let key = format!("scope-{}", sanitize_key_segment(&scope.target()));
            let call = ids::CONVERSATION_FILTER_PROJECT.on(scope.target());
            let item = check_item(state, &label, filter.scope == scope, call).key(key);
            menu.item(match scope_lead(state, &scope, theme) {
                ScopeLead::Glyph(glyph) => item.icon(glyph),
                ScopeLead::Mark(mark) => item.lead(mark),
            })
        });
    if !filter.is_on() {
        return menu;
    }
    let clear = CommandCall::from(ids::CONVERSATION_CLEAR_FILTERS);
    let item = with_shortcut(MenuItem::new("Clear filters"), state, &clear)
        .key("clear")
        .icon(&icons::CLOSE)
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.conversation_ui.filter_menu = None;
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
fn check_item(state: &AppState, label: &str, on: bool, call: CommandCall) -> MenuItem {
    with_shortcut(MenuItem::new(label), state, &call)
        .checked(on)
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
}

/// Shows the first key with Cmd, Ctrl, or Alt that runs `call`, the command of `item`, unless the
/// filter menu [takes](menu_takes) it. The menu can take any other key, also with Hyper held, which
/// Rune's menus don't read.
fn with_shortcut(item: MenuItem, state: &AppState, call: &CommandCall) -> MenuItem {
    // Off macOS, `cmd` in the keymap is the Super key.
    let mods = [
        ChordMod::Primary,
        ChordMod::Super,
        ChordMod::Ctrl,
        ChordMod::Alt,
    ];
    let usable = |chord: &Chord| mods.iter().any(|m| chord.has(*m)) && !menu_takes(chord, &[]);
    match state.chords(call).find(usable) {
        Some(chord) => item.shortcut(chord.label()),
        None => item,
    }
}
