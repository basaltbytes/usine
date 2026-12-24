//! Which conversations the sidebar and the inbox list, and their archive.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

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

    /// Whether the lists hold `entry`. `kept` are the conversations read under the unread filter.
    fn lists(&self, entry: &ConversationListEntry, kept: &HashSet<String>) -> bool {
        let scope = match &self.scope {
            ScopeFilter::All => true,
            ScopeFilter::Instance => entry.conversation.project_scope().is_none(),
            ScopeFilter::Project(id) => entry.conversation.project_scope() == Some(id),
        };
        scope
            && (entry.archived == Some(true)) == self.archived
            && (!self.unread || entry.unread == Some(true) || kept.contains(&entry.conversation.id))
    }
}

/// What a member's lists hold about one conversation's archive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ArchiveState {
    archived: Option<bool>,
    unread: Option<bool>,
}

impl ArchiveState {
    fn of(entry: &ConversationListEntry) -> Self {
        Self {
            archived: entry.archived,
            unread: entry.unread,
        }
    }

    /// The state after a request: the server marks a conversation read when it archives it.
    fn after(archived: bool, before: Self) -> Self {
        Self {
            archived: Some(archived),
            unread: if archived { Some(false) } else { before.unread },
        }
    }

    fn apply(self, entry: &mut ConversationListEntry) {
        entry.archived = self.archived;
        entry.unread = self.unread;
    }
}

/// What the lists show ahead of the server, or keep after it.
#[derive(Clone, Debug, Default)]
pub struct PendingListChanges {
    /// The archive requests in flight, by conversation.
    archiving: HashMap<String, PendingArchive>,
    /// The conversations read while the lists show only unread ones. They stay listed until the
    /// filter changes.
    read_while_filtered: HashSet<String>,
}

/// An archive request that the server has not answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PendingArchive {
    archived: bool,
    before: ArchiveState,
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

    /// The conversations that the sidebar and the inbox list, latest first.
    pub fn listed_conversations(&self) -> Vec<&ConversationListEntry> {
        let filter = &self.conversation_ui.filter;
        let kept = &self.conversation_ui.pending.read_while_filtered;
        self.conversations
            .iter()
            .filter(|entry| filter.lists(entry, kept))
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

    /// The conversation that a command without a target acts on, when the lists hold it.
    pub fn commanded_conversation_listed(&self) -> Option<String> {
        let open = self.commanded_conversation()?;
        let mut entries = self.conversations.iter();
        entries
            .any(|entry| entry.conversation.id == open)
            .then(|| open.to_owned())
    }

    /// The conversation to act on without a target when its archive state is `archived`.
    pub fn commanded_conversation_with_archive(&self, archived: bool) -> Option<String> {
        let open = self.commanded_conversation()?;
        self.conversations
            .iter()
            .any(|entry| entry.conversation.id == open && entry.archived == Some(archived))
            .then(|| open.to_owned())
    }

    /// Archives a conversation for this member, or returns it to their lists. The lists change at
    /// once; [`Self::on_conversation_archive_failed`] undoes it if the server refuses.
    pub fn set_conversation_archived(&mut self, conversation_id: &str, archived: bool) {
        let Some(entry) = self.conversation_entry_mut(conversation_id) else {
            return;
        };
        let before = ArchiveState::of(entry);
        ArchiveState::after(archived, before).apply(entry);
        let pending = &mut self.conversation_ui.pending.archiving;
        // A second request before the first answer still goes back to the state the server holds.
        let before = pending.remove(conversation_id).map_or(before, |p| p.before);
        let pending_archive = PendingArchive { archived, before };
        pending.insert(conversation_id.to_owned(), pending_archive);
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

    pub fn clear_conversation_filters(&mut self) {
        self.conversation_ui.filter = ConversationFilter::default();
        self.restart_conversation_lists();
    }

    /// The address of a conversation in the web app.
    pub fn conversation_link(&self, conversation_id: &str) -> Option<String> {
        let server = self.server.url.as_deref()?;
        let server = server.trim_end_matches('/');
        Some(format!("{server}/?conversation={conversation_id}"))
    }

    pub fn filter_conversations_by(&mut self, scope: ScopeFilter) {
        self.conversation_ui.filter.scope = scope;
        self.restart_conversation_lists();
    }

    /// Goes back to the top of the lists, whose rows are others now.
    fn restart_conversation_lists(&mut self) {
        self.conversation_ui.pending.read_while_filtered.clear();
        self.sidebar_ui.added = 0;
        self.conversation_ui.inbox_focused_index = None;
    }

    pub(in crate::state) fn on_conversations_loaded(&mut self, list: Vec<ConversationListEntry>) {
        self.conversation_ui.inbox_loading = false;
        self.conversation_ui.inbox_loaded = true;
        self.conversation_ui.inbox_error = None;
        self.conversations = list;
        self.keep_pending_archives();
        if let Some(active) = self.active_conversation.clone()
            && self.conversation_ui.selected_conversation_id.as_deref()
                == Some(active.conversation.id.as_str())
        {
            self.maybe_mark_conversation_read(&active);
        }
    }

    /// Keeps the rows of an earlier read: a refresh that fails says nothing about them.
    pub(in crate::state) fn on_conversations_load_failed(&mut self, error: String) {
        self.conversation_ui.inbox_loading = false;
        if !self.conversation_ui.inbox_loaded {
            self.conversation_ui.inbox_error = Some(error);
        }
    }

    /// Keeps a conversation that the member reads listed while the lists show only unread ones,
    /// so that a row does not leave under the pointer that opens it.
    pub(in crate::state) fn keep_read_under_filter(&mut self, id: &str, was_unread: bool) {
        if was_unread && self.conversation_ui.filter.unread {
            let kept = &mut self.conversation_ui.pending.read_while_filtered;
            kept.insert(id.to_owned());
        }
    }

    fn conversation_entry_mut(&mut self, id: &str) -> Option<&mut ConversationListEntry> {
        let mut entries = self.conversations.iter_mut();
        entries.find(|entry| entry.conversation.id == id)
    }

    /// Keeps the archive requests that the server has not answered over a list that it read
    /// before them.
    pub(in crate::state) fn keep_pending_archives(&mut self) {
        for entry in &mut self.conversations {
            if let Some(pending) = self
                .conversation_ui
                .pending
                .archiving
                .get(&entry.conversation.id)
            {
                ArchiveState::after(pending.archived, ArchiveState::of(entry)).apply(entry);
            }
        }
    }

    pub(in crate::state) fn on_conversation_archive_changed(&mut self, id: &str, archived: bool) {
        if self.settles_archive(id, archived)
            && let Some(entry) = self.conversation_entry_mut(id)
        {
            ArchiveState::after(archived, ArchiveState::of(entry)).apply(entry);
        }
    }

    /// Puts the conversation back where it was before the request that the server refused.
    pub(in crate::state) fn on_conversation_archive_failed(&mut self, id: &str, archived: bool) {
        let pending = self.conversation_ui.pending.archiving.get(id).copied();
        if self.settles_archive(id, archived)
            && let Some(pending) = pending
            && let Some(entry) = self.conversation_entry_mut(id)
        {
            pending.before.apply(entry);
        }
    }

    /// Forgets the request for `archived` that the server answered. Returns whether no later
    /// request for the other state is still out, whose answer decides instead.
    fn settles_archive(&mut self, id: &str, archived: bool) -> bool {
        let pending = &mut self.conversation_ui.pending.archiving;
        match pending.get(id) {
            Some(request) if request.archived != archived => false,
            _ => {
                pending.remove(id);
                true
            }
        }
    }
}
