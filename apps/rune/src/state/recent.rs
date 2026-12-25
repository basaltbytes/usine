//! The active detail occupies one reserved place. Inactive entries are ordered oldest first.

use super::{AppState, Route, RunEditFormState, RunState, TaskState};
use std::collections::VecDeque;
use usine_rune_core::commands::{AppCommand, DetailKey, TaskKey};

const TASKS: usize = 8;
const RUNS: usize = 4;

#[derive(Default)]
pub(super) struct Recent {
    tasks: VecDeque<TaskState>,
    runs: VecDeque<RunState>,
}

fn run_id(state: &RunState) -> Option<&str> {
    state.detail.as_ref().map(|d| d.run.id.as_str())
}

impl AppState {
    pub(super) fn clear_details(&mut self) {
        self.remember_run();
        self.recent = Recent::default();
        self.active_task = match &self.route {
            Route::TaskDetail {
                repository, number, ..
            } => Some(TaskState::loading(TaskKey {
                repository: repository.clone(),
                number: *number,
            })),
            _ => None,
        };
        self.active_run = (self.run_drawer.is_some()
            || matches!(self.route, Route::RunDetail { .. }))
        .then(RunState::loading);
    }

    pub(super) fn interrupt_reviews(&mut self) {
        for task in self.active_task.iter_mut().chain(&mut self.recent.tasks) {
            task.review.interrupt();
        }
    }

    pub(super) fn task_for_question(&mut self, request: u64) -> Option<&mut TaskState> {
        self.active_task
            .iter_mut()
            .chain(&mut self.recent.tasks)
            .find(|t| t.review.sending() == Some(request))
    }

    pub(super) fn task_for_update(&mut self, key: &TaskKey) -> Option<&mut TaskState> {
        self.active_task
            .iter_mut()
            .chain(&mut self.recent.tasks)
            .find(|entry| entry.key == *key)
    }

    pub(super) fn task_for_output(&mut self, run_id: &str, name: &str) -> Option<&mut TaskState> {
        self.active_task
            .iter_mut()
            .chain(&mut self.recent.tasks)
            .find(|entry| {
                entry.task.as_ref().is_some_and(|t| {
                    t.outputs
                        .iter()
                        .any(|o| o.run_id == run_id && o.name == name)
                })
            })
    }

    pub(super) fn task_for_pull(
        &mut self,
        repository: &str,
        number: u64,
    ) -> Option<&mut TaskState> {
        self.active_task
            .iter_mut()
            .chain(&mut self.recent.tasks)
            .find(|entry| {
                entry.key.repository == repository
                    && (entry.key.number == number
                        || entry
                            .task
                            .as_ref()
                            .is_some_and(|t| t.items.iter().any(|i| i.number == number)))
            })
    }

    pub(super) fn keep_task(&mut self, entry: TaskState) {
        if let Some(old) = self.recent.tasks.iter_mut().find(|t| t.key == entry.key) {
            *old = entry;
        } else {
            self.recent.tasks.push_back(entry);
        }
        self.trim_recent();
    }

    pub(super) fn leave_task(&mut self) {
        if let Some(mut entry) = self.active_task.take()
            && entry.task.is_some()
        {
            entry.review.leave();
            self.keep_task(entry);
        }
    }

    pub(super) fn select_task(&mut self, key: &TaskKey) {
        if self.active_task.as_ref().is_none_or(|t| t.key != *key) {
            let kept = self
                .recent
                .tasks
                .iter()
                .position(|t| t.key == *key)
                .and_then(|i| self.recent.tasks.remove(i));
            self.leave_task();
            self.refresh.last_updated = kept.as_ref().and_then(|t| t.updated.clone());
            self.active_task = Some(kept.unwrap_or_else(|| TaskState::loading(key.clone())));
            self.trim_recent();
        }
        if let Some(active) = self.active_task.as_mut() {
            if active.load_error.take().is_some() {
                active.etag = None;
            }
            active.loading = active.task.is_none();
        }
    }

    pub(super) fn keep_run(&mut self, mut entry: RunState) {
        entry.cap_transcript();
        if let Some(old) = self
            .recent
            .runs
            .iter_mut()
            .find(|r| run_id(r) == run_id(&entry))
        {
            *old = entry;
        } else {
            self.recent.runs.push_back(entry);
        }
        self.trim_recent();
    }

    pub(super) fn kept_run_mut(&mut self, id: &str) -> Option<&mut RunState> {
        self.recent.runs.iter_mut().find(|r| run_id(r) == Some(id))
    }

    /// Passes each form that edits the task of a run to `keep`, with the ID of the run, and closes
    /// the form when `keep` returns false. Includes the forms of the runs and tasks that aren't
    /// open.
    pub(super) fn retain_run_edits(
        &mut self,
        mut keep: impl FnMut(&str, &mut RunEditFormState) -> bool,
    ) {
        if let Some(drawer) = &mut self.run_drawer {
            let run = &drawer.run_id;
            drawer.editing.take_if(|form| !keep(run, form));
        }
        for entry in self.active_run.iter_mut().chain(&mut self.recent.runs) {
            if let Some(detail) = &entry.detail {
                let run = &detail.run.id;
                entry.editing.take_if(|form| !keep(run, form));
            }
        }
        for entry in self.active_task.iter_mut().chain(&mut self.recent.tasks) {
            entry.step_editing.take_if(|(run, form)| !keep(run, form));
        }
    }

    pub(super) fn leave_run(&mut self) {
        self.remember_run();
        if let Some(entry) = self.active_run.take()
            && entry.detail.is_some()
        {
            self.keep_run(entry);
        }
    }

    pub(super) fn select_run(&mut self, id: &str) {
        let opening = self.active_run.as_ref().and_then(run_id) != Some(id);
        if opening {
            let kept = self
                .recent
                .runs
                .iter()
                .position(|r| run_id(r) == Some(id))
                .and_then(|i| self.recent.runs.remove(i));
            self.leave_run();
            self.active_run = Some(kept.unwrap_or_else(|| RunState {
                preview: self.run_title(id),
                ..RunState::loading()
            }));
            self.trim_recent();
        }
        let after = self
            .active_run
            .as_ref()
            .and_then(|r| r.detail.as_ref())
            .map(|d| d.transcript.iter().map(|e| e.sequence).max().unwrap_or(0));
        self.send(AppCommand::OpenRun {
            run_id: id.to_owned(),
            after,
        });
        if opening && after.is_some() {
            self.restore_reader();
        }
    }

    fn trim_recent(&mut self) {
        if self.recent.tasks.len() + usize::from(self.active_task.is_some()) > TASKS
            && let Some(task) = self.recent.tasks.pop_front()
        {
            self.send(AppCommand::ForgetDetail(DetailKey::Task(task.key)));
        }
        if self.recent.runs.len() + usize::from(self.active_run.is_some()) > RUNS
            && let Some(run) = self.recent.runs.pop_front().and_then(|r| r.detail)
        {
            self.send(AppCommand::ForgetDetail(DetailKey::Run(run.run.id)));
        }
    }

    pub fn hover_detail(&self, key: &DetailKey, hovered: bool) {
        let kept = match key {
            DetailKey::Task(key) => self
                .active_task
                .iter()
                .chain(&self.recent.tasks)
                .any(|t| &t.key == key),
            DetailKey::Run(id) => self
                .active_run
                .iter()
                .chain(&self.recent.runs)
                .any(|r| run_id(r) == Some(id)),
        };
        if !hovered || !kept {
            self.send(AppCommand::HoverDetail {
                key: key.clone(),
                hovered,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::Tx;
    use serde_json::json;
    use tokio::sync::mpsc;
    use usine_rune_core::commands::BackendEvent;

    fn open(state: &mut AppState, number: u64) {
        state.navigate(Route::TaskDetail {
            project: "core".into(),
            repository: "acme/core".into(),
            number,
        });
    }

    fn deliver(state: &mut AppState, number: u64) {
        let task = serde_json::from_value(json!({
            "number": number,
            "repository": "acme/core",
            "title": format!("Task {number}"),
            "current": format!("acme/core#{number}"),
            "lane": {"id": "ready", "name": "Ready"}
        }))
        .unwrap();
        state.apply_backend_event(
            BackendEvent::TaskLoaded {
                key: TaskKey {
                    repository: "acme/core".into(),
                    number,
                },
                task,
                item: None,
                merge: None,
                etag: Some(format!("tag-{number}")),
            },
            &mut Tx::at(1.0),
        );
    }

    fn state() -> (AppState, mpsc::UnboundedReceiver<AppCommand>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut state = AppState::new("/tmp/desktop-reads".into(), Some(tx));
        crate::ui::scenes::seed_ready_base(&mut state);
        (state, rx)
    }

    #[test]
    fn reopening_a_task_shows_its_body_and_requests_one_revalidation() {
        let (mut state, mut rx) = state();
        open(&mut state, 1);
        deliver(&mut state, 1);
        let updated = state.refresh.last_updated.clone().unwrap();
        let key = state.active_task.as_ref().unwrap().key.clone();
        open(&mut state, 2);
        deliver(&mut state, 2);
        while rx.try_recv().is_ok() {}
        state.hover_detail(&DetailKey::Task(key.clone()), true);
        assert!(rx.try_recv().is_err());
        open(&mut state, 1);
        assert_eq!(state.refresh.last_updated, Some(updated));
        let task = state.active_task.as_ref().unwrap();
        assert!(!task.loading);
        assert_eq!(task.task.as_ref().unwrap().title, "Task 1");
        assert!(
            matches!(rx.try_recv(),Ok(AppCommand::OpenTask {number:1,validator:Some(tag),..}) if tag.etag=="tag-1")
        );
        assert!(rx.try_recv().is_err());

        state.apply_backend_event(
            BackendEvent::TaskLoadFailed {
                key,
                error: usine_rune_core::commands::ReadError::Failed("offline".into()),
            },
            &mut Tx::at(2.0),
        );
        open(&mut state, 2);
        while rx.try_recv().is_ok() {}
        open(&mut state, 1);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::OpenTask {
                number: 1,
                validator: None,
                ..
            })
        ));
    }

    #[test]
    fn ninth_task_evicts_the_least_recently_opened_and_prefetch_never_replaces_the_open_task() {
        let (mut state, mut rx) = state();
        for n in 1..=8 {
            open(&mut state, n);
            deliver(&mut state, n);
        }
        open(&mut state, 1);
        open(&mut state, 9);
        deliver(&mut state, 9);
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(cmd,
            AppCommand::ForgetDetail(DetailKey::Task(key)) if key.number == 2))
        );
        open(&mut state, 1);
        assert!(!state.active_task.as_ref().unwrap().loading);
        open(&mut state, 2);
        assert!(state.active_task.as_ref().unwrap().loading);
        deliver(&mut state, 2);
        for n in 10..=20 {
            deliver(&mut state, n);
        }
        assert_eq!(
            state
                .active_task
                .as_ref()
                .unwrap()
                .task
                .as_ref()
                .unwrap()
                .number,
            2
        );
        open(&mut state, 20);
        assert!(!state.active_task.as_ref().unwrap().loading);
        open(&mut state, 2);
        assert!(!state.active_task.as_ref().unwrap().loading);
    }

    #[test]
    fn prefetch_evicts_the_oldest_of_four_runs_and_keeps_the_open_run() {
        let (mut state, mut rx) = state();
        let (_, seed) = super::super::scenes()
            .iter()
            .find(|(name, _)| *name == "run")
            .unwrap();
        seed(&mut state);
        let mut detail = state.active_run.as_ref().unwrap().detail.clone().unwrap();
        let original = detail.run.id.clone();
        for n in 1..=4 {
            detail.run.id = format!("other-{n}");
            state.apply_backend_event(
                BackendEvent::RunLoaded {
                    detail: detail.clone(),
                    append_tail: false,
                    prepend_earlier: false,
                    earlier_attempt_id: None,
                },
                &mut Tx::at(n as f64),
            );
        }
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok()).any(|cmd| matches!(cmd,
            AppCommand::ForgetDetail(DetailKey::Run(id)) if id == "other-1"))
        );
        state.hover_detail(&DetailKey::Run("other-2".into()), true);
        assert!(rx.try_recv().is_err());
        state.open_project_run("other-2".into(), None);
        assert!(!state.active_run.as_ref().unwrap().loading);
        state.open_project_run(original, None);
        assert!(!state.active_run.as_ref().unwrap().loading);
        state.open_project_run("other-1".into(), None);
        assert!(state.active_run.as_ref().unwrap().loading);
    }

    #[test]
    fn kept_runs_limit_history_merge_late_events_and_expire_with_tasks_on_connection_switch() {
        let (mut state, mut rx) = state();
        let (_, seed) = super::super::scenes()
            .iter()
            .find(|(name, _)| *name == "run")
            .unwrap();
        seed(&mut state);
        let detail = state.active_run.as_mut().unwrap().detail.as_mut().unwrap();
        let id = detail.run.id.clone();
        let mut event = detail.transcript[0].clone();
        detail.transcript = (1..=1501)
            .map(|sequence| {
                event.sequence = sequence;
                event.clone()
            })
            .collect();
        let mut tail = detail.clone();
        event.sequence = 1502;
        tail.transcript = vec![event];

        open(&mut state, 1);
        deliver(&mut state, 1);
        state.open_project_run(id.clone(), None);
        let kept = state.active_run.as_ref().unwrap().detail.as_ref().unwrap();
        assert_eq!(kept.transcript.len(), 1500);
        assert_eq!(kept.transcript[0].sequence, 2);
        state.close_run_drawer();
        state.apply_backend_event(
            BackendEvent::RunLoaded {
                detail: tail,
                append_tail: true,
                prepend_earlier: false,
                earlier_attempt_id: None,
            },
            &mut Tx::at(2.0),
        );
        while rx.try_recv().is_ok() {}
        state.open_project_run(id.clone(), None);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::OpenRun {
                after: Some(1502),
                ..
            })
        ));
        let kept = state.active_run.as_ref().unwrap().detail.as_ref().unwrap();
        assert_eq!(kept.transcript.len(), 1500);
        assert_eq!(kept.transcript[0].sequence, 3);

        state.close_run_drawer();
        open(&mut state, 2);
        state.switch_instance("/tmp/second-instance".into());
        open(&mut state, 1);
        state.open_project_run(id, None);
        assert!(state.active_task.as_ref().unwrap().loading);
        assert!(state.active_run.as_ref().unwrap().loading);
    }

    #[test]
    fn returning_to_a_drawer_resumes_the_retained_transcript_and_reset_drops_both_details() {
        let (mut state, mut rx) = state();
        let (_, seed) = super::super::scenes()
            .iter()
            .find(|(name, _)| *name == "run")
            .unwrap();
        seed(&mut state);
        let detail = state.active_run.as_mut().unwrap().detail.as_mut().unwrap();
        detail.transcript.last_mut().unwrap().sequence = 120;
        let id = detail.run.id.clone();
        open(&mut state, 1);
        deliver(&mut state, 1);
        while rx.try_recv().is_ok() {}
        state.open_project_run(id.clone(), None);
        assert!(matches!(
            rx.try_recv(),
            Ok(AppCommand::OpenRun {
                after: Some(120),
                ..
            })
        ));
        assert!(state.active_run.as_ref().unwrap().detail.is_some());
        state.close_run_drawer();
        open(&mut state, 2);
        state.apply_backend_event(BackendEvent::DetailsReset, &mut Tx::at(2.0));
        open(&mut state, 1);
        state.open_project_run(id, None);
        assert!(state.active_run.as_ref().unwrap().loading);
        assert!(state.active_task.as_ref().unwrap().loading);
    }
}
