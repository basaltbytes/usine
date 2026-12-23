//! Sidebar fold state, the conversations it opens on the page, and the configuration it lists.

use std::collections::BTreeSet;

use rune::Tx;
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::refresh::shows_configuration;
use super::{AppState, ConversationTarget, Destination, Route};

/// Fold key of the Running section, and its ID in the sidebar's slot.
pub const RUNNING: &str = "running";
/// Fold key of the Conversations section, and its ID in the sidebar's slot.
pub const CONVERSATIONS: &str = "conversations";
/// Conversations that the section lists before its "Show more" row.
const CONVERSATIONS_SHOWN: usize = 5;
/// Conversations that each press of "Show more" adds.
const CONVERSATIONS_ADDED: usize = 20;

/// Sections and groups are open unless their key is folded.
#[derive(Default)]
pub struct SidebarUiState {
    pub(super) folded: BTreeSet<String>,
    /// Conversations added by "Show more".
    pub(super) added: usize,
    pub account_menu_open: bool,
    /// The pointer opened the closed sidebar from its button and has not left the button.
    pub toggle_holds_peek: bool,
}

impl AppState {
    /// Closes the menus that open from the sidebar or the inbox.
    pub fn close_menus(&mut self) {
        self.sidebar_ui.account_menu_open = false;
        self.conversation_ui.menu = None;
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
            if key == CONVERSATIONS {
                self.sidebar_ui.added = 0;
            }
            self.send(AppCommand::SetSidebarFolded {
                key: key.to_owned(),
                folded: !open,
            });
        }
    }

    /// Returns whether the rows of a section are on screen.
    pub(super) fn shows_sidebar_section(&self, key: &str) -> bool {
        self.sidebar.is_open()
            && self.can_read_overview()
            && !self.in_setup()
            && self.slots.sidebar.lists(key)
            && self.sidebar_open(key)
    }

    /// Returns whether the Running section shows the time of an attempt. A run that waits for the
    /// operator shows its reason instead.
    pub(super) fn sidebar_shows_attempt(&self) -> bool {
        let needs = self.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        self.shows_sidebar_section(RUNNING)
            && self.desk.running.iter().any(|entry| {
                !needs
                    .iter()
                    .any(|need| need.run_id() == Some(entry.run.id.as_str()))
            })
    }

    /// Returns whether the open Conversations section lists a conversation.
    pub(super) fn sidebar_shows_conversation(&self) -> bool {
        self.shows_sidebar_section(CONVERSATIONS)
            && self.shows_conversations()
            && !self.listed_conversations().is_empty()
    }

    /// Returns how many of the latest conversations the sidebar lists.
    pub fn sidebar_conversations_shown(&self) -> usize {
        CONVERSATIONS_SHOWN + self.sidebar_ui.added
    }

    pub fn show_more_sidebar_conversations(&mut self) {
        self.sidebar_ui.added += CONVERSATIONS_ADDED;
    }

    /// Returns the conversation shown by the Conversations page, or `None` when the page shows
    /// the composer for a new one or another page is open.
    pub fn page_conversation(&self) -> Option<&str> {
        if self.route != Route::Conversations || self.creating_conversation {
            return None;
        }
        self.conversation_ui.selected_conversation_id.as_deref()
    }

    /// Returns whether the supervisor accepts a new conversation.
    pub fn can_start_conversation(&self) -> bool {
        self.conversation_status
            .as_ref()
            .is_none_or(|status| status.state != "setup-required" && status.refusal.is_none())
    }

    fn request_conversation(&mut self, target: ConversationTarget, tx: &mut Tx) {
        if self.request_destination(Destination::Conversation(target)) {
            tx.instant();
        }
    }

    pub fn show_conversation(&mut self, id: String, tx: &mut Tx) {
        self.request_conversation(ConversationTarget::Existing(id), tx);
    }

    /// Opens the composer for a new conversation, scoped to the project on screen when the
    /// member can post there.
    pub fn compose_conversation(&mut self, tx: &mut Tx) {
        let scope = self
            .route
            .active_project()
            .filter(|project| self.can_converse(Some(project)))
            .map(|project| Some(project.to_owned()));
        self.request_conversation(ConversationTarget::New { scope }, tx);
    }

    /// Opens the composer for a new conversation scoped to the whole instance when the member
    /// can post there.
    pub fn compose_instance_conversation(&mut self, tx: &mut Tx) {
        let scope = self.can_converse(None).then_some(None);
        self.request_conversation(ConversationTarget::New { scope }, tx);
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
