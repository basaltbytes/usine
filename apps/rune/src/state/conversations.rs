//! Supervisor conversation panel/page UI state, interaction methods, and backend event handlers.

use std::collections::{HashMap, HashSet};

use rune::TextEdit;
use usine_rune_core::api::types::{
    ConversationEventEntry, ConversationStatusView, ConversationView, ProjectView, TurnEventPayload,
};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin, ReadError};
use usine_rune_core::conversations::PendingMessage;

use super::{AppState, ConversationTarget, Destination, DisclosureState, OpenIn, Route};

mod filter;
pub use filter::{ConversationFilter, ConversationList, PendingListChanges, ScopeFilter};

/// Active screen inside the slide-over `ConversationPanel`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConversationPanelView {
    Inbox,
    Thread(String),
    New,
}

/// State of the slide-over `ConversationPanel` overlay mounted over any route.
#[derive(Clone, Debug)]
pub struct ConversationPanelState {
    pub open: bool,
    pub view: ConversationPanelView,
}

impl Default for ConversationPanelState {
    fn default() -> Self {
        Self {
            open: false,
            view: ConversationPanelView::Inbox,
        }
    }
}

/// Interactive UI state shared by the Conversations page and slide-over `ConversationPanel`.
#[derive(Clone, Debug)]
pub struct ConversationUiState {
    /// Conversation currently targeted by the active surface (page or open panel), updated
    /// synchronously so stale `ConversationLoaded` / `ConversationEventsLoaded` responses never
    /// clobber a newly selected thread.
    pub selected_conversation_id: Option<String>,
    /// The conversation that the page showed last. The panel doesn't change it.
    pub page_conversation: Option<String>,
    /// Explicit user scope choice (`None` = auto default, `Some(None)` = Instance, `Some(Some(project))` = Project).
    pub selected_scope: Option<Option<String>>,
    /// Place in [`AppState::listed_conversations`].
    pub inbox_focused_index: Option<usize>,
    pub filter: ConversationFilter,
    /// The list whose filters are open.
    pub filter_menu: Option<ConversationList>,
    pub pending: PendingListChanges,
    /// What the panel showed when the palette opened and closed the panel.
    pub palette_panel: Option<ConversationPanelView>,
    pub new_files: super::DraftFiles,
    pub reply_files: HashMap<String, super::DraftFiles>,
    pub previews: HashMap<String, Result<rune::Image, String>>,
    pub usage_open: Option<String>,
    /// Whether the keyboard has the ring of the context window, which then shows its tooltip.
    pub context_focused: bool,
    pub unread: Option<usize>,
    pub inbox_loading: bool,
    pub inbox_loaded: bool,
    pub inbox_error: Option<String>,
    /// The failed read of the conversation on screen, by conversation.
    pub thread_error: Option<(String, ReadError)>,
    pub creating_pending: Option<PendingMessage>,
    /// Optimistic unsent reply per conversation while POST is in flight.
    pub posting_pending: HashMap<String, PendingMessage>,
    pub posted_messages: HashMap<String, Vec<(u64, PendingMessage)>>,
    pub last_new_draft: String,
    pub last_post_draft: HashMap<String, String>,
    /// Per-conversation composer draft preserved across thread switches.
    pub composer_drafts: HashMap<String, String>,
    /// Per-conversation send failure (`conversation_id -> (title, detail)`).
    pub send_errors: HashMap<String, (String, String)>,
    pub new_error: Option<(String, String)>,
    pub answering_requests: HashSet<String>,
    pub request_errors: HashMap<String, String>,
    pub confirm_cancel_turn: Option<String>,
    pub canceling_turns: HashSet<String>,
    pub cancel_errors: HashMap<String, String>,
    pub disclosures: HashMap<String, DisclosureState>,
    pub at_bottom: bool,
    pub unread_updates: usize,
    pub last_marked_read_seq: HashMap<String, u64>,
}

impl Default for ConversationUiState {
    fn default() -> Self {
        Self {
            selected_conversation_id: None,
            page_conversation: None,
            selected_scope: None,
            inbox_focused_index: None,
            filter: Default::default(),
            filter_menu: None,
            pending: Default::default(),
            palette_panel: None,
            new_files: Default::default(),
            reply_files: HashMap::new(),
            previews: HashMap::new(),
            usage_open: None,
            context_focused: false,
            unread: None,
            inbox_loading: false,
            inbox_loaded: false,
            inbox_error: None,
            thread_error: None,
            creating_pending: None,
            posting_pending: HashMap::new(),
            posted_messages: HashMap::new(),
            last_new_draft: String::new(),
            last_post_draft: HashMap::new(),
            composer_drafts: HashMap::new(),
            send_errors: HashMap::new(),
            new_error: None,
            answering_requests: HashSet::new(),
            request_errors: HashMap::new(),
            confirm_cancel_turn: None,
            canceling_turns: HashSet::new(),
            cancel_errors: HashMap::new(),
            disclosures: HashMap::new(),
            at_bottom: true,
            unread_updates: 0,
            last_marked_read_seq: HashMap::new(),
        }
    }
}

impl ConversationUiState {
    fn reconcile_post(&mut self, conv: &ConversationView) {
        let id = &conv.conversation.id;
        if let Some(posted) = self.posted_messages.get_mut(id) {
            posted.retain(|(sequence, _)| {
                !conv
                    .messages
                    .iter()
                    .any(|message| message.sequence == *sequence)
            });
            if posted.is_empty() {
                self.posted_messages.remove(id);
            }
        }
    }
}

impl AppState {
    pub fn on_window_focus(&mut self, focused: bool, _: &mut rune::Tx) {
        self.notifier.window_focused = focused;
        if !focused {
            // The key that comes up now goes to another window.
            self.workspace.switcher = None;
        }
        if focused && self.shows_conversations() {
            self.send(AppCommand::RefreshConversations);
        }
    }

    /// Returns `true` when `conversation_id` is currently open on the page or in the slide-over panel.
    pub fn is_conversation_viewed(&self, conversation_id: &str) -> bool {
        let on_page = self.route == Route::Conversations
            && !self.creating_conversation
            && self
                .active_conversation
                .as_ref()
                .is_some_and(|c| c.conversation.id == conversation_id);
        let in_panel = self.conversation_panel.open
            && matches!(
                &self.conversation_panel.view,
                ConversationPanelView::Thread(id) if id == conversation_id
            );
        on_page || in_panel
    }

    /// Ensures the project board/labels and configuration needed to resolve inline reference chips
    /// are loaded at most once per project/instance when opening a conversation.
    pub fn preload_conversation_references(&mut self, conv: &ConversationView) {
        if let Some(project) = conv.conversation.project_scope() {
            let needs_project = match self.projects_full.get(project) {
                None => true,
                Some(existing) => existing.board.lanes.is_empty() || existing.labels.is_none(),
            };
            if needs_project && self.preloaded_reference_projects.insert(project.to_owned()) {
                self.send(AppCommand::LoadProject {
                    project: project.to_owned(),
                });
            }
        }
        if self.configuration.is_none() && !self.preloaded_configuration {
            self.preloaded_configuration = true;
            self.send(AppCommand::LoadConfiguration);
        }
    }

    /// Automatically marks an open conversation read through its latest message sequence and
    /// clears its unread badge optimistically in the inbox list.
    pub fn maybe_mark_conversation_read(&mut self, conv: &ConversationView) {
        let cid = &conv.conversation.id;
        if !self.is_conversation_viewed(cid) {
            return;
        }
        let max_msg_seq = conv
            .messages
            .iter()
            .map(|m| m.sequence)
            .max()
            .or_else(|| {
                self.conversations
                    .iter()
                    .find(|entry| entry.conversation.id == *cid)
                    .map(|entry| entry.last_message)
            })
            .unwrap_or(0);
        if max_msg_seq == 0 {
            return;
        }
        let prev_marked = self
            .conversation_ui
            .last_marked_read_seq
            .get(cid)
            .copied()
            .unwrap_or(0);
        let list_unread = self
            .conversations
            .iter()
            .find(|entry| entry.conversation.id == *cid)
            .is_some_and(|entry| entry.unread == Some(true));
        if max_msg_seq > prev_marked || list_unread {
            self.conversation_ui
                .last_marked_read_seq
                .insert(cid.clone(), max_msg_seq);
            if let Some(entry) = self
                .conversations
                .iter_mut()
                .find(|entry| entry.conversation.id == *cid)
            {
                entry.unread = Some(false);
            }
            self.keep_read_under_filter(cid, list_unread);
            self.send(AppCommand::MarkConversationRead {
                conversation_id: cid.clone(),
                through: max_msg_seq,
            });
        }
    }

    /// Toggles the slide-over `ConversationPanel` over the current route (or focuses the page when
    /// already on `Route::Conversations`).
    pub fn toggle_conversation_panel(&mut self) {
        if self.route == Route::Conversations {
            self.conversation_panel.open = false;
            return;
        }
        if self.conversation_panel.open {
            self.close_conversation_panel();
        } else {
            self.open_conversation_panel(ConversationPanelView::Inbox);
        }
    }

    /// Saves the active thread's composer text into `composer_drafts` before leaving or switching.
    pub fn save_active_composer_draft(&mut self) {
        let Some(cid) = self.conversation_ui.selected_conversation_id.clone() else {
            return;
        };
        let draft = self.composer_input.text.clone();
        if draft.is_empty() {
            self.conversation_ui.composer_drafts.remove(&cid);
        } else {
            self.conversation_ui.composer_drafts.insert(cid, draft);
        }
    }

    /// Steps the slide-over `ConversationPanel` back to its inbox view, clearing transient state.
    pub fn return_panel_to_inbox(&mut self) {
        self.save_active_composer_draft();
        self.conversation_panel.view = ConversationPanelView::Inbox;
        self.conversation_ui.confirm_cancel_turn = None;
        self.new_conversation_input.focused = false;
        if self.route != Route::Conversations {
            self.conversation_ui.selected_conversation_id = None;
        }
    }

    /// Opens the slide-over `ConversationPanel` at `view` over the active route.
    pub(super) fn open_conversation_panel(&mut self, view: ConversationPanelView) {
        self.notification_tray_open = false;
        self.tray_confirm_cancel = None;
        self.palette_open = false;
        self.close_run_drawer();
        self.row_menu = None;
        self.conversation_panel.open = true;
        self.conversation_panel.view = view.clone();
        if self.conversations.is_empty() && !self.conversation_ui.inbox_loaded {
            self.conversation_ui.inbox_loading = true;
        }
        self.send(AppCommand::RefreshConversations);
        match view {
            ConversationPanelView::Thread(cid) => {
                self.select_conversation_thread(cid);
            }
            ConversationPanelView::Inbox | ConversationPanelView::New => {
                if self.route != Route::Conversations {
                    self.save_active_composer_draft();
                    self.conversation_ui.selected_conversation_id = None;
                }
            }
        }
    }

    /// Closes the slide-over `ConversationPanel`.
    pub fn close_conversation_panel(&mut self) {
        if self.route != Route::Conversations {
            self.save_active_composer_draft();
            self.conversation_ui.selected_conversation_id = None;
        }
        self.conversation_panel.open = false;
        self.conversation_ui.filter_menu = None;
        self.row_menu = None;
        self.conversation_ui.confirm_cancel_turn = None;
    }

    /// Opens a conversation thread in either the slide-over panel (if open) or the full page.
    pub fn open_conversation_thread(&mut self, conversation_id: String, in_panel: bool) {
        self.creating_conversation = false;
        self.new_conversation_input.focused = false;
        self.conversation_ui.confirm_cancel_turn = None;
        if in_panel {
            self.conversation_panel.open = true;
            self.conversation_panel.view = ConversationPanelView::Thread(conversation_id.clone());
        } else {
            self.conversation_ui.page_conversation = Some(conversation_id.clone());
        }
        self.select_conversation_thread(conversation_id);
    }

    fn select_conversation_thread(&mut self, conversation_id: String) {
        let switching = self.conversation_ui.selected_conversation_id.as_deref()
            != Some(conversation_id.as_str());
        if switching {
            self.conversation_ui.usage_open = None;
            self.conversation_ui.previews.clear();
            self.save_active_composer_draft();
            let restored_draft = self
                .conversation_ui
                .composer_drafts
                .get(&conversation_id)
                .cloned()
                .unwrap_or_default();
            self.composer_input = TextEdit::new(restored_draft);
        }
        self.conversation_ui.selected_conversation_id = Some(conversation_id.clone());
        self.conversation_ui.thread_error = None;

        let already_loaded = self
            .active_conversation
            .as_ref()
            .is_some_and(|c| c.conversation.id == conversation_id);
        if !already_loaded {
            self.conversation_ui.at_bottom = true;
            self.conversation_ui.unread_updates = 0;
        } else if let Some(active) = self.active_conversation.clone() {
            self.preload_conversation_references(&active);
            self.maybe_mark_conversation_read(&active);
        }
        self.send(AppCommand::SelectConversation(conversation_id));
    }

    /// Selects the conversation that the page showed last when the page would show none.
    pub fn resume_conversation(&mut self) {
        if !self.creating_conversation
            && self.conversation_ui.selected_conversation_id.is_none()
            && let Some(last) = self.conversation_ui.page_conversation.clone()
        {
            self.select_conversation_thread(last);
        }
    }

    /// Returns whether a new conversation is written or on its way: a message that fails to send
    /// comes back as the draft.
    fn has_new_conversation_draft(&self) -> bool {
        let files = &self.conversation_ui.new_files;
        self.conversation_ui.creating_pending.is_some()
            || !self.new_conversation_input.text.trim().is_empty()
            || !files.files.is_empty()
            || files.reading.is_some()
    }

    /// Fixes the scope of a draft that took it from the page on screen, before the page changes.
    pub(super) fn keep_draft_scope(&mut self) {
        if self.conversation_ui.selected_scope.is_none() && self.has_new_conversation_draft() {
            self.conversation_ui.selected_scope = Some(self.default_new_conversation_scope());
        }
    }

    /// Switches to the "New conversation" composer in either the slide-over panel or the full page.
    /// An unsent draft keeps its text, files, and scope.
    pub fn start_new_conversation_view(&mut self, in_panel: bool) {
        self.save_active_composer_draft();
        self.conversation_ui.confirm_cancel_turn = None;
        if !self.has_new_conversation_draft() {
            self.conversation_ui.new_error = None;
            self.conversation_ui.selected_scope = None;
            self.conversation_ui.new_files = Default::default();
            self.forget_new_place();
            self.new_conversation_input = TextEdit::default();
        }
        self.new_conversation_input.focused = true;
        self.check_agents();
        if in_panel {
            self.conversation_panel.open = true;
            self.conversation_panel.view = ConversationPanelView::New;
            if self.route != Route::Conversations {
                self.conversation_ui.selected_conversation_id = None;
            }
        } else {
            self.creating_conversation = true;
            self.conversation_ui.selected_conversation_id = None;
            self.conversation_ui.page_conversation = None;
        }
    }

    /// What the Conversations page opens on to go on with the open panel, or with the one that the
    /// palette closed.
    pub fn panel_destination(&self) -> Option<Destination> {
        Some(match self.commanded_panel()? {
            ConversationPanelView::New => Destination::Conversation(ConversationTarget::New {
                scope: Some(self.default_new_conversation_scope()),
            }),
            ConversationPanelView::Thread(id) => Destination::conversation(id),
            ConversationPanelView::Inbox => Destination::Route(Route::Conversations),
        })
    }

    pub fn conversation_projects(&self) -> impl Iterator<Item = &ProjectView> {
        let member = self.server.member_login.is_some() && self.can_read_overview();
        self.ordered_projects().into_iter().filter(move |project| {
            member && project.can.as_ref().is_some_and(|can| can.converse.allowed)
        })
    }

    pub fn can_converse(&self, project: Option<&str>) -> bool {
        match project {
            Some(id) => self.conversation_projects().any(|p| p.project_id() == id),
            None => {
                self.server.member_login.is_some()
                    && self.can_read_overview()
                    && self
                        .session_can
                        .as_ref()
                        .is_some_and(|can| can.converse.allowed)
            }
        }
    }

    /// Returns the selected scope, even if it is now read-only. Without a selection,
    /// uses the active project if writable, then the first writable project, then
    /// the instance (`None`).
    pub fn default_new_conversation_scope(&self) -> Option<String> {
        if let Some(chosen) = &self.conversation_ui.selected_scope {
            return chosen.clone();
        }
        if let Some(active) = self.route.active_project()
            && self.can_converse(Some(active))
        {
            return Some(active.to_owned());
        }
        self.conversation_projects()
            .next()
            .map(|p| p.project_id().into_owned())
    }

    /// Use the inbox estimate until the first server count arrives.
    pub fn unread_conversations_count(&self) -> usize {
        if let Some(count) = self.conversation_ui.unread {
            return count;
        }
        self.conversations
            .iter()
            .filter(|c| c.unread == Some(true))
            .count()
    }

    // -----------------------------------------------------------------------
    // Backend event reducers for Conversations
    // -----------------------------------------------------------------------

    pub(super) fn on_conversation_status_loaded(&mut self, status: ConversationStatusView) {
        self.conversation_status = Some(status);
        if !self.shows_conversations() {
            self.conversation_panel.open = false;
            if self.route == Route::Conversations {
                self.route = Route::Overview;
                self.close_duplicate_tab();
                self.send(AppCommand::EnterOverview);
            }
        }
    }

    pub(super) fn on_conversation_load_failed(&mut self, id: String, error: ReadError) {
        if self.conversation_ui.selected_conversation_id.as_deref() == Some(id.as_str()) {
            self.conversation_ui.thread_error = Some((id, error));
        }
    }

    /// Returns the failure to show instead of the conversation: one that is gone, or one that
    /// never loaded.
    pub fn conversation_error(&self, id: &str) -> Option<&ReadError> {
        let (failed, error) = self.conversation_ui.thread_error.as_ref()?;
        let loaded = self
            .active_conversation
            .as_ref()
            .is_some_and(|active| active.conversation.id == id);
        (failed == id && (matches!(error, ReadError::NotFound) || !loaded)).then_some(error)
    }

    pub(super) fn on_conversation_loaded(&mut self, conv: ConversationView) {
        let cid = conv.conversation.id.clone();

        self.conversation_ui
            .thread_error
            .take_if(|(failed, _)| *failed == cid);
        self.conversation_ui.reconcile_post(&conv);
        self.settle_place(&conv);

        for req in &conv.requests {
            if !req.is_waiting() {
                self.conversation_ui.answering_requests.remove(&req.id);
                self.conversation_ui.request_errors.remove(&req.id);
            }
        }
        for turn in &conv.turns {
            if !turn.is_active() {
                self.conversation_ui.canceling_turns.remove(&turn.id);
                self.conversation_ui.cancel_errors.remove(&turn.id);
                if self.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn.id.as_str()) {
                    self.conversation_ui.confirm_cancel_turn = None;
                }
            }
        }

        // Guard active thread state against stale cross-conversation responses.
        if self.conversation_ui.selected_conversation_id.as_deref() == Some(cid.as_str()) {
            let same_conv = self
                .active_conversation
                .as_ref()
                .is_some_and(|existing| existing.conversation.id == cid);
            let prev_msg_count = self
                .active_conversation
                .as_ref()
                .filter(|existing| existing.conversation.id == cid)
                .map_or(0, |existing| existing.messages.len());
            let prev_req_count = self
                .active_conversation
                .as_ref()
                .filter(|existing| existing.conversation.id == cid)
                .map_or(0, |existing| existing.requests.len());

            if same_conv {
                let delta = conv
                    .messages
                    .len()
                    .saturating_sub(prev_msg_count)
                    .saturating_add(conv.requests.len().saturating_sub(prev_req_count));
                if delta > 0 && !self.conversation_ui.at_bottom {
                    self.conversation_ui.unread_updates =
                        self.conversation_ui.unread_updates.saturating_add(delta);
                }
            } else {
                self.conversation_ui.at_bottom = true;
                self.conversation_ui.unread_updates = 0;
                self.conversation_ui.confirm_cancel_turn = None;
            }

            self.conversation_events.retain(|k, _| k == &cid);
            self.preload_conversation_references(&conv);
            self.active_conversation = Some(conv.clone());
            self.maybe_mark_conversation_read(&conv);
        }
    }

    pub(super) fn on_conversation_created(
        &mut self,
        conversation: ConversationView,
        origin: ConversationCreateOrigin,
    ) {
        let cid = conversation.conversation.id.clone();
        if matches!(
            origin,
            ConversationCreateOrigin::Page | ConversationCreateOrigin::Panel
        ) {
            self.conversation_ui.new_files = Default::default();
            self.forget_new_place();
        }
        match origin {
            ConversationCreateOrigin::TaskReview(request) => {
                self.review_started(request, &conversation);
            }
            ConversationCreateOrigin::RunDrawer => {
                if let Some(drawer) = self.sending_drawer() {
                    drawer.steer_sending = false;
                    drawer.steer_input = TextEdit::default();
                    drawer.steer_files = Default::default();
                    drawer.action_error = None;
                }
                self.close_run_drawer();
                if self.guard_leave(&Destination::conversation(&cid)) {
                    // The conversation opens once the operator discards the edits of the page.
                    return;
                }
                if self.route != Route::Conversations {
                    // The page that the drawer was over keeps its tab, as when a link on it opens a page.
                    self.keep_tab_on_screen();
                    self.show_page(Route::Conversations, OpenIn::Temporary);
                }
                self.creating_conversation = false;
                self.activate_created_conversation(conversation, &cid);
            }
            ConversationCreateOrigin::Panel => {
                self.conversation_ui.creating_pending = None;
                self.conversation_ui.last_new_draft.clear();
                self.conversation_ui.new_error = None;
                // Only open the new thread inside the slide-over panel if it is still open;
                // never hijack `self.route` to `Route::Conversations`.
                if self.conversation_panel.open {
                    self.activate_created_conversation(conversation, &cid);
                    self.conversation_panel.view = ConversationPanelView::Thread(cid);
                } else if self.route == Route::Conversations && self.creating_conversation {
                    // The composer moved from the panel to the page while the message was on its way.
                    self.creating_conversation = false;
                    self.activate_created_conversation(conversation, &cid);
                }
            }
            ConversationCreateOrigin::Page => {
                self.conversation_ui.creating_pending = None;
                self.conversation_ui.last_new_draft.clear();
                self.conversation_ui.new_error = None;
                self.creating_conversation = false;
                if self.route == Route::Conversations {
                    self.activate_created_conversation(conversation, &cid);
                } else {
                    self.conversation_ui.page_conversation = Some(cid);
                }
            }
        }
    }

    fn activate_created_conversation(&mut self, conversation: ConversationView, cid: &str) {
        self.save_active_composer_draft();
        self.conversation_ui.usage_open = None;
        self.conversation_ui.previews.clear();
        self.conversation_ui.selected_conversation_id = Some(cid.to_owned());
        self.conversation_ui.at_bottom = true;
        self.conversation_ui.unread_updates = 0;
        self.conversation_ui.send_errors.remove(cid);
        self.conversation_ui.confirm_cancel_turn = None;
        self.composer_input = TextEdit::default();
        self.conversation_events.retain(|k, _| k == cid);
        self.preload_conversation_references(&conversation);
        self.active_conversation = Some(conversation.clone());
        self.maybe_mark_conversation_read(&conversation);
    }

    pub(super) fn on_conversation_start_failed(&mut self, message: String, not_ready: bool) {
        self.conversation_ui.creating_pending = None;
        let restored = std::mem::take(&mut self.conversation_ui.last_new_draft);
        if self.new_conversation_input.text.trim().is_empty() && !restored.is_empty() {
            self.new_conversation_input = TextEdit::new(restored);
        }
        let title = if not_ready {
            "Message not sent".to_owned()
        } else {
            "Could not start conversation".to_owned()
        };
        self.conversation_ui.new_error = Some((title, message));
    }

    pub(super) fn on_conversation_message_posted(
        &mut self,
        conversation_id: String,
        sequence: u64,
    ) {
        self.conversation_ui.reply_files.remove(&conversation_id);
        if let Some(message) = self
            .conversation_ui
            .posting_pending
            .remove(&conversation_id)
        {
            self.conversation_ui
                .posted_messages
                .entry(conversation_id.clone())
                .or_default()
                .push((sequence, message));
        }
        // A stream notice can deliver the new message before the POST response.
        if let Some(conv) = &self.active_conversation {
            self.conversation_ui.reconcile_post(conv);
        }
        self.conversation_ui
            .last_post_draft
            .remove(&conversation_id);
        self.conversation_ui.send_errors.remove(&conversation_id);
    }

    pub(super) fn on_conversation_post_failed(&mut self, conversation_id: String, message: String) {
        self.conversation_ui
            .posting_pending
            .remove(&conversation_id);
        if let Some(restored) = self
            .conversation_ui
            .last_post_draft
            .remove(&conversation_id)
        {
            let is_active = self.conversation_ui.selected_conversation_id.as_deref()
                == Some(conversation_id.as_str());
            if is_active {
                if self.composer_input.text.trim().is_empty() {
                    self.composer_input = TextEdit::new(restored);
                }
            } else {
                let saved = self
                    .conversation_ui
                    .composer_drafts
                    .entry(conversation_id.clone())
                    .or_default();
                if saved.trim().is_empty() {
                    *saved = restored;
                }
            }
        }
        self.conversation_ui
            .send_errors
            .insert(conversation_id, ("Message not sent".to_owned(), message));
    }

    pub(super) fn on_permission_answer_failed(&mut self, request_id: String, message: String) {
        self.conversation_ui.answering_requests.remove(&request_id);
        self.conversation_ui
            .request_errors
            .insert(request_id, message);
    }

    pub(super) fn on_conversation_turn_cancel_failed(&mut self, turn_id: String, message: String) {
        self.conversation_ui.canceling_turns.remove(&turn_id);
        if self.conversation_ui.confirm_cancel_turn.as_deref() == Some(turn_id.as_str()) {
            self.conversation_ui.confirm_cancel_turn = None;
        }
        self.conversation_ui.cancel_errors.insert(turn_id, message);
    }

    pub(super) fn on_conversation_events_loaded(
        &mut self,
        conversation_id: String,
        events: Vec<ConversationEventEntry>,
    ) {
        let selected_matches = self.conversation_ui.selected_conversation_id.as_deref()
            == Some(conversation_id.as_str());
        let active_matches = self
            .active_conversation
            .as_ref()
            .is_some_and(|c| c.conversation.id == conversation_id);
        if selected_matches && active_matches {
            let list = self
                .conversation_events
                .entry(conversation_id.clone())
                .or_default();
            let mut added_visible = 0usize;
            for ev in events {
                if !list.iter().any(|existing| existing.sequence == ev.sequence) {
                    if !matches!(ev.parsed_event(), TurnEventPayload::Other) {
                        added_visible = added_visible.saturating_add(1);
                    }
                    list.push(ev);
                }
            }
            list.sort_by_key(|ev| ev.sequence);
            if added_visible > 0 && !self.conversation_ui.at_bottom {
                self.conversation_ui.unread_updates = self
                    .conversation_ui
                    .unread_updates
                    .saturating_add(added_visible);
            }
            if let Some(active) = self.active_conversation.clone() {
                self.maybe_mark_conversation_read(&active);
            }
        }
    }
}
