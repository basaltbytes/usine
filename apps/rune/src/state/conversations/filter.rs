//! Which conversations the sidebar and the inbox list, and their archive.

use std::borrow::Cow;

use rune::PointerPress;
use usine_rune_core::api::types::ConversationListEntry;
use usine_rune_core::commands::AppCommand;

use super::ConversationPanelView;
use crate::state::AppState;

/// Which scope the lists show.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ScopeFilter {
    #[default]
    All,
    Instance,
    Project(String),
}

impl ScopeFilter {
    const ALL: &str = "all";
    const INSTANCE: &str = "instance";
    /// Goes before the ID of a project that a scope's name would hide. No project ID holds a colon.
    const PROJECT: &str = "project:";

    /// Reads a target of `conversation.filter-project`.
    pub fn from_target(target: &str) -> Self {
        match target {
            Self::ALL => Self::All,
            Self::INSTANCE => Self::Instance,
            project => {
                let id = project.strip_prefix(Self::PROJECT).unwrap_or(project);
                Self::Project(id.to_owned())
            }
        }
    }

    pub fn target(&self) -> Cow<'_, str> {
        match self {
            Self::All => Self::ALL.into(),
            Self::Instance => Self::INSTANCE.into(),
            Self::Project(id) if [Self::ALL, Self::INSTANCE].contains(&id.as_str()) => {
                format!("{}{id}", Self::PROJECT).into()
            }
            Self::Project(id) => id.into(),
        }
    }
}

/// What the sidebar and the inbox leave out of their lists. Both share it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConversationFilter {
    /// Lists only unread conversations.
    pub unread: bool,
    /// Lists only archived conversations. Without it, the lists leave them out.
    pub archived: bool,
    pub scope: ScopeFilter,
}

impl ConversationFilter {
    /// The targets of `conversation.toggle-filter`.
    pub const UNREAD: &str = "unread";
    pub const ARCHIVED: &str = "archived";

    /// Whether the lists differ from the default ones.
    pub fn is_on(&self) -> bool {
        *self != Self::default()
    }

    fn lists(&self, entry: &ConversationListEntry) -> bool {
        let scope = match &self.scope {
            ScopeFilter::All => true,
            ScopeFilter::Instance => entry.conversation.project_scope().is_none(),
            ScopeFilter::Project(id) => entry.conversation.project_scope() == Some(id),
        };
        scope
            && (entry.archived == Some(true)) == self.archived
            && (!self.unread || entry.unread == Some(true))
    }
}

/// A list of conversations with its own filter button.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConversationList {
    Sidebar,
    Inbox,
}

/// The open menu of a list of conversations.
#[derive(Clone, Debug, PartialEq)]
pub enum ConversationMenu {
    Filter(ConversationList),
    Row { id: String, at: PointerPress },
}

impl AppState {
    /// The conversation that the open panel shows.
    pub fn panel_conversation(&self) -> Option<&str> {
        match &self.conversation_panel.view {
            ConversationPanelView::Thread(id) if self.conversation_panel.open => Some(id),
            _ => None,
        }
    }

    /// The conversation that the page or the open panel shows.
    pub fn shown_conversation(&self) -> Option<&str> {
        self.panel_conversation()
            .or_else(|| self.page_conversation())
    }

    /// The conversations that the sidebar and the inbox list, latest first. The open one stays,
    /// whatever the filter.
    pub fn listed_conversations(&self) -> Vec<&ConversationListEntry> {
        let open = self.shown_conversation();
        let filter = &self.conversation_ui.filter;
        self.conversations
            .iter()
            .filter(|entry| open == Some(&entry.conversation.id) || filter.lists(entry))
            .collect()
    }

    /// The conversation that a command without a target acts on: the open one, or while the palette
    /// is open, the one of the panel that it closed.
    fn commanded_conversation(&self) -> Option<&str> {
        let covered = self.conversation_ui.palette_thread.as_deref();
        covered
            .filter(|_| self.palette_open)
            .or_else(|| self.shown_conversation())
    }

    /// The conversation to act on without a target when its archive state is `archived`.
    pub fn commanded_conversation_with_archive(&self, archived: bool) -> Option<String> {
        let open = self.commanded_conversation()?;
        self.conversations
            .iter()
            .any(|entry| entry.conversation.id == open && entry.archived == Some(archived))
            .then(|| open.to_owned())
    }

    /// Asks the server to archive a conversation for this member, or to return it to their lists.
    pub fn set_conversation_archived(&mut self, conversation_id: &str, archived: bool) {
        self.send(AppCommand::SetConversationArchived {
            conversation_id: conversation_id.to_owned(),
            archived,
        });
    }

    /// Applies a target of `conversation.toggle-filter`. Returns whether it names a filter.
    pub fn toggle_conversation_filter(&mut self, target: &str) -> bool {
        let filter = &mut self.conversation_ui.filter;
        let on = match target {
            ConversationFilter::UNREAD => &mut filter.unread,
            ConversationFilter::ARCHIVED => &mut filter.archived,
            _ => return false,
        };
        *on = !*on;
        self.restart_conversation_lists();
        true
    }

    pub fn filter_conversations_by(&mut self, scope: ScopeFilter) {
        self.conversation_ui.filter.scope = scope;
        self.restart_conversation_lists();
    }

    /// Goes back to the top of the lists, whose rows are others now.
    fn restart_conversation_lists(&mut self) {
        self.sidebar_ui.added = 0;
        self.conversation_ui.inbox_focused_index = None;
    }

    pub(in crate::state) fn on_conversation_archive_changed(&mut self, id: &str, archived: bool) {
        let mut entries = self.conversations.iter_mut();
        if let Some(entry) = entries.find(|entry| entry.conversation.id == id) {
            entry.archived = Some(archived);
            if archived {
                entry.unread = Some(false);
            }
        }
    }
}
