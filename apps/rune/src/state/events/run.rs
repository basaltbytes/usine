//! Backend event reducers for Runs, live interventions, and Run actions (`RunAgain`, `Retry`, etc.).

use rune::TextEdit;
use usine_rune_core::api::types::{RunAgainResult, RunDetailView, RunGitHubChangesView};
use usine_rune_core::commands::AttentionTarget;

use crate::state::{AppState, Route};

impl AppState {
    pub(super) fn on_run_github_changes_loaded(
        &mut self,
        run_id: String,
        result: Result<RunGitHubChangesView, String>,
    ) {
        let matches_active = self.active_run.as_ref().is_some_and(|rs| {
            rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
                || self.run_drawer.as_ref().is_some_and(|d| d.run_id == run_id)
                || matches!(&self.route, Route::RunDetail { run_id: r, .. } if *r == run_id)
        });
        if matches_active && let Some(rs) = self.active_run.as_mut() {
            match result {
                Ok(changes) => {
                    rs.github_changes = Some(changes);
                    rs.github_changes_error = None;
                }
                Err(err) => {
                    rs.github_changes_error = Some(err);
                }
            }
            rs.detail_revision = rs.detail_revision.wrapping_add(1);
            self.rebuild_active_run_document_cache();
        }
    }

    pub(super) fn on_intervene_finished(
        &mut self,
        run_id: String,
        clear_draft: bool,
        error: Option<String>,
    ) {
        if let Some(rs) = self.active_run.as_mut()
            && rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
        {
            rs.composer_sending = false;
            match error {
                None => {
                    if clear_draft {
                        rs.composer_input = TextEdit::default();
                    }
                    rs.composer_error = None;
                }
                Some(err) => {
                    rs.composer_error = Some(err.clone());
                    self.push_toast(format!("Message failed: {err}"), true);
                }
            }
        } else if let Some(err) = error {
            self.push_toast(format!("Message failed: {err}"), true);
        }
    }

    pub(super) fn on_earlier_transcript_failed(
        &mut self,
        run_id: &str,
        attempt_id: &str,
        before: u64,
        error: &str,
    ) {
        if let Some(run) = &mut self.active_run
            && run.detail.as_ref().is_some_and(|d| d.run.id == run_id)
        {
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
        let matches_route = matches!(
            &self.route,
            Route::RunDetail { run_id, .. } if *run_id == detail.run.id
        );
        let matches_drawer = self
            .run_drawer
            .as_ref()
            .is_some_and(|d| d.run_id == detail.run.id);
        if matches_route || matches_drawer {
            self.apply_run_loaded(detail, append_tail, prepend_earlier, earlier_attempt_id);
        } else if append_tail {
            if let Some(run) = self.kept_run_mut(&detail.run.id) {
                run.merge_inactive_tail(detail);
            }
        } else if !prepend_earlier {
            self.keep_run(crate::state::RunState::from_detail(detail));
        }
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
            drawer.confirm_cancel = false;
            drawer.action_error = error.clone();
        }
        if let Some(rs) = self.active_run.as_mut()
            && rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
        {
            rs.confirm_cancel = false;
            rs.action_error = error.clone();
        }
        if let Some(active) = self.active_task.as_mut()
            && active.step_confirm_cancel.as_deref() == Some(run_id.as_str())
        {
            active.step_confirm_cancel = None;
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
                if let Some(rs) = self.active_run.as_mut()
                    && rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
                {
                    rs.cycle_blocked = false;
                    rs.action_error = None;
                }
                self.push_toast("Opened a new run".to_owned(), false);
                if open_on_claim {
                    if matches!(self.route, Route::RunDetail { .. }) {
                        self.navigate(Route::RunDetail {
                            project,
                            run_id: new_run_id,
                        });
                    } else {
                        self.open_project_run(new_run_id, project);
                    }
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
                if let Some(rs) = self.active_run.as_mut()
                    && rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
                {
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
                if let Some(rs) = self.active_run.as_mut()
                    && rs.detail.as_ref().is_some_and(|d| d.run.id == run_id)
                {
                    rs.action_error = Some(msg.clone());
                }
                self.push_toast(format!("Run again: {msg}"), true);
            }
        }
    }
}
