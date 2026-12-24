//! Run detail state, `RunDrawerState`, `ReaderDocument` caching, and transcript merge reducer.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use rune::TextEdit;
use rune_kit::SelectState;
use usine_rune_core::api::types::{
    AttemptOutcomeView, ConfigurationCapabilitiesView, EarlierTranscriptCursor,
    OutOfMemoryKillsView, RunDetailView, RunGitHubChangesView, TranscriptEventView,
};
use usine_rune_core::transcript::{ReaderDocument, build_reader_document};

use super::AppState;

const MAX_TRANSCRIPT_EVENTS: usize = 1500;

fn cap_transcript(
    merged: &mut Vec<TranscriptEventView>,
    merged_earlier: &mut Vec<EarlierTranscriptCursor>,
) {
    // Cap automatic live-tail appends, but never slice active tail events when the
    // operator explicitly paginates earlier history (which would desync run_last_seq).
    let mut evicted_max_by_attempt: HashMap<String, u64> = HashMap::new();
    if merged.len() > MAX_TRANSCRIPT_EVENTS {
        let drop_count = merged.len() - MAX_TRANSCRIPT_EVENTS;
        for ev in merged.drain(..drop_count) {
            let slot = evicted_max_by_attempt
                .entry(ev.attempt_id)
                .or_insert(ev.sequence);
            *slot = (*slot).max(ev.sequence);
        }
    }

    // Record or advance earlier_transcript cursors for any attempts trimmed by
    // MAX_TRANSCRIPT_EVENTS so "Load earlier transcript" never disappears mid-run.
    for (aid, max_evicted) in evicted_max_by_attempt {
        let before = merged
            .iter()
            .filter(|ev| ev.attempt_id == aid)
            .map(|ev| ev.sequence)
            .min()
            .unwrap_or_else(|| max_evicted.saturating_add(1));
        if let Some(cursor) = merged_earlier.iter_mut().find(|c| c.attempt_id == aid) {
            cursor.before = before;
        } else {
            merged_earlier.push(EarlierTranscriptCursor {
                attempt_id: aid,
                before,
            });
        }
    }
}

impl RunState {
    fn follows_latest(&self, latest: Option<&str>) -> bool {
        self.following_latest_attempt
            && (!self.reader.restoring() || self.selected_attempt.as_deref() == latest)
    }

    /// Closes what is open over the page.
    pub(super) fn close_popovers(&mut self) {
        self.confirm_cancel = false;
        self.usage_open = false;
        self.actions_more_open = false;
        self.resume_popover_session = None;
    }

    pub(super) fn cap_transcript(&mut self) {
        if let Some(d) = self.detail.as_mut()
            && d.transcript.len() > MAX_TRANSCRIPT_EVENTS
        {
            cap_transcript(&mut d.transcript, &mut d.earlier_transcript);
            self.detail_revision = self.detail_revision.wrapping_add(1);
            self.cached_document.get_mut().take();
        }
    }

    pub(super) fn merge_inactive_tail(&mut self, mut detail: RunDetailView) {
        if let Some(previous) = self.detail.take() {
            detail.earlier_transcript = previous.earlier_transcript;
            detail.transcript.extend(previous.transcript);
            detail
                .transcript
                .sort_by(|a, b| (a.sequence, &a.attempt_id).cmp(&(b.sequence, &b.attempt_id)));
            detail
                .transcript
                .dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);
            self.detail = Some(detail);
            self.detail_revision = self.detail_revision.wrapping_add(1);
            self.cached_document.get_mut().take();
            self.cap_transcript();
        }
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
    pub agent: String,
    pub agent_select: SelectState,
    pub submitting: bool,
    pub error: Option<String>,
}

/// State for the non-modal floating `RunDrawer` pinned over the right side of the workspace.
#[derive(Clone, Debug)]
pub struct RunDrawerState {
    pub run_id: String,
    /// The project that the control named, for use until the run's details arrive.
    pub project: Option<String>,
    pub tab: RunDrawerTab,
    pub editing: Option<RunEditFormState>,
    pub confirm_cancel: bool,
    pub usage_open: bool,
    pub actions_more_open: bool,
    pub raw_trigger_open: bool,
    pub pending_action: Option<String>,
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
            confirm_cancel: false,
            usage_open: false,
            actions_more_open: false,
            raw_trigger_open: false,
            pending_action: None,
            action_error: None,
            cycle_blocked: false,
            steer_input: TextEdit::default(),
            steer_files: Default::default(),
            steer_sending: false,
            at_bottom: true,
            unread_count: 0,
        }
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
    pub composer_sending: bool,
    pub composer_error: Option<String>,
    pub resume_popover_session: Option<String>,
    pub reader: super::reader::Reader,
    pub unread_through: Option<u64>,
    pub read_through: Option<u64>,
    pub at_bottom: bool,
    pub unread_count: usize,
    pub loading: bool,
    pub editing: Option<RunEditFormState>,
    pub confirm_cancel: bool,
    pub usage_open: bool,
    pub actions_more_open: bool,
    pub pending_action: Option<String>,
    pub action_error: Option<String>,
    pub cycle_blocked: bool,
}

impl RunState {
    pub fn loading() -> Self {
        Self {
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
            composer_error: None,
            resume_popover_session: None,
            reader: Default::default(),
            unread_through: None,
            read_through: None,
            at_bottom: true,
            unread_count: 0,
            loading: true,
            editing: None,
            confirm_cancel: false,
            usage_open: false,
            actions_more_open: false,
            pending_action: None,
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
        Self {
            detail: Some(detail),
            selected_attempt,
            following_latest_attempt: true,
            selection,
            read_through,
            at_bottom: true,
            unread_count: 0,
            loading: false,
            ..Self::loading()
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
    /// Starts a new run like `run_id`. The new run opens in `project`, the project of the control.
    pub fn run_again_unchanged(
        &self,
        run_id: &str,
        project: Option<&str>,
        item_key: Option<String>,
    ) {
        let loaded = self
            .active_run
            .as_ref()
            .and_then(|state| state.detail.as_ref())
            .filter(|detail| detail.run.id == run_id)
            .map(|detail| usine_rune_core::api::types::EditAndRetryRequest {
                task: detail.run.task.clone(),
                agent: detail.run.agent.clone(),
            });
        self.send(usine_rune_core::commands::AppCommand::RunAgainUnchanged {
            run_id: run_id.to_owned(),
            loaded,
            item_key,
            project: project.map(str::to_owned),
            open_on_claim: true,
        });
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

    pub(super) fn apply_run_loaded(
        &mut self,
        detail: RunDetailView,
        append_tail: bool,
        prepend_earlier: bool,
        earlier_attempt_id: Option<String>,
    ) {
        let latest_attempt = detail.run.attempts.last().map(|a| a.id.clone());
        let same_run = self
            .active_run
            .as_ref()
            .and_then(|r| r.detail.as_ref())
            .is_some_and(|d| d.run.id == detail.run.id);
        if same_run && (append_tail || prepend_earlier) {
            let mut appended_delta = 0usize;
            let run_id = detail.run.id.clone();
            if let Some(run_state) = self.active_run.as_mut()
                && let Some(existing) = run_state.detail.as_mut()
            {
                if append_tail {
                    let existing_keys: HashSet<(u64, &str)> = existing
                        .transcript
                        .iter()
                        .map(|ev| (ev.sequence, ev.attempt_id.as_str()))
                        .collect();
                    appended_delta = detail
                        .transcript
                        .iter()
                        .filter(|ev| {
                            is_visible_transcript_event(ev)
                                && !existing_keys.contains(&(ev.sequence, ev.attempt_id.as_str()))
                        })
                        .count();
                }

                let mut merged = if prepend_earlier {
                    let mut combined = detail.transcript.clone();
                    combined.extend(existing.transcript.iter().cloned());
                    combined
                } else {
                    let mut combined = existing.transcript.clone();
                    combined.extend(detail.transcript.iter().cloned());
                    combined
                };
                merged.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));
                merged.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);
                // Preserve existing earlier_transcript cursors on live tailing (`?after=` always
                // returns `[]`), and update only the requested attempt's cursor on `?before=`.
                let mut merged_earlier = if append_tail {
                    existing.earlier_transcript.clone()
                } else {
                    let mut cursors = existing.earlier_transcript.clone();
                    if let Some(aid) = earlier_attempt_id.as_deref() {
                        cursors.retain(|c| c.attempt_id != aid);
                        if let Some(updated) = detail
                            .earlier_transcript
                            .iter()
                            .find(|c| c.attempt_id == aid)
                        {
                            cursors.push(updated.clone());
                        }
                    } else {
                        cursors = detail.earlier_transcript.clone();
                    }
                    cursors
                };

                // Keep explicitly loaded history in place through a concurrent tail refresh.
                if !prepend_earlier
                    && !run_state.reader.restoring()
                    && (run_state.at_bottom || existing.transcript.len() <= MAX_TRANSCRIPT_EVENTS)
                {
                    cap_transcript(&mut merged, &mut merged_earlier);
                }
                if prepend_earlier {
                    // Loading earlier history must never regress live run or session_state snapshots.
                    existing.transcript = merged;
                    existing.earlier_transcript = merged_earlier;
                } else {
                    let prev_max = existing
                        .transcript
                        .iter()
                        .map(|ev| ev.sequence)
                        .max()
                        .unwrap_or(0);
                    let next_max = merged.iter().map(|ev| ev.sequence).max().unwrap_or(0);
                    if appended_delta > 0 {
                        if run_state.at_bottom {
                            run_state.unread_count = 0;
                            run_state.unread_through = None;
                            run_state.read_through = Some(next_max);
                        } else {
                            run_state.unread_count =
                                run_state.unread_count.saturating_add(appended_delta);
                            if next_max > prev_max {
                                run_state.unread_through = Some(next_max);
                            }
                        }
                    }
                    *existing = RunDetailView {
                        transcript: merged,
                        earlier_transcript: merged_earlier,
                        ..detail
                    };
                    run_state.following_latest_attempt =
                        run_state.follows_latest(latest_attempt.as_deref());
                }

                // Auto-follow a newly started Attempt when the operator has not pinned an older one.
                if !prepend_earlier
                    && run_state.following_latest_attempt
                    && let Some(ref latest_id) = latest_attempt
                    && run_state.selected_attempt.as_deref() != Some(latest_id.as_str())
                {
                    run_state.selected_attempt = Some(latest_id.clone());
                    if !matches!(
                        run_state.selection,
                        Some(OutlineSelection::Task | OutlineSelection::Event)
                    ) {
                        run_state.selection = Some(OutlineSelection::Attempt {
                            attempt_id: latest_id.clone(),
                            anchor: None,
                        });
                    }
                    run_state.at_bottom = true;
                    run_state.unread_count = 0;
                } else if run_state.selected_attempt.is_none() {
                    run_state.selected_attempt = latest_attempt.clone();
                }

                if run_state.selection.is_none()
                    && let Some(aid) = run_state.selected_attempt.clone()
                {
                    run_state.selection = Some(OutlineSelection::Attempt {
                        attempt_id: aid,
                        anchor: None,
                    });
                }
                run_state.detail_revision = run_state.detail_revision.wrapping_add(1);
                run_state.loading = false;
            }
            if append_tail
                && appended_delta > 0
                && let Some(drawer) = self.run_drawer.as_mut()
                && drawer.run_id == run_id
            {
                if drawer.at_bottom {
                    drawer.unread_count = 0;
                } else {
                    drawer.unread_count = drawer.unread_count.saturating_add(appended_delta);
                }
            }
            if prepend_earlier
                && let Some(attempt) = earlier_attempt_id.as_deref()
                && self
                    .active_run
                    .as_ref()
                    .is_some_and(|run| run.reader.waiting_for(attempt))
            {
                self.resume_restore();
            }
            self.rebuild_active_run_document_cache();
            return;
        }
        let prev = self.active_run.as_ref().filter(|_| same_run);
        let prev_github_changes = prev.and_then(|r| r.github_changes.clone());
        let prev_github_changes_error = prev.and_then(|r| r.github_changes_error.clone());
        let next_detail_revision = prev.map_or(0, |r| r.detail_revision).wrapping_add(1);
        let prev_tools = prev.map(|r| r.expanded_tools.clone()).unwrap_or_default();
        let prev_disclosures = prev.map(|r| r.disclosures.clone()).unwrap_or_default();
        let prev_opened_turns = prev.map(|r| r.opened_turns.clone()).unwrap_or_default();
        let prev_selected_error = prev.and_then(|r| r.selected_error.clone());
        let prev_raw_trigger = prev.is_some_and(|r| r.raw_trigger_open);
        let prev_steer = prev.map(|r| r.steer_input.clone()).unwrap_or_default();
        let prev_composer = prev.map(|r| r.composer_input.clone()).unwrap_or_default();
        let prev_composer_sending = prev.is_some_and(|r| r.composer_sending);
        let prev_composer_error = prev.and_then(|r| r.composer_error.clone());
        let prev_resume_popover = prev.and_then(|r| r.resume_popover_session.clone());
        let prev_editing = prev.and_then(|r| r.editing.clone());
        let prev_confirm = prev.is_some_and(|r| r.confirm_cancel);
        let prev_usage = prev.is_some_and(|r| r.usage_open);
        let prev_more = prev.is_some_and(|r| r.actions_more_open);
        let prev_pending = prev.and_then(|r| r.pending_action.clone());
        let prev_error = prev.and_then(|r| r.action_error.clone());
        let prev_blocked = prev.is_some_and(|r| r.cycle_blocked);
        let prev_return_to = prev.and_then(|r| r.return_to_attempt.clone());
        let restoring = prev.is_some_and(|r| r.reader.restoring());
        let prev_following = prev.is_none_or(|r| r.follows_latest(latest_attempt.as_deref()));
        let prev_at_bottom = prev.is_none_or(|r| r.at_bottom);
        let prev_unread_count = prev.map_or(0, |r| r.unread_count);
        let reload_delta = prev
            .and_then(|r| r.detail.as_ref())
            .map(|old_detail| {
                let old_keys: HashSet<(u64, &str)> = old_detail
                    .transcript
                    .iter()
                    .map(|ev| (ev.sequence, ev.attempt_id.as_str()))
                    .collect();
                detail
                    .transcript
                    .iter()
                    .filter(|ev| {
                        is_visible_transcript_event(ev)
                            && !old_keys.contains(&(ev.sequence, ev.attempt_id.as_str()))
                    })
                    .count()
            })
            .unwrap_or(0);
        let max_seq = detail.transcript.iter().map(|ev| ev.sequence).max();
        let next_unread_count = if prev_at_bottom {
            0
        } else {
            prev_unread_count.saturating_add(reload_delta)
        };
        let prev_read_through = if prev_at_bottom {
            max_seq.or_else(|| prev.and_then(|r| r.read_through))
        } else {
            prev.and_then(|r| r.read_through).or(max_seq)
        };
        let prev_unread_through = if prev_at_bottom {
            None
        } else {
            match (
                prev.and_then(|r| r.unread_through),
                prev_read_through,
                max_seq,
            ) {
                (_, Some(read), Some(max)) if max > read => Some(max),
                (existing_unread, _, _) => existing_unread,
            }
        };
        let prev_selected_attempt = prev
            .and_then(|r| r.selected_attempt.clone())
            .filter(|id| detail.run.attempts.iter().any(|a| a.id == *id));
        let switched_to_new_attempt =
            prev_following && latest_attempt.is_some() && prev_selected_attempt != latest_attempt;
        let next_attempt = if prev_following {
            latest_attempt.clone().or(prev_selected_attempt)
        } else {
            prev_selected_attempt.or(latest_attempt.clone())
        };
        let next_selection = if switched_to_new_attempt {
            match prev.and_then(|r| r.selection.clone()) {
                Some(doc @ (OutlineSelection::Task | OutlineSelection::Event)) => Some(doc),
                _ => next_attempt.as_ref().map(|aid| OutlineSelection::Attempt {
                    attempt_id: aid.clone(),
                    anchor: None,
                }),
            }
        } else {
            prev.and_then(|r| r.selection.clone()).or_else(|| {
                next_attempt.as_ref().map(|aid| OutlineSelection::Attempt {
                    attempt_id: aid.clone(),
                    anchor: None,
                })
            })
        };
        let run_id = detail.run.id.clone();
        self.active_run = Some(RunState {
            preview: None,
            detail: Some(detail),
            github_changes: prev_github_changes,
            github_changes_error: prev_github_changes_error,
            detail_revision: next_detail_revision,
            cached_document: RefCell::new(None),
            selected_attempt: next_attempt,
            following_latest_attempt: prev_following,
            selection: next_selection,
            return_to_attempt: prev_return_to,
            expanded_tools: prev_tools,
            disclosures: prev_disclosures,
            opened_turns: prev_opened_turns,
            selected_error: prev_selected_error,
            raw_trigger_open: prev_raw_trigger,
            steer_input: prev_steer,
            composer_input: prev_composer,
            composer_sending: prev_composer_sending,
            composer_error: prev_composer_error,
            resume_popover_session: prev_resume_popover,
            reader: prev.map(|r| r.reader.clone()).unwrap_or_default(),
            unread_through: prev_unread_through,
            read_through: prev_read_through,
            at_bottom: if switched_to_new_attempt {
                true
            } else {
                prev_at_bottom
            },
            unread_count: if switched_to_new_attempt {
                0
            } else {
                next_unread_count
            },
            loading: false,
            editing: prev_editing,
            confirm_cancel: prev_confirm,
            usage_open: prev_usage,
            actions_more_open: prev_more,
            pending_action: prev_pending,
            action_error: prev_error,
            cycle_blocked: prev_blocked,
        });
        if !same_run {
            self.restore_reader();
        } else if restoring {
            self.resume_restore();
        } else if reload_delta > 0
            && let Some(drawer) = self.run_drawer.as_mut()
            && drawer.run_id == run_id
        {
            if drawer.at_bottom {
                drawer.unread_count = 0;
            } else {
                drawer.unread_count = drawer.unread_count.saturating_add(reload_delta);
            }
        }
        self.rebuild_active_run_document_cache();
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
