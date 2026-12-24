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

/// The archive of one conversation while the server has a request to answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PendingArchive {
    /// What the request that is out asks for.
    sent: bool,
    /// What the member asked for last. It is sent after the answer if it differs.
    wanted: bool,
    /// What the server held before the request that is out.
    before: ArchiveState,
}

impl PendingArchive {
    /// What the lists show: the member's last choice, which is the earlier state itself when they
    /// went back to it.
    fn shown(&self) -> ArchiveState {
        if self.before.archived == Some(self.wanted) {
            self.before
        } else {
            ArchiveState::after(self.wanted, self.before)
        }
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

    /// The conversations that the sidebar and the inbox list, latest first.
    pub fn listed_conversations(&self) -> Vec<&ConversationListEntry> {
        let filter = &self.conversation_ui.filter;
        let kept = &self.conversation_ui.pending.read_while_filtered;
        self.conversations
            .iter()
            .filter(|entry| filter.lists(entry, kept))
            .collect()
    }

    /// What the panel shows, or while the palette is open, what the panel that it closed showed.
    pub(in crate::state) fn commanded_panel(&self) -> Option<&ConversationPanelView> {
        let panel = &self.conversation_panel;
        let open = panel.open.then_some(&panel.view);
        let covered = self.conversation_ui.palette_panel.as_ref();
        open.or(covered.filter(|_| self.palette_open))
    }

    /// The conversation that a command without a target acts on: that of the panel, or else that
    /// of the page.
    fn commanded_conversation(&self) -> Option<&str> {
        match self.commanded_panel() {
            Some(ConversationPanelView::Thread(id)) => Some(id),
            _ => self.page_conversation(),
        }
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
    /// once; [`Self::on_conversation_archive_failed`] undoes it if the server refuses. One request
    /// is out at a time for a conversation, so that the server applies them in the member's order:
    /// a change of mind waits for the answer.
    pub fn set_conversation_archived(&mut self, conversation_id: &str, archived: bool) {
        let Some(entry) = self.conversation_entry_mut(conversation_id) else {
            return;
        };
        let held = ArchiveState::of(entry);
        let pending = &mut self.conversation_ui.pending.archiving;
        if let Some(request) = pending.get_mut(conversation_id) {
            request.wanted = archived;
            let shown = request.shown();
            self.show_archive(conversation_id, shown);
            return;
        }
        let request = PendingArchive {
            sent: archived,
            wanted: archived,
            before: held,
        };
        pending.insert(conversation_id.to_owned(), request);
        self.show_archive(conversation_id, request.shown());
        self.send_archive(conversation_id, archived);
    }

    fn send_archive(&mut self, conversation_id: &str, archived: bool) {
        self.send(AppCommand::SetConversationArchived {
            conversation_id: conversation_id.to_owned(),
            archived,
        });
    }

    fn show_archive(&mut self, conversation_id: &str, state: ArchiveState) {
        if let Some(entry) = self.conversation_entry_mut(conversation_id) {
            state.apply(entry);
        }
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
        let pending = &self.conversation_ui.pending.archiving;
        for entry in &mut self.conversations {
            if let Some(request) = pending.get(&entry.conversation.id) {
                ArchiveState::after(request.wanted, ArchiveState::of(entry)).apply(entry);
            }
        }
    }

    /// The server holds `archived` now. Sends the request that waited for this answer, if the
    /// member changed their mind meanwhile.
    pub(in crate::state) fn on_conversation_archive_changed(&mut self, id: &str, archived: bool) {
        let pending = &mut self.conversation_ui.pending.archiving;
        match pending.get_mut(id) {
            Some(request) if request.wanted != archived => {
                request.before = ArchiveState::after(archived, request.before);
                request.sent = request.wanted;
                let wanted = request.wanted;
                self.send_archive(id, wanted);
            }
            _ => {
                pending.remove(id);
                if let Some(entry) = self.conversation_entry_mut(id) {
                    ArchiveState::after(archived, ArchiveState::of(entry)).apply(entry);
                }
            }
        }
    }

    /// The server refused the request for `archived` and holds what it held before. Shows that
    /// again, unless the member asked for the other state meanwhile and the server lacks it.
    pub(in crate::state) fn on_conversation_archive_failed(&mut self, id: &str, archived: bool) {
        let pending = &mut self.conversation_ui.pending.archiving;
        let Some(request) = pending
            .get_mut(id)
            .filter(|request| request.sent == archived)
        else {
            return;
        };
        if request.wanted != archived && request.before.archived != Some(request.wanted) {
            request.sent = request.wanted;
            let wanted = request.wanted;
            self.send_archive(id, wanted);
            return;
        }
        let before = request.before;
        pending.remove(id);
        self.show_archive(id, before);
    }
}
