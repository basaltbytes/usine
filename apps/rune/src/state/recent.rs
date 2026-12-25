//! The active detail occupies one reserved place. Inactive entries are ordered oldest first. An
//! entry that has a tab stays as long as the tab.

use super::{AppState, Pending, RunState, TabKey, TaskState};
use std::collections::VecDeque;
use usine_rune_core::api::types::{RunDetailView, TaskView};
use usine_rune_core::commands::{AppCommand, DetailKey, TaskKey};

const TASKS: usize = 8;
const RUNS: usize = 4;

#[derive(Default)]
pub(super) struct Recent {
    tasks: VecDeque<TaskState>,
    runs: VecDeque<RunState>,
}

impl Recent {
    /// Keeps a task, also one without a tab that hasn't loaded, until the next trim.
    pub(super) fn put_task(&mut self, entry: TaskState) {
        if let Some(old) = self.tasks.iter_mut().find(|t| t.key == entry.key) {
            *old = entry;
        } else {
            self.tasks.push_back(entry);
        }
    }
}

/// Takes the entries that were used longest ago, until `room` are left without a tab.
fn trim<T>(entries: &mut VecDeque<T>, room: usize, has_tab: impl Fn(&T) -> bool) -> Vec<T> {
    let mut extra = entries.iter().filter(|entry| !has_tab(entry)).count();
    extra = extra.saturating_sub(room);
    let mut taken = Vec::new();
    while extra > 0
        && let Some(at) = entries.iter().position(|entry| !has_tab(entry))
    {
        taken.extend(entries.remove(at));
        extra -= 1;
    }
    taken
}

impl AppState {
    /// Forgets what the server sent, for a new read of each task and run. A page on screen or in a
    /// tab keeps what the operator typed and chose on it.
    pub(super) fn clear_details(&mut self) {
        self.remember_run();
        for run in self.active_run.iter_mut().chain(&mut self.recent.runs) {
            run.forget_read();
        }
        for task in self.all_tasks() {
            task.forget_read();
        }
        self.trim_recent();
    }

    /// The task on screen, and the tasks that are kept.
    pub(super) fn all_tasks(&mut self) -> impl Iterator<Item = &mut TaskState> {
        self.active_task.iter_mut().chain(&mut self.recent.tasks)
    }

    /// The task `number`, with the case of the repository left out.
    fn task_entry(&self, repository: &str, number: u64) -> Option<&TaskState> {
        let mut entries = self.active_task.iter().chain(&self.recent.tasks);
        entries.find(|entry| {
            entry.key.number == number && entry.key.repository.eq_ignore_ascii_case(repository)
        })
    }

    pub(super) fn loaded_task(&self, key: &TaskKey) -> Option<&TaskView> {
        self.task_entry(&key.repository, key.number)?.task.as_ref()
    }

    /// The task that the page of `number` shows, unless the server no longer finds it.
    pub(super) fn shown_task(&self, repository: &str, number: u64) -> Option<&TaskView> {
        self.task_entry(repository, number)?.shown_task()
    }

    pub(super) fn take_kept_task(&mut self, key: &TaskKey) -> Option<TaskState> {
        let at = self.recent.tasks.iter().position(|t| t.key == *key)?;
        self.recent.tasks.remove(at)
    }

    /// The loaded run `id`.
    pub(super) fn loaded_run(&self, id: &str) -> Option<&RunDetailView> {
        let mut entries = self.active_run.iter().chain(&self.recent.runs);
        entries.find(|run| run.id == id)?.detail.as_ref()
    }

    /// The run `id`, on screen or kept, also while it loads.
    pub(super) fn run_for_update(&mut self, id: &str) -> Option<&mut RunState> {
        let mut entries = self.active_run.iter_mut().chain(&mut self.recent.runs);
        entries.find(|run| run.id == id)
    }

    pub(super) fn interrupt_reviews(&mut self) {
        for task in self.all_tasks() {
            task.review.interrupt();
        }
    }

    pub(super) fn task_for_question(&mut self, request: u64) -> Option<&mut TaskState> {
        self.all_tasks()
            .find(|t| t.review.sending() == Some(request))
    }

    /// The page that an answer to a request of the page `key` is for: the one with that number, or
    /// the one that goes on for it.
    pub(super) fn task_for_update(&mut self, key: &TaskKey) -> Option<&mut TaskState> {
        let pages = self.all_tasks();
        pages
            .filter_map(|page| Some((page.answers_to(key)?, page)))
            .min_by_key(|(distance, _)| *distance)
            .map(|(_, page)| page)
    }

    /// The number of the page that [`Self::task_for_update`] finds, or `key` when the app has none.
    pub(super) fn address_of(&self, key: &TaskKey) -> TaskKey {
        let pages = self.active_task.iter().chain(&self.recent.tasks);
        pages
            .filter_map(|page| Some((page.answers_to(key)?, &page.key)))
            .min_by_key(|(distance, _)| *distance)
            .map_or(key, |(_, address)| address)
            .clone()
    }

    /// Ends what the page `key` asked for, and returns the page that goes on with the answer.
    pub(super) fn task_that_asked(
        &mut self,
        key: &TaskKey,
        asked: &Pending,
    ) -> Option<&mut TaskState> {
        let pages = self.all_tasks();
        let waiting = pages.filter(|page| page.waits_for(asked));
        let (_, page) = waiting
            .filter_map(|page| Some((page.answers_to(key)?, page)))
            .min_by_key(|(distance, _)| *distance)?;
        page.answered(asked);
        Some(page)
    }

    /// A task that has an output.
    pub(super) fn task_with_output(&mut self, run_id: &str, name: &str) -> Option<&mut TaskState> {
        self.all_tasks().find(|page| page.has_output(run_id, name))
    }

    /// Ends what a page asked for about an output, and returns that page. Without one, returns the
    /// task that has the output.
    pub(super) fn task_for_output(
        &mut self,
        run_id: &str,
        name: &str,
        asked: &Pending,
    ) -> Option<&mut TaskState> {
        let page = self
            .all_tasks()
            .filter(|page| page.waits_for(asked) || page.has_output(run_id, name))
            .min_by_key(|page| !page.waits_for(asked))?;
        page.answered(asked);
        Some(page)
    }

    /// The task that has loaded with the pull request `number`. A page that still loads under that
    /// number asked for nothing beside its task.
    pub(super) fn task_for_pull(
        &mut self,
        repository: &str,
        number: u64,
    ) -> Option<&mut TaskState> {
        self.all_tasks()
            .find(|entry| entry.key.repository == repository && entry.goes_by(number))
    }

    pub(super) fn keep_task(&mut self, entry: TaskState) {
        self.recent.put_task(entry);
        self.trim_recent();
    }

    /// Keeps the task on screen for its return, also while it loads or when that failed.
    pub(super) fn leave_task(&mut self) {
        if let Some(mut entry) = self.active_task.take() {
            entry.review.leave();
            entry.close_popovers();
            self.keep_task(entry);
        }
    }

    pub(super) fn select_task(&mut self, key: &TaskKey) {
        let opening = self.active_task.as_ref().is_none_or(|t| t.key != *key);
        if opening {
            let kept = self.take_kept_task(key);
            self.leave_task();
            self.refresh.last_updated = kept.as_ref().and_then(|t| t.updated.clone());
            self.active_task = Some(kept.unwrap_or_else(|| {
                // The answers for this number are for this page again.
                for page in &mut self.recent.tasks {
                    page.addresses.remove(key);
                }
                TaskState::loading(key.clone())
            }));
            self.trim_recent();
        }
        if let Some(active) = self.active_task.as_mut() {
            if active.load_error.is_some() {
                active.etag = None;
            }
            // The failure of a page that returns stays until the new read finishes.
            if !opening {
                active.load_error = None;
            }
            active.loading = active.task.is_none() && active.load_error.is_none();
        }
    }

    pub(super) fn keep_run(&mut self, mut entry: RunState) {
        entry.cap_transcript();
        if let Some(old) = self.kept_run_mut(&entry.id) {
            *old = entry;
        } else {
            self.recent.runs.push_back(entry);
        }
        self.trim_recent();
    }

    pub(super) fn kept_run_mut(&mut self, id: &str) -> Option<&mut RunState> {
        self.recent.runs.iter_mut().find(|run| run.id == id)
    }

    /// Keeps the run on screen for its return, also while it loads.
    pub(super) fn leave_run(&mut self) {
        self.remember_run();
        if let Some(mut entry) = self.active_run.take() {
            entry.close_popovers();
            self.keep_run(entry);
        }
    }

    pub(super) fn select_run(&mut self, id: &str) {
        let opening = self.active_run.as_ref().is_none_or(|run| run.id != id);
        if opening {
            let kept = self
                .recent
                .runs
                .iter()
                .position(|run| run.id == id)
                .and_then(|i| self.recent.runs.remove(i));
            self.leave_run();
            self.active_run = Some(kept.unwrap_or_else(|| RunState {
                preview: self.run_title(id),
                ..RunState::loading(id)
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

    /// Forgets the tasks and runs without a tab that were used longest ago.
    pub(super) fn trim_recent(&mut self) {
        let pages: Vec<TabKey> = self
            .workspace
            .with_set_aside()
            .filter_map(|tab| Some(self.tab_route(tab.id)?.tab_key()))
            .collect();
        let has_tab = |key: TabKey| pages.contains(&key);
        let task_has_tab = |task: &TaskState| has_tab(TabKey::of_task(&task.key));
        let run_has_tab = |run: &RunState| has_tab(TabKey::Run(run.id.clone()));
        // Without its page, a task or a run that never loaded has nothing to keep.
        self.recent
            .tasks
            .retain(|task| task.task.is_some() || task_has_tab(task));
        self.recent
            .runs
            .retain(|run| run.detail.is_some() || run_has_tab(run));
        let room = TASKS - usize::from(self.active_task.is_some());
        let tasks = trim(&mut self.recent.tasks, room, task_has_tab);
        let room = RUNS - usize::from(self.active_run.is_some());
        let runs = trim(&mut self.recent.runs, room, run_has_tab);
        let tasks = tasks.into_iter().map(|task| DetailKey::Task(task.key));
        let runs = runs.into_iter().map(|run| DetailKey::Run(run.id));
        for key in tasks.chain(runs) {
            self.send(AppCommand::ForgetDetail(key));
        }
    }

    pub fn hover_detail(&self, key: &DetailKey, hovered: bool) {
        let kept = match key {
            DetailKey::Task(key) => {
                self.active_task
                    .iter()
                    .chain(self.recent.tasks.iter().filter(|t| t.task.is_some()))
                    .any(|t| &t.key == key)
                    || self.task_page(key).is_some()
            }
            DetailKey::Run(id) => self
                .active_run
                .iter()
                .chain(self.recent.runs.iter().filter(|run| run.detail.is_some()))
                .any(|run| run.id == *id),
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
    use crate::state::Route;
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
