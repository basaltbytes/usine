//! Sidebar fold state, the conversations it opens on the page, and the configuration it lists.

use std::collections::BTreeSet;

use rune::Tx;
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::refresh::shows_configuration;
use super::{AppState, Route};

/// Sections and groups are open unless their key is folded.
#[derive(Default)]
pub struct SidebarUiState {
    pub(super) folded: BTreeSet<String>,
    pub account_menu_open: bool,
}

impl AppState {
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
            self.send(AppCommand::SetSidebarFolded {
                key: key.to_owned(),
                folded: !open,
            });
        }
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

    pub fn show_conversation(&mut self, id: String, tx: &mut Tx) {
        self.request_navigate_tx(Route::Conversations, tx);
        self.open_conversation_thread(id, false);
        tx.instant();
    }

    /// Opens the composer for a new conversation, scoped to the project on screen when the
    /// member can post there.
    pub fn compose_conversation(&mut self, tx: &mut Tx) {
        let project = self
            .route
            .active_project()
            .filter(|project| self.can_converse(Some(project)))
            .map(|project| Some(project.to_owned()));
        self.compose_conversation_in(project, tx);
    }

    /// Opens the composer for a new conversation scoped to the whole instance when the member
    /// can post there.
    pub fn compose_instance_conversation(&mut self, tx: &mut Tx) {
        let scope = self.can_converse(None).then_some(None);
        self.compose_conversation_in(scope, tx);
    }

    fn compose_conversation_in(&mut self, scope: Option<Option<String>>, tx: &mut Tx) {
        self.request_navigate_tx(Route::Conversations, tx);
        self.start_new_conversation_view(false);
        self.conversation_ui.selected_scope = scope;
        tx.instant();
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
