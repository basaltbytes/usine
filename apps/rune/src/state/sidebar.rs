//! Sidebar fold state, the conversations it opens on the page, and the configuration it lists.

use std::collections::{BTreeMap, BTreeSet};

use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::refresh::shows_configuration;
use super::{AppState, ConversationTarget, Destination, Route};

/// Fold key of the Conversations section, and its ID in the sidebar's slot.
pub const CONVERSATIONS: &str = "conversations";
/// ID of the Projects section in the sidebar's slot. The section doesn't fold.
pub const PROJECTS: &str = "projects";
/// Fold key of the Instance section, and its ID in the slot of the sidebar's bottom.
pub const INSTANCE: &str = "instance";
/// Goes before the ID of a project in its fold key.
const PROJECT_FOLD: &str = "project:";
/// Conversations that the section lists before its "Show more" row.
const CONVERSATIONS_SHOWN: usize = 5;
/// Conversations that each press of "Show more" adds.
const CONVERSATIONS_ADDED: usize = 20;
/// Items that the section of a script lists before its "Show more" row, and that each press adds.
const ITEMS_SHOWN: usize = 50;

/// The key under which the rows of the project `id` fold.
pub fn project_fold_key(id: &str) -> String {
    format!("{PROJECT_FOLD}{id}")
}

/// The project whose rows fold under `key`.
pub fn folded_project(key: &str) -> Option<&str> {
    key.strip_prefix(PROJECT_FOLD)
}

/// Sections and groups are open unless their key is folded.
#[derive(Default)]
pub struct SidebarUiState {
    pub(super) folded: BTreeSet<String>,
    /// Whether rows are hidden under the end of the scrolling list.
    pub rows_below: bool,
    /// Rows added by "Show more", under the fold key of their section.
    pub(super) added: BTreeMap<String, usize>,
    pub account_menu_open: bool,
    /// The pointer opened the closed sidebar from its button and has not left the button.
    pub toggle_holds_peek: bool,
}

impl AppState {
    /// Closes the menus of the items, and those that open from the sidebar, the inbox, a tab, or a
    /// composer.
    pub fn close_menus(&mut self) {
        self.row_menu = None;
        self.workspace.menu = None;
        self.workspace.list_open = false;
        self.sidebar_ui.account_menu_open = false;
        self.conversation_ui.filter_menu = None;
        self.computers.close_menus();
        self.entity_editor.value_lists.clear();
        self.theme_select.close();
    }

    /// Docks the sidebar or closes it. The button then no longer holds a peek: an open sidebar has
    /// none, and the button doesn't follow the pointer until it closes.
    pub fn toggle_sidebar(&mut self) {
        self.sidebar.toggle();
        self.sidebar_ui.toggle_holds_peek = false;
    }

    pub fn sidebar_open(&self, key: &str) -> bool {
        !self.sidebar_ui.folded.contains(key)
    }

    /// Folds or unfolds a sidebar section or group and saves the choice for the next launch.
    pub fn set_sidebar_open(&mut self, key: &str, open: bool) {
        let changed = if open {
            self.sidebar_ui.folded.remove(key)
        } else {
            self.sidebar_ui.folded.insert(key.to_owned())
        };
        if changed {
            self.sidebar_ui.added.remove(key);
            self.send(AppCommand::SetSidebarFolded {
                key: key.to_owned(),
                folded: !open,
            });
        }
    }

    /// Whether the runs of `project` have their rows. A run without a known project always has one.
    pub(crate) fn lists_runs_of(&self, project: Option<&str>) -> bool {
        project.is_none_or(|project| self.sidebar_open(&project_fold_key(project)))
    }

    /// Returns whether a section is on screen.
    fn shows_sidebar_section(&self, id: &str) -> bool {
        self.sidebar.is_open()
            && self.can_read_overview()
            && !self.in_setup()
            && self.slots.sidebar.lists(id)
    }

    /// Returns whether a project shows the time of an attempt. A run that waits for the operator
    /// shows its reason instead.
    pub(super) fn sidebar_shows_attempt(&self) -> bool {
        let needs = self.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        self.shows_sidebar_section(PROJECTS)
            && self.desk.running.iter().any(|entry| {
                let run = entry.run.id.as_str();
                let waits = needs.iter().any(|need| need.run_id() == Some(run));
                !waits && self.lists_runs_of(self.project_of_run(&entry.run).as_deref())
            })
    }

    /// Returns whether the open Conversations section lists a conversation.
    pub(super) fn sidebar_shows_conversation(&self) -> bool {
        self.shows_sidebar_section(CONVERSATIONS)
            && self.sidebar_open(CONVERSATIONS)
            && self.shows_conversations()
            && !self.listed_conversations().is_empty()
    }

    /// Returns how many of the latest conversations the sidebar lists.
    pub fn sidebar_conversations_shown(&self) -> usize {
        CONVERSATIONS_SHOWN + self.sidebar_rows_added(CONVERSATIONS)
    }

    pub fn show_more_sidebar_conversations(&mut self) {
        self.add_sidebar_rows(CONVERSATIONS, CONVERSATIONS_ADDED);
    }

    /// Returns how many items the sidebar lists of the section of a script with the full ID `section`.
    pub(crate) fn sidebar_items_shown(&self, section: &str) -> usize {
        ITEMS_SHOWN + self.sidebar_rows_added(section)
    }

    pub(crate) fn show_more_sidebar_items(&mut self, section: &str) {
        self.add_sidebar_rows(section, ITEMS_SHOWN);
    }

    fn sidebar_rows_added(&self, key: &str) -> usize {
        self.sidebar_ui.added.get(key).copied().unwrap_or_default()
    }

    fn add_sidebar_rows(&mut self, key: &str, rows: usize) {
        *self.sidebar_ui.added.entry(key.to_owned()).or_default() += rows;
    }

    /// Returns the conversation shown by the Conversations page, or `None` when the page shows
    /// the composer for a new one or another page is open.
    pub fn page_conversation(&self) -> Option<&str> {
        if self.route != Route::Conversations || self.creating_conversation {
            return None;
        }
        self.conversation_ui.selected_conversation_id.as_deref()
    }

    /// The composer for a new conversation, scoped to the project on screen when the member can
    /// post there.
    pub fn new_conversation(&self) -> Destination {
        let scope = self
            .route
            .active_project()
            .filter(|project| self.can_converse(Some(project)))
            .map(|project| Some(project.to_owned()));
        Destination::Conversation(ConversationTarget::New { scope })
    }

    /// The composer for a new conversation, scoped to the whole instance when the member can post
    /// there.
    pub fn new_instance_conversation(&self) -> Destination {
        let scope = self.can_converse(None).then_some(None);
        Destination::Conversation(ConversationTarget::New { scope })
    }

    /// Reads the configuration that names the sidebar's agents and workers. Pages that show
    /// configuration read it themselves.
    pub(super) fn load_sidebar_configuration(&self) {
        if self.session_loaded
            && self.overview.is_some()
            && !self.in_setup()
            && self.is_admin()
            && self.shows_view(OperatorView::Configuration)
            && !shows_configuration(&self.route)
        {
            self.send(AppCommand::LoadConfiguration);
        }
    }
}
