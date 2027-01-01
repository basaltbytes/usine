//! Run detail state, `RunDrawerState`, `ReaderDocument` caching, and which transcript events are visible.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rune::TextEdit;
use rune_kit::SelectState;
use usine_rune_core::api::types::{
    AttemptOutcomeView, ConfigurationCapabilitiesView, OutOfMemoryKillsView, RunDetailView,
    RunGitHubChangesView, TranscriptEventView,
};
use usine_rune_core::transcript::{ReaderDocument, build_reader_document};

mod again;
mod copied;
mod load;
mod subject;

use super::AppState;

pub use again::AskedFrom;
pub(super) use again::repeated_run;
pub(super) use copied::Copied;
pub(super) use load::RunRead;
pub(crate) use subject::Subject;

const MAX_TRANSCRIPT_EVENTS: usize = 1500;

/// The question whether to cancel a run, asked by its menu.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CancelQuestion {
    /// When the menu asked, on the clock of [`rune::Tx`].
    pub asked_at: f64,
}

impl CancelQuestion {
    /// How long a press doesn't confirm yet: it is the second one of a double click.
    pub(crate) const DOUBLE_CLICK: f64 = 0.5;

    pub fn now(tx: &rune::Tx) -> Self {
        Self {
            asked_at: tx.clock(),
        }
    }

    /// Whether a press answers the question.
    pub fn takes_answer(self, tx: &rune::Tx) -> bool {
        !tx.key_repeat() && tx.clock() - self.asked_at >= Self::DOUBLE_CLICK
    }
}

impl RunState {
    /// Whether the button of the message box waits for what the last press did.
    pub(crate) fn composer_busy(&self) -> bool {
        self.composer_sending || self.composer_settling
    }

    /// Closes what is open over the page.
    pub(super) fn close_popovers(&mut self) {
        self.confirm_cancel = None;
        self.usage_open = false;
        self.actions_more_open = false;
        self.resume_popover_session = None;
    }
}

/// Active selection inside the full-page `RunWorkspace` left outline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OutlineSelection {
    Task,
    Event,
    Attempt {
        attempt_id: String,
        anchor: Option<String>,
    },
    Session {
        attempt_id: String,
        session_key: String,
        anchor: Option<String>,
    },
}

pub use usine_rune_core::config::DisclosureState;

/// Which edit form intent is open on a Run (`Edit and retry` vs `Edit and run again`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunEditIntent {
    Retry,
    RunAgain,
}

/// Active tab inside the floating `RunDrawer`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunDrawerTab {
    Result,
    Transcript,
    Prompt,
    Trigger,
}

/// Inline form state for `Edit and retry` / `Edit and run again` shared by `RunDrawer` & `RunDetail`.
#[derive(Clone, Debug)]
pub struct RunEditFormState {
    pub intent: RunEditIntent,
    pub task_edit: TextEdit,
    /// The stored prompt that the form started with.
    pub stored_task: String,
    pub agent: String,
    pub agent_select: SelectState,
    pub submitting: bool,
    pub error: Option<String>,
}

impl RunEditFormState {
    /// `task` is empty until the server sends it.
    pub fn new(intent: RunEditIntent, task: &str, agent: &str) -> Self {
        Self {
            intent,
            task_edit: TextEdit::new(task.to_owned()),
            stored_task: task.to_owned(),
            agent: agent.to_owned(),
            agent_select: SelectState::default(),
            submitting: false,
            error: None,
        }
    }

    pub fn fill(&mut self, task: String) {
        self.stored_task.clone_from(&task);
        self.task_edit = TextEdit::new(task);
    }

    pub(super) fn has_unsent_text(&self) -> bool {
        self.unsent_text().is_some()
    }

    /// The prompt, once it differs from the stored one.
    pub(super) fn unsent_text(&self) -> Option<&str> {
        let text = &self.task_edit.text;
        (*text != self.stored_task).then_some(text)
    }
}

/// State for the non-modal floating `RunDrawer` pinned over the right side of the workspace.
#[derive(Clone, Debug)]
pub struct RunDrawerState {
    pub run_id: String,
    /// The project that the control named, for use until the run's details arrive.
    pub project: Option<String>,
    pub tab: RunDrawerTab,
    pub editing: Option<RunEditFormState>,
    pub confirm_cancel: Option<CancelQuestion>,
    pub usage_open: bool,
    pub actions_more_open: bool,
    pub raw_trigger_open: bool,
    pub action_error: Option<String>,
    pub cycle_blocked: bool,
    pub steer_input: TextEdit,
    pub steer_files: super::DraftFiles,
    pub steer_sending: bool,
    pub at_bottom: bool,
    pub unread_count: usize,
}

impl RunDrawerState {
    pub fn new(run_id: String, project: Option<String>) -> Self {
        Self {
            run_id,
            project,
            tab: RunDrawerTab::Result,
            editing: None,
            confirm_cancel: None,
            usage_open: false,
            actions_more_open: false,
            raw_trigger_open: false,
            action_error: None,
            cycle_blocked: false,
            steer_input: TextEdit::default(),
            steer_files: Default::default(),
            steer_sending: false,
            at_bottom: true,
            unread_count: 0,
        }
    }

    pub(super) fn has_unsent_text(&self) -> bool {
        let form = self.editing.as_ref();
        self.steer_files.can_send(&self.steer_input.text)
            || self.steer_files.reading.is_some()
            || form.is_some_and(RunEditFormState::has_unsent_text)
    }

    /// The drawer that opens again with the text of this one.
    pub(super) fn reopened(self) -> Self {
        Self {
            editing: self.editing,
            action_error: self.action_error,
            steer_input: self.steer_input,
            steer_files: self.steer_files,
            steer_sending: self.steer_sending,
            ..Self::new(self.run_id, self.project)
        }
    }
}

impl AppState {
    pub(super) fn on_conversation_create_failed(&mut self, error: String) {
        if let Some(drawer) = self.sending_drawer() {
            drawer.steer_sending = false;
            drawer.action_error = Some(error);
        }
    }

    /// Ends the wait for the answer to a message from the drawer of a run, which was lost with the
    /// connection. The message stays in its drawer, because nobody knows whether it arrived.
    pub(super) fn interrupt_run_message(&mut self) {
        let Some(drawer) = self.sending_drawer() else {
            return;
        };
        let run = &drawer.run_id;
        tracing::warn!(%run, "The connection was lost before a message to the supervisor had an answer");
        let notice = format!(
            "Couldn't confirm that your message about run {run} was sent. Look for it in \
             Conversations before you send it again."
        );
        drawer.steer_sending = false;
        drawer.action_error = Some(notice.clone());
        // The drawer can be closed.
        self.push_toast(notice, true);
    }
}

/// Per-attempt state snapshot captured in [`ReaderDocumentCacheKey`] so direct test mutations
/// and backend transitions always invalidate the cached [`ReaderDocument`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttemptCacheFingerprint {
    pub id: String,
    pub number: u64,
    pub ended_at: Option<String>,
    pub outcome: Option<AttemptOutcomeView>,
    pub salvage: Option<serde_json::Value>,
    pub reattached_at: Option<String>,
    pub reattached_line: Option<String>,
    pub out_of_memory: Option<OutOfMemoryKillsView>,
    pub operator_intervened: bool,
}

/// Fingerprint invalidating the cached [`ReaderDocument`] on [`RunState`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReaderDocumentCacheKey {
    pub detail_revision: u64,
    pub capabilities_revision: u64,
    pub run_id: String,
    pub transcript_len: usize,
    pub first_seq: Option<u64>,
    pub last_seq: Option<u64>,
    pub session_state: Vec<(String, u64)>,
    pub github_changes: Option<RunGitHubChangesView>,
    pub run_status: String,
    pub attempts: Vec<AttemptCacheFingerprint>,
    pub earlier_transcript: Vec<(String, u64)>,
    pub harness_labels: Vec<(String, String)>,
}

impl ReaderDocumentCacheKey {
    /// Computes the cache key for `(detail, github_changes, capabilities)` along with monotonic
    /// reducer revisions.
    pub fn for_run(
        detail: &RunDetailView,
        github_changes: Option<&RunGitHubChangesView>,
        capabilities: &ConfigurationCapabilitiesView,
        detail_revision: u64,
        capabilities_revision: u64,
    ) -> Self {
        Self {
            detail_revision,
            capabilities_revision,
            run_id: detail.run.id.clone(),
            transcript_len: detail.transcript.len(),
            first_seq: detail.transcript.first().map(|ev| ev.sequence),
            last_seq: detail.transcript.last().map(|ev| ev.sequence),
            session_state: detail
                .session_state
                .iter()
                .map(|ev| (ev.attempt_id.clone(), ev.sequence))
                .collect(),
            github_changes: github_changes.cloned(),
            run_status: format!(
                "{}:{}",
                detail.run.state.as_str(),
                detail.run.state.label_text()
            ),
            attempts: detail
                .run
                .attempts
                .iter()
                .map(|a| AttemptCacheFingerprint {
                    id: a.id.clone(),
                    number: a.number,
                    ended_at: a.ended_at.clone(),
                    outcome: a.outcome.clone(),
                    salvage: a.salvage.clone(),
                    reattached_at: a.reattached_at.clone(),
                    reattached_line: a.reattached_line.clone(),
                    out_of_memory: a.out_of_memory.clone(),
                    operator_intervened: a.operator_intervened,
                })
                .collect(),
            earlier_transcript: detail
                .earlier_transcript
                .iter()
                .map(|c| (c.attempt_id.clone(), c.before))
                .collect(),
            harness_labels: capabilities
                .harness_details
                .iter()
                .map(|h| (h.id.clone(), h.label.clone()))
                .collect(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct RunState {
    pub id: String,
    pub preview: Option<String>,
    pub detail: Option<RunDetailView>,
    pub github_changes: Option<RunGitHubChangesView>,
    pub github_changes_error: Option<String>,
    pub detail_revision: u64,
    pub cached_document: RefCell<Option<(ReaderDocumentCacheKey, Arc<ReaderDocument>)>>,
    pub selected_attempt: Option<String>,
    pub following_latest_attempt: bool,
    pub selection: Option<OutlineSelection>,
    pub return_to_attempt: Option<String>,
    pub expanded_tools: HashSet<String>,
    pub disclosures: HashMap<String, DisclosureState>,
    pub opened_turns: HashSet<String>,
    pub selected_error: Option<String>,
    pub raw_trigger_open: bool,
    pub steer_input: TextEdit,
    pub composer_input: TextEdit,
    /// A request of the message box has no answer yet.
    pub composer_sending: bool,
    /// The server took a request of the message box, and the run wasn't read since.
    pub composer_settling: bool,
    /// When the operator last used the button of the message box, on the clock of [`rune::Tx`].
    pub composer_used_at: Option<f64>,
    pub composer_error: Option<String>,
    pub resume_popover_session: Option<String>,
    pub reader: super::reader::Reader,
    pub unread_through: Option<u64>,
    pub read_through: Option<u64>,
    pub at_bottom: bool,
    pub unread_count: usize,
    pub loading: bool,
    pub editing: Option<RunEditFormState>,
    /// The drawer of the run, while it is closed and has text that wasn't sent.
    pub closed_drawer: Option<Box<RunDrawerState>>,
    pub confirm_cancel: Option<CancelQuestion>,
    pub usage_open: bool,
    pub actions_more_open: bool,
    pub action_error: Option<String>,
    pub cycle_blocked: bool,
}

impl RunState {
    /// Whether the page or the drawer has text of the operator that wasn't sent.
    pub(super) fn has_unsent_text(&self) -> bool {
        let form = self.editing.as_ref();
        let drawer = self.closed_drawer.as_ref();
        !self.composer_input.text.trim().is_empty()
            || form.is_some_and(RunEditFormState::has_unsent_text)
            || drawer.is_some_and(|drawer| drawer.has_unsent_text())
    }

    /// The run `id`, before its detail arrives.
    pub fn loading(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            preview: None,
            detail: None,
            github_changes: None,
            github_changes_error: None,
            detail_revision: 0,
            cached_document: RefCell::new(None),
            selected_attempt: None,
            following_latest_attempt: true,
            selection: None,
            return_to_attempt: None,
            expanded_tools: HashSet::new(),
            disclosures: HashMap::new(),
            opened_turns: HashSet::new(),
            selected_error: None,
            raw_trigger_open: false,
            steer_input: TextEdit::default(),
            composer_input: TextEdit::default(),
            composer_sending: false,
            composer_settling: false,
            composer_used_at: None,
            composer_error: None,
            resume_popover_session: None,
            reader: Default::default(),
            unread_through: None,
            read_through: None,
            at_bottom: true,
            unread_count: 0,
            loading: true,
            editing: None,
            closed_drawer: None,
            confirm_cancel: None,
            usage_open: false,
            actions_more_open: false,
            action_error: None,
            cycle_blocked: false,
        }
    }

    pub fn from_detail(detail: RunDetailView) -> Self {
        let selected_attempt = detail.run.attempts.last().map(|a| a.id.clone());
        let selection = selected_attempt
            .as_ref()
            .map(|attempt_id| OutlineSelection::Attempt {
                attempt_id: attempt_id.clone(),
                anchor: None,
            });
        let read_through = detail.transcript.iter().map(|ev| ev.sequence).max();
        let id = detail.run.id.clone();
        Self {
            detail: Some(detail),
            selected_attempt,
            following_latest_attempt: true,
            selection,
            read_through,
            at_bottom: true,
            unread_count: 0,
            loading: false,
            ..Self::loading(id)
        }
    }

    /// Returns the cached [`ReaderDocument`] when its key matches, or builds and caches it in place.
    pub fn cached_or_build_document(
        &self,
        detail: &RunDetailView,
        capabilities: &ConfigurationCapabilitiesView,
        capabilities_revision: u64,
    ) -> Arc<ReaderDocument> {
        let key = ReaderDocumentCacheKey::for_run(
            detail,
            self.github_changes.as_ref(),
            capabilities,
            self.detail_revision,
            capabilities_revision,
        );
        if let Some((cached_key, doc)) = self.cached_document.borrow().as_ref()
            && *cached_key == key
        {
            return Arc::clone(doc);
        }
        let label_fn = |id: &str| {
            capabilities
                .harness(id)
                .map(|h| h.label.as_str())
                .filter(|label| !label.is_empty())
                .unwrap_or(id)
                .to_owned()
        };
        let built = Arc::new(build_reader_document(
            detail,
            self.github_changes.as_ref(),
            &label_fn,
        ));
        *self.cached_document.borrow_mut() = Some((key, Arc::clone(&built)));
        built
    }
}

impl AppState {
    /// Starts a new run like `run_id`, unless that run is busy. The new run opens in `project`, the
    /// project of the control. `item_key` names the item whose card or row shows the progress.
    pub fn run_again_unchanged(
        &mut self,
        run_id: &str,
        project: Option<&str>,
        item_key: Option<String>,
    ) {
        if self.run_busy(run_id) {
            tracing::info!(run_id, "Sent no action: the run is busy");
            return;
        }
        let loaded = self
            .active_run
            .as_ref()
            .and_then(|state| state.detail.as_ref())
            .filter(|detail| detail.run.id == run_id)
            .map(|detail| usine_rune_core::api::types::EditAndRetryRequest {
                task: detail.run.task.clone(),
                agent: detail.run.agent.clone(),
            });
        let command = usine_rune_core::commands::AppCommand::RunAgainUnchanged {
            run_id: run_id.to_owned(),
            loaded,
            item_key,
            project: project.map(str::to_owned),
            open_on_claim: true,
        };
        self.send_attention_action(command, "Opening a run…");
        self.sync_presence();
    }

    /// Recomputes and stores the cached [`ReaderDocument`] on `self.active_run` when loaded.
    pub fn rebuild_active_run_document_cache(&mut self) {
        if let Some(rs) = self.active_run.as_ref()
            && let Some(detail) = rs.detail.as_ref()
        {
            let _ =
                rs.cached_or_build_document(detail, &self.capabilities, self.capabilities_revision);
        }
    }
}

/// Returns `true` when a raw transcript event produces visible transcript activity (excluding
/// background telemetry such as token updates, rate-limit polls, and read receipts).
pub(super) fn is_visible_transcript_event(ev: &TranscriptEventView) -> bool {
    match ev.payload_tag() {
        "SessionEvent" => matches!(
            ev.session_event_tag(),
            Some(
                "TextOutput"
                    | "ToolStarted"
                    | "ToolFinished"
                    | "BackgroundWorkUpdated"
                    | "ProviderRetrying"
                    | "ProviderRecovered"
                    | "SessionStarted"
                    | "SessionFinished"
                    | "SessionIdle"
                    | "SessionResumed"
            )
        ),
        "Started"
        | "Final"
        | "Failed"
        | "Cancel"
        | "Interrupted"
        | "Steer"
        | "OperatorMessage"
        | "Interrupt"
        | "Release"
        | "WorkerUnresponsive"
        | "WorkerResponsive"
        | "InterventionApplied"
        | "InterventionRejected" => true,
        _ => false,
    }
}
