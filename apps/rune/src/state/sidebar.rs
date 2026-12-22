//! Sidebar fold state, the conversations it opens on the page, and the configuration it lists.

use std::collections::{BTreeSet, HashMap};

use rune::Tx;
use usine_rune_core::api::types::OperatorView;
use usine_rune_core::commands::AppCommand;

use super::refresh::shows_configuration;
use super::{AppState, Route};

/// Conversations that a sidebar section lists before its "Show more" row.
const CONVERSATIONS_SHOWN: usize = 5;
/// Conversations that each press of "Show more" adds.
const CONVERSATIONS_ADDED: usize = 20;

/// What the Conversations page opens on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationTarget {
    Existing(String),
    /// The composer. `scope` replaces the draft's scope: a project, or `Some(None)` for the
    /// whole instance.
    New {
        scope: Option<Option<String>>,
    },
}

/// Sections and groups are open unless their key is folded.
#[derive(Default)]
pub struct SidebarUiState {
    pub(super) folded: BTreeSet<String>,
    /// Conversations added by "Show more", by section.
    pub(super) added: HashMap<String, usize>,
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
            self.sidebar_ui.added.remove(key);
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
            && self.sidebar_open(key)
    }

    /// Returns whether the Running section shows the time of an attempt. A run that waits for the
    /// operator shows its reason instead.
    pub(super) fn sidebar_shows_attempt(&self) -> bool {
        let needs = self.overview.as_ref().map_or(&[][..], |o| o.needs_you());
        self.shows_sidebar_section("running")
            && self.desk.running.iter().any(|entry| {
                !needs
                    .iter()
                    .any(|need| need.run_id() == Some(entry.run.id.as_str()))
            })
    }

    /// Returns whether an open section lists a conversation.
    pub(super) fn sidebar_shows_conversation(&self) -> bool {
        let unscoped = self.shows_sidebar_section("conversations");
        let scoped = self.shows_sidebar_section("projects");
        if !(unscoped || scoped) || !self.shows_conversations() {
            return false;
        }
        let projects = self.ordered_projects();
        self.conversations.iter().any(|entry| {
            let listed = entry
                .conversation
                .project_scope()
                .filter(|id| projects.iter().any(|project| project.project_id() == *id));
            match listed {
                Some(id) => scoped && self.sidebar_open(&format!("project:{id}")),
                None => unscoped,
            }
        })
    }

    /// Returns how many conversations the section `key` lists.
    pub fn sidebar_conversations_shown(&self, key: &str) -> usize {
        CONVERSATIONS_SHOWN + self.sidebar_ui.added.get(key).copied().unwrap_or(0)
    }

    pub fn show_more_sidebar_conversations(&mut self, key: &str) {
        *self.sidebar_ui.added.entry(key.to_owned()).or_default() += CONVERSATIONS_ADDED;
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

    /// Opens the Conversations page on `target`, after a confirmation when the page to leave has
    /// unsaved edits.
    fn request_conversation(&mut self, target: ConversationTarget, tx: &mut Tx) {
        if self.route != Route::Conversations
            && self.guard_leave(&Route::Conversations, Some(&target))
        {
            return;
        }
        self.open_conversation(target);
        tx.instant();
    }

    /// Opens the Conversations page on `target` without checking for unsaved edits.
    pub fn open_conversation(&mut self, target: ConversationTarget) {
        self.navigate(Route::Conversations);
        match target {
            ConversationTarget::Existing(id) => self.open_conversation_thread(id, false),
            ConversationTarget::New { scope } => {
                self.start_new_conversation_view(false);
                if let Some(scope) = scope {
                    self.conversation_ui.selected_scope = Some(scope);
                }
            }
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
