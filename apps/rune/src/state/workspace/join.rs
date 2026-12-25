//! One page for a task that the app opened under several numbers. The page that closes leaves its
//! address with the one that stays, so every answer that it still waits for arrives there.

use usine_rune_core::api::types::TaskView;
use usine_rune_core::commands::TaskKey;

use super::TabId;
use crate::state::{AppState, Route, TabKey};

impl AppState {
    /// The other names of the pages for `task`: the one that its read asked for, and each number of
    /// an item that a page, a tab, or a comment has.
    pub(in crate::state) fn other_names(
        &mut self,
        asked: &TaskKey,
        task: &TaskView,
    ) -> Vec<TaskKey> {
        let tabs = self.workspace.with_set_aside();
        let tabs = tabs.filter_map(|tab| self.page_of(tab).task_key());
        let mut known: Vec<_> = tabs.collect();
        known.extend(self.all_tasks().map(|page| page.key.clone()));
        known.extend(self.commented_tasks());
        known.retain(|key| {
            key.repository.eq_ignore_ascii_case(&task.repository) && task.goes_by(key.number)
        });
        // The page on screen comes first, so that its choices stay.
        known.push(asked.clone());
        known.rotate_right(1);
        if let Some(shown) = self.active_task.as_ref().map(|page| page.key.clone()) {
            known.sort_by_key(|key| *key != shown);
        }
        let mut names = Vec::new();
        for key in known {
            let own = key.repository == task.repository && key.number == task.number;
            if !own && !names.contains(&key) {
                names.push(key);
            }
        }
        names
    }

    /// Makes the page `closing` and the page of `task` one, without their tabs. The page whose task
    /// has a tab stays, and so does a page without one unless `closing` has loaded.
    ///
    /// The result is kept like the page of another tab. [`Self::join_tabs`] shows it.
    pub(in crate::state) fn join_pages(&mut self, closing: &TaskKey, task: &TaskKey) {
        self.join_comments(closing, task);
        let shown = self.active_task.take_if(|page| page.key == *closing);
        let Some(closes) = shown.or_else(|| self.take_kept_task(closing)) else {
            return;
        };
        let on_screen = self.active_task.take_if(|page| page.key == *task);
        let selected = on_screen.is_some();
        let joined = match on_screen.or_else(|| self.take_kept_task(task)) {
            Some(mut stays) if closes.task.is_none() || self.has_tab(&stays.names()) => {
                stays.go_on_for(closes);
                stays
            }
            stays => {
                let mut page = closes.renamed(task);
                if let Some(stays) = stays {
                    page.go_on_for(stays);
                }
                page
            }
        };
        tracing::info!(
            ?closing,
            ?task,
            pending = joined.pending_count(),
            "Two pages are one task"
        );
        if selected {
            self.active_task = Some(joined);
        } else {
            self.recent.put_task(joined);
        }
    }

    fn has_tab(&self, names: &[&TaskKey]) -> bool {
        let mut names = names.iter();
        names.any(|key| self.tab_with(&TabKey::of_task(key)).is_some())
    }

    /// Gives each tab under one of `names` the page of `task`. A tab that has that page keeps it,
    /// and the other one closes. Returns whether another tab is selected.
    pub(in crate::state) fn join_tabs(&mut self, names: &[TaskKey], task: &TaskKey) -> bool {
        let selected = self.workspace.selected();
        for name in names {
            for (id, project) in self.tabs_of(name) {
                tracing::info!(old = ?name, new = ?task, "The server names the task of a tab differently");
                let route = Route::TaskDetail {
                    project,
                    repository: task.repository.clone(),
                    number: task.number,
                };
                self.rename_page(id, route);
            }
        }
        if self.active_task.is_none() && self.route.task_key().as_ref() == Some(task) {
            self.select_task(task);
        }
        self.trim_recent();
        self.workspace.selected() != selected
    }

    /// The tabs of the task `key`, with their projects.
    fn tabs_of(&self, key: &TaskKey) -> Vec<(TabId, String)> {
        let tabs = self.workspace.with_set_aside();
        tabs.filter_map(|tab| match self.page_of(tab) {
            Route::TaskDetail {
                project,
                repository,
                number,
            } if *repository == key.repository && *number == key.number => {
                Some((tab.id, project.clone()))
            }
            _ => None,
        })
        .collect()
    }

    /// Gives each tab under the number of an item the page of its task, once another tab knows that
    /// task. Returns whether another tab is selected.
    pub(super) fn join_tasks(&mut self) -> bool {
        let tabs = self.workspace.with_set_aside();
        let joined: Vec<_> = tabs
            .filter_map(|tab| {
                let number = self.page_of(tab).task_key()?;
                let task = self.task_page(&number)?.task_key()?;
                Some((number, task))
            })
            .filter(|(number, task)| number != task)
            .collect();
        let mut selected = false;
        for (number, task) in joined {
            selected |= self.on_task_renamed(&number, &task);
        }
        selected
    }
}
