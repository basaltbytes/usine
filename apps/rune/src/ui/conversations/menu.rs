//! The filters of the conversation lists, and the menu of one of their rows.

use rune::{El, PointerPress, Tx, icon};
use rune_kit::{
    ControlSize, IconButton, IconButtonVariant, Menu, MenuItem, Placement, context_menu,
};
use usine_rune_core::api::types::ConversationListEntry;

use crate::commands::{CommandCall, CommandId, ids};
use crate::state::{AppState, ConversationFilter, ConversationList, ConversationMenu, ScopeFilter};
use crate::theme::{ThemedOverlay, UsineTheme, icons};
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

/// Whether the filter button of `list` has to stay on screen.
pub(crate) fn pins_filter(state: &AppState, list: ConversationList) -> bool {
    state.conversation_ui.filter.is_on() || filter_open(state, list)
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

/// The command that a row's menu offers. A credential without a member has no archive.
fn archive_entry(entry: &ConversationListEntry) -> Option<(&'static str, CommandId)> {
    Some(match entry.archived? {
        true => ("Unarchive", ids::CONVERSATION_UNARCHIVE),
        false => ("Archive", ids::CONVERSATION_ARCHIVE),
    })
}

fn row_menu_key(id: &str) -> String {
    format!("conversation-menu-{}", sanitize_key_segment(id))
}

/// Opens the menu of `entry` on a secondary press of its row, and offers the menu's entry to
/// assistive technology.
pub(crate) fn with_menu(row: El, entry: &ConversationListEntry, theme: &UsineTheme) -> El {
    let Some((label, command)) = archive_entry(entry) else {
        return row;
    };
    let id = entry.conversation.id.clone();
    let key = row_menu_key(&id);
    let call = command.on(id.clone());
    let row = row
        .a11y_action("archive", label, move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
        .on_secondary_press(move |s: &mut AppState, at: PointerPress, _: &mut Tx| {
            let id = id.clone();
            s.conversation_ui.menu = Some(ConversationMenu::Row { id, at });
        });
    context_menu(key, row, None)
        .build_trigger(&theme.kit)
        .w_full()
}

/// Mounts the open menu of a list of conversations.
pub(crate) fn mount_menu(state: &AppState, theme: &UsineTheme, overlays: &mut Vec<El>) {
    if !state.shows_conversations() {
        return;
    }
    let menu = match &state.conversation_ui.menu {
        Some(ConversationMenu::Filter(list)) => filter_menu(state, *list),
        Some(ConversationMenu::Row { id, at }) => {
            let entry = state
                .conversations
                .iter()
                .find(|e| e.conversation.id == *id);
            let Some((label, command)) = entry.and_then(archive_entry) else {
                return;
            };
            context_menu(row_menu_key(id), rune::el(), Some(*at)).item(
                MenuItem::new(label).key("archive").on_select_tx(
                    move |s: &mut AppState, tx: &mut Tx| {
                        if let Some(ConversationMenu::Row { id, .. }) =
                            s.conversation_ui.menu.take()
                        {
                            s.run_command(command.clone().on(id), tx);
                        }
                    },
                ),
            )
        }
        None => return,
    };
    menu.on_close(|s: &mut AppState| s.conversation_ui.menu = None)
        .mount(theme, overlays);
}

fn filter_menu(state: &AppState, list: ConversationList) -> Menu {
    let filter = &state.conversation_ui.filter;
    let toggle = |label: &str, target: &'static str, on: bool| {
        check_item(label, on, ids::CONVERSATION_TOGGLE_FILTER.on(target)).key(target)
    };
    let menu = Menu::new(filter_key(list))
        .label(FILTER_LABEL)
        .placement(Placement::BottomEnd)
        .gutter(4.0)
        .open(true)
        .item(toggle("Unread", ConversationFilter::UNREAD, filter.unread))
        .item(toggle(
            "Archived",
            ConversationFilter::ARCHIVED,
            filter.archived,
        ))
        .separator();
    scope_filters(state)
        .into_iter()
        .fold(menu, |menu, (scope, label)| {
            let key = format!("scope-{}", sanitize_key_segment(&scope.target()));
            let call = ids::CONVERSATION_FILTER_PROJECT.on(scope.target());
            menu.item(check_item(&label, filter.scope == scope, call).key(key))
        })
}

/// An entry with a check while it is on. The menu stays open, so that filters can be combined.
fn check_item(label: &str, on: bool, call: CommandCall) -> MenuItem {
    MenuItem::new(label)
        .checked(on)
        .on_select_tx(move |s: &mut AppState, tx: &mut Tx| {
            s.run_command(call.clone(), tx);
        })
}
