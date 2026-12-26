//! Backend event reducers for Runs, live interventions, and Run actions (`RunAgain`, `Retry`, etc.).

use rune::TextEdit;
use usine_rune_core::api::types::{RunAgainResult, RunDetailView, RunGitHubChangesView};
use usine_rune_core::commands::AttentionTarget;

use crate::state::run::RunRead;
use crate::state::{AppState, OpenIn, Route, RunEditFormState, RunState, TabKey};

/// Closes the form if it submitted the action that ended, or keeps it with the error of a refusal.
fn finish_form(form: &mut Option<RunEditFormState>, result: Result<(), Option<&str>>) {
    if let Some(mut submitted) = form.take_if(|form| form.submitting)
        && let Err(error) = result
    {
        submitted.submitting = false;
        submitted.error = error.map(str::to_owned);
        *form = Some(submitted);
    }
}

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
        if let Some(rs) = self.run_for_update(&run_id) {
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
        self.on_run_read(detail, read);
    }

    /// Ends the wait of the form that submitted an action on `run_id`, on a task page, a run page, or
    /// the drawer. After a refusal that form stays, with the error if there is one. The other forms
    /// for the run stay as they are.
    fn finish_forms(&mut self, run_id: &str, result: Result<(), Option<&str>>) {
        let drawer = self.run_drawer.as_mut();
        if let Some(drawer) = drawer.filter(|drawer| drawer.run_id == run_id) {
            finish_form(&mut drawer.editing, result);
        }
        if let Some(run) = self.run_for_update(run_id) {
            finish_form(&mut run.editing, result);
        }
        for task in self.all_tasks() {
            if let Some((run, form)) = task.step_editing.take() {
                let mut form = Some(form);
                if run == run_id {
                    finish_form(&mut form, result);
                }
                task.step_editing = form.map(|form| (run, form));
            }
        }
    }

    pub(super) fn on_run_action_finished(
        &mut self,
        run_id: String,
        label: String,
        error: Option<String>,
    ) {
        self.finish_need_action(AttentionTarget::Run(run_id.clone()), error.clone());
        self.board_ui.pending_run_actions.remove(&run_id);
        if let Some(drawer) = self.run_drawer.as_mut()
            && drawer.run_id == run_id
        {
            drawer.confirm_cancel = false;
            drawer.action_error = error.clone();
        }
        if let Some(rs) = self.run_for_update(&run_id) {
            rs.confirm_cancel = false;
            rs.action_error = error.clone();
        }
        for active in self.all_tasks() {
            if active.step_confirm_cancel.as_deref() == Some(run_id.as_str()) {
                active.step_confirm_cancel = None;
            }
        }
        self.finish_forms(
            &run_id,
            error.as_deref().map_or(Ok(()), |error| Err(Some(error))),
        );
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
        self.finish_forms(
            &run_id,
            match &result {
                Ok(RunAgainResult::Claimed { .. }) => Ok(()),
                Ok(RunAgainResult::CycleBlocked { .. }) => Err(None),
                Err(error) => Err(Some(error)),
            },
        );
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
                    self.open_claimed_run(&run_id, new_run_id, project);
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

    /// Opens the run that **Run again** of `repeated` started.
    fn open_claimed_run(&mut self, repeated: &str, run_id: String, project: Option<String>) {
        // A form that is still there has a prompt that another action left alone.
        let editing = |run: &mut RunState| run.editing.is_some();
        let has_prompt = self.run_for_update(repeated).is_some_and(editing);
        let tab = self
            .tab_with(&TabKey::Run(repeated.to_owned()))
            .filter(|_| self.run_drawer.is_none());
        let route = || Route::RunDetail {
            project: project.clone(),
            run_id: run_id.clone(),
        };
        match tab {
            // The run page shows the new run in the place of the old one, in its own tab.
            Some(tab) if !has_prompt => self.replace_page_in(tab, route()),
            Some(tab) if tab == self.workspace.selected() => {
                self.show_page(route(), OpenIn::NewTab);
            }
            _ => self.open_project_run(run_id, project),
        }
    }
}
