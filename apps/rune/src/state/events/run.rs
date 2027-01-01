//! Backend event reducers for Runs, live interventions, and Run actions (`RunAgain`, `Retry`, etc.).

use rune::TextEdit;
use usine_rune_core::api::types::{RunAgainResult, RunDetailView, RunGitHubChangesView};
use usine_rune_core::commands::AttentionTarget;

use crate::state::AppState;
use crate::state::run::RunRead;

impl AppState {
    pub(super) fn on_run_github_changes_loaded(
        &mut self,
        run_id: String,
        result: Result<RunGitHubChangesView, String>,
    ) {
        let on_screen = self.active_run.as_ref().is_some_and(|run| run.id == run_id);
        let Some(run) = self.run_for_update(&run_id) else {
            return;
        };
        match result {
            Ok(changes) => {
                run.github_changes = Some(changes);
                run.github_changes_error = None;
            }
            Err(err) => run.github_changes_error = Some(err),
        }
        run.detail_revision = run.detail_revision.wrapping_add(1);
        if on_screen {
            self.rebuild_active_run_document_cache();
        }
    }

    pub(super) fn on_intervene_finished(
        &mut self,
        run_id: String,
        clear_draft: bool,
        error: Option<String>,
    ) {
        let open = self.active_run.as_ref().is_some_and(|run| run.id == run_id);
        if let Some(rs) = self.run_for_update(&run_id) {
            rs.composer_sending = false;
            rs.composer_settling = open && error.is_none();
            if clear_draft && error.is_none() {
                rs.composer_input = TextEdit::default();
            }
            rs.composer_error.clone_from(&error);
        }
        // The box of an open run shows the error itself.
        if let Some(error) = error.filter(|_| !open) {
            self.push_toast(format!("Run action failed: {error}"), true);
        }
    }

    /// The button of the message box follows the session that was read now.
    pub(super) fn settle_composer(&mut self, run_id: &str) {
        if let Some(run) = self.run_for_update(run_id) {
            run.composer_settling = false;
        }
    }

    pub(super) fn on_earlier_transcript_failed(
        &mut self,
        run_id: &str,
        attempt_id: &str,
        before: u64,
        error: &str,
    ) {
        if let Some(run) = self.run_for_update(run_id) {
            run.reader.page_failed(attempt_id, before);
        }
        self.push_toast(format!("Load earlier transcript: {error}"), true);
    }

    pub(super) fn on_run_loaded(
        &mut self,
        detail: RunDetailView,
        append_tail: bool,
        prepend_earlier: bool,
        earlier_attempt_id: Option<String>,
    ) {
        let read = if append_tail {
            RunRead::Tail
        } else if prepend_earlier {
            RunRead::Earlier {
                attempt: earlier_attempt_id,
            }
        } else {
            RunRead::Full
        };
        self.settle_composer(&detail.run.id);
        self.on_run_read(detail, read);
    }

    /// Ends the submission of the form that sent the edited task of `run_id`. The form closes when
    /// the task was `saved`. Otherwise it keeps the draft and shows `error`. A form that sent
    /// nothing doesn't change, because the result is that of another action on the run.
    fn finish_run_edits(&mut self, run_id: &str, saved: bool, error: Option<&str>) {
        self.retain_run_edits(|run, form| {
            if run != run_id || !form.submitting {
                return true;
            }
            form.submitting = false;
            if let Some(error) = error {
                form.error = Some(error.to_owned());
            }
            !saved
        });
    }

    pub(super) fn on_run_action_finished(
        &mut self,
        run_id: String,
        label: String,
        error: Option<String>,
    ) {
        self.finish_need_action(AttentionTarget::Run(run_id.clone()), error.clone());
        self.board_ui.pending_run_actions.remove(&run_id);
        self.finish_run_edits(&run_id, error.is_none(), error.as_deref());
        if let Some(drawer) = self.run_drawer.as_mut()
            && drawer.run_id == run_id
        {
            drawer.confirm_cancel = None;
            drawer.action_error = error.clone();
        }
        if let Some(rs) = self.run_for_update(&run_id) {
            rs.confirm_cancel = None;
            rs.action_error = error.clone();
        }
        let asked = self.cancel_run_confirm.as_ref();
        if asked.is_some_and(|confirm| confirm.run_id == run_id) {
            self.cancel_run_confirm = None;
        }
        match error {
            Some(msg) => {
                self.board_ui.card_errors.insert(run_id, msg.clone());
                self.push_toast(format!("{label}: {msg}"), true);
            }
            None => {
                self.board_ui.card_errors.remove(&run_id);
                self.push_toast(label, false);
            }
        }
    }

    pub(super) fn on_run_again_finished(
        &mut self,
        item_key: Option<String>,
        run_id: String,
        project: Option<String>,
        result: Result<RunAgainResult, String>,
        open_on_claim: bool,
    ) {
        self.board_ui.pending_run_actions.remove(&run_id);
        let asked = self.board_ui.run_again_from.remove(&run_id);
        if let Some(ref ik) = item_key {
            self.board_ui.pending_run_actions.remove(ik);
        }
        let claimed = matches!(result, Ok(RunAgainResult::Claimed { .. }));
        self.finish_run_edits(&run_id, claimed, result.as_ref().err().map(String::as_str));
        match result {
            Ok(RunAgainResult::Claimed {
                run_id: new_run_id, ..
            }) => {
                if let Some(ref ik) = item_key {
                    self.board_ui.cycle_blocked_items.remove(ik);
                    self.board_ui.card_errors.remove(ik);
                }
                self.board_ui.card_errors.remove(&run_id);
                if let Some(drawer) = self.run_drawer.as_mut()
                    && drawer.run_id == run_id
                {
                    drawer.cycle_blocked = false;
                    drawer.action_error = None;
                }
                if let Some(rs) = self.run_for_update(&run_id) {
                    rs.cycle_blocked = false;
                    rs.action_error = None;
                }
                self.push_toast("Opened a new run".to_owned(), false);
                if open_on_claim {
                    self.open_claimed_run(asked.as_ref(), &run_id, new_run_id, project);
                }
            }
            Ok(RunAgainResult::CycleBlocked { .. }) => {
                if let Some(ik) = item_key {
                    self.board_ui.cycle_blocked_items.insert(ik);
                }
                if let Some(drawer) = self.run_drawer.as_mut()
                    && drawer.run_id == run_id
                {
                    drawer.cycle_blocked = true;
                }
                if let Some(rs) = self.run_for_update(&run_id) {
                    rs.cycle_blocked = true;
                }
                self.push_toast(
                    "No run opened: cycle budget used up. Reset it in Needs attention".to_owned(),
                    true,
                );
            }
            Err(msg) => {
                if let Some(ik) = item_key {
                    self.board_ui.card_errors.insert(ik, msg.clone());
                } else {
                    self.board_ui
                        .card_errors
                        .insert(run_id.clone(), msg.clone());
                }
                if let Some(drawer) = self.run_drawer.as_mut()
                    && drawer.run_id == run_id
                {
                    drawer.action_error = Some(msg.clone());
                }
                if let Some(rs) = self.run_for_update(&run_id) {
                    rs.action_error = Some(msg.clone());
                }
                self.push_toast(format!("Run again: {msg}"), true);
            }
        }
    }
}
