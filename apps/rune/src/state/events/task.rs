//! Backend event reducers for Tasks, pull-request file diffs, walkthrough outputs, and merges.

use rune::TextEdit;
use usine_rune_core::api::types::{
    FileChangesView, ItemView, PullRequestMergeCheckView, RunSummaryView, TaskRunsPageView,
    TaskView,
};
use usine_rune_core::commands::{AppCommand, FileComparison, ReadError, TaskKey};
use usine_rune_core::walkthrough::{
    WalkthroughFileDiff, WalkthroughReviewState, decode_walkthrough, empty_review_state,
    reconcile_review_state,
};

use crate::state::task::{files_key, merge_head_moved};
use crate::state::{AppState, Route, TaskState};

impl AppState {
    pub(super) fn on_task_loaded(
        &mut self,
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
        etag: Option<String>,
    ) {
        let canonical = TaskKey {
            repository: task.repository.clone(),
            number: task.number,
        };
        if canonical != key {
            self.rename_task(&key, &canonical);
        }
        // A page from before one of these items joined the task is older than this answer.
        for item in self.all_tasks().filter(|page| {
            page.key.repository == canonical.repository
                && page.key != key
                && page.key.number != canonical.number
                && task.goes_by(page.key.number)
        }) {
            item.forget_read();
        }
        let on_screen = matches!(
            &self.route,
            Route::TaskDetail { repository, number, .. }
                if *repository == canonical.repository && *number == canonical.number
        );
        let kept = self.take_kept_task(&canonical);
        let kept = if on_screen {
            let shown = self.active_task.take().filter(|shown| {
                let read = shown.task.as_ref();
                shown.key == key
                    || shown.key == canonical
                    || read.is_some_and(|read| {
                        read.repository == task.repository && read.number == task.number
                    })
            });
            // A page that still loads has less than what is left of an earlier visit.
            match shown {
                Some(shown) if shown.task.is_some() => Some(shown),
                shown => kept.or(shown),
            }
        } else {
            let renamed = self.take_kept_task(&key);
            kept.or(renamed)
        };
        let mut next = match kept {
            Some(kept) => kept.reloaded(canonical, task, item, merge),
            None => TaskState::loaded(canonical, task, item, merge),
        };
        next.etag = etag;
        if on_screen {
            next.updated.clone_from(&self.refresh.last_updated);
            self.active_task = Some(next);
            self.ensure_active_task_tab_loaded();
        } else {
            next.updated = Some(super::super::refresh::local_time());
            self.keep_task(next);
        }
    }

    /// Moves the page of `key` to the task `canonical`, which keeps what a later read showed. A
    /// page that has no read of it yet goes on loading.
    pub(in crate::state) fn on_task_renamed(&mut self, key: &TaskKey, canonical: &TaskKey) {
        self.rename_task(key, canonical);
        if self.task_for_update(canonical).is_none() {
            if let Some(task) = self.task_for_update(key) {
                task.key.clone_from(canonical);
            }
            return;
        }
        if self.active_task.as_ref().is_some_and(|t| t.key == *key) {
            self.select_task(canonical);
        }
        self.take_kept_task(key);
    }

    /// Gives each tab of the task `old` the name that the server uses. A task that has a tab under
    /// that name keeps it, and the renamed one closes.
    fn rename_task(&mut self, old: &TaskKey, new: &TaskKey) {
        let tabs = self.workspace.with_set_aside().map(|tab| tab.id);
        let renamed = tabs.filter_map(|id| match self.tab_route(id)? {
            Route::TaskDetail {
                project,
                repository,
                number,
            } if *repository == old.repository && *number == old.number => {
                let route = Route::TaskDetail {
                    project: project.clone(),
                    repository: new.repository.clone(),
                    number: new.number,
                };
                Some((id, route))
            }
            _ => None,
        });
        for (id, route) in renamed.collect::<Vec<_>>() {
            tracing::info!(?old, ?new, "The server names the task of a tab differently");
            self.rename_page(id, route);
        }
    }

    pub(super) fn on_task_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.task_for_update(&key) {
            active.description_errors.remove(&item.number);
            active.item = Some(item);
        }
    }

    pub(super) fn on_task_load_failed(&mut self, key: TaskKey, error: ReadError) {
        if let Some(active) = self.task_for_update(&key) {
            active.loading = false;
            active.load_error = Some(error);
        }
    }

    pub(super) fn on_task_pr_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.task_for_update(&key) {
            active.description_errors.remove(&item.number);
            active.pr_item = Some(item);
        }
    }

    pub(super) fn on_task_runs_page_loaded(
        &mut self,
        key: TaskKey,
        result: Result<TaskRunsPageView, String>,
    ) {
        if let Some(active) = self.task_waiting_for_runs(&key) {
            active.loading_more_runs = false;
            match result {
                Ok(page) => {
                    active.runs_error = None;
                    if let Some(task) = active.task.as_mut() {
                        for run in page.runs {
                            if !task.runs.iter().any(|existing| existing.id == run.id) {
                                task.runs.push(run);
                            }
                        }
                        task.runs_total = Some(page.total);
                    }
                }
                Err(err) => {
                    active.runs_error = Some(err.clone());
                    self.push_toast(format!("Load more runs: {err}"), true);
                }
            }
        }
    }

    pub(super) fn on_pull_request_files_loaded(
        &mut self,
        comparison: &FileComparison,
        result: Result<FileChangesView, String>,
        stale_head: bool,
    ) {
        let cache_key = files_key(comparison);
        let pull_number = comparison.pull_number;
        let mut refetch_key: Option<TaskKey> = None;
        if let Some(active) = self.task_for_files(comparison) {
            let matches_active_compare = active
                .task
                .as_ref()
                .and_then(|t| {
                    t.items
                        .iter()
                        .find(|i| i.is_pull_request() && i.number == pull_number)
                        .and_then(|i| i.pull_request.as_ref())
                })
                .map(|meta| {
                    crate::ui::task_detail::files::resolve_pr_compare(active, pull_number, meta)
                })
                .is_none_or(|(scope, base, head)| (pull_number, scope, base, head) == cache_key);
            match result {
                Ok(data) => {
                    if matches_active_compare || !active.pr_diff_states.contains_key(&pull_number) {
                        active.sync_pr_diff_state(cache_key.clone(), &data);
                    }
                    let cache = active.pr_files.entry(cache_key).or_default();
                    cache.loading = false;
                    cache.stale_head = stale_head;
                    cache.data = Some(data);
                    cache.error = None;
                }
                Err(err) => {
                    let cache = active.pr_files.entry(cache_key).or_default();
                    cache.loading = false;
                    cache.stale_head = stale_head;
                    cache.error = Some(err);
                }
            }
            if stale_head {
                active.etag = None;
                refetch_key = Some(active.key.clone());
            }
        } else {
            tracing::info!(?comparison, "Dropped the files of a page that is gone");
        }
        if let Some(key) = refetch_key
            && self
                .active_task
                .as_ref()
                .is_some_and(|task| task.key == key)
        {
            self.send(AppCommand::OpenTask {
                validator: None,
                repository: key.repository,
                number: key.number,
            });
        }
    }

    pub(super) fn on_run_text_loaded(
        &mut self,
        run_id: String,
        part: String,
        result: Result<String, String>,
    ) {
        if part == "result" {
            // Several tasks can show the same run. Only a task that asked for its text waits.
            for task in self.all_tasks() {
                let Some(cache) = task.run_texts.get_mut(&run_id) else {
                    continue;
                };
                cache.loading = false;
                match &result {
                    Ok(text) => {
                        cache.text = Some(text.clone());
                        cache.error = None;
                    }
                    Err(err) => cache.error = Some(err.clone()),
                }
            }
        } else if part == "task"
            && let Ok(text) = result
        {
            let forms = self
                .all_tasks()
                .filter_map(|task| task.step_editing.as_mut())
                .filter(|(run, form)| *run == run_id && form.task_edit.text.is_empty());
            for (_, form) in forms {
                form.task_edit = TextEdit::new(text.clone());
            }
        }
    }

    pub(super) fn on_step_output_loaded(
        &mut self,
        run_id: String,
        name: String,
        result: Result<serde_json::Value, String>,
        pruned: bool,
    ) {
        let mut save_cmd: Option<AppCommand> = None;
        let theme = self.theme.clone();
        if let Some(active) = self.task_for_output(&run_id, &name)
            && let Some(output) = active.task.as_ref().and_then(|t| {
                t.outputs
                    .iter()
                    .find(|o| o.run_id == run_id && o.name == name)
            })
        {
            let is_walkthrough = crate::ui::task_detail::outputs::is_walkthrough_output(output);
            let key = (run_id.clone(), name.clone());
            let cache = active.outputs_cache.entry(key.clone()).or_default();
            cache.loading = false;
            cache.pruned = pruned;
            match result {
                Ok(value) => {
                    let decoded = is_walkthrough.then(|| decode_walkthrough(&value));
                    cache.value = Some(value);
                    cache.decoded_walkthrough = decoded;
                    cache.error = None;
                }
                Err(err) => {
                    cache.error = Some(err);
                    cache.decoded_walkthrough = None;
                }
            }
            if let Some(Ok(payload)) = active
                .outputs_cache
                .get(&key)
                .and_then(|c| c.decoded_walkthrough.as_ref())
                && let Some(review) = active.walkthrough.reviews.get_mut(&key)
                && review.ready
                && !review.reconciled
            {
                if review.persist_failed {
                    if review.state.is_none() {
                        review.state = Some(empty_review_state(payload));
                    }
                    review.reconciled = true;
                } else {
                    let stored = review.state.take();
                    let rec = reconcile_review_state(payload, stored);
                    review.reset_sections = rec.reset_sections;
                    review.reset_files = rec.reset_files;
                    review.reset_dismissed = false;
                    review.reconciled = true;
                    if rec.changed {
                        let seq_entry = active
                            .walkthrough
                            .review_save_seqs
                            .entry(key.clone())
                            .or_insert(0);
                        *seq_entry = seq_entry.saturating_add(1);
                        save_cmd = Some(AppCommand::SaveWalkthroughReview {
                            run_id,
                            name,
                            seq: *seq_entry,
                            state: rec.state.clone(),
                        });
                    }
                    review.state = Some(rec.state);
                }
            }
            active.recompute_open_file_diffs(&theme);
        }
        if let Some(cmd) = save_cmd {
            self.send(cmd);
        }
    }

    pub(super) fn on_project_blob_loaded(&mut self, sha: String, result: Result<String, String>) {
        let theme = self.theme.clone();
        for active in self.all_tasks() {
            let belongs = active.walkthrough.file_blobs.contains_key(&sha)
                || active.outputs_cache.values().any(|c| {
                    c.decoded_walkthrough
                        .as_ref()
                        .and_then(|r| r.as_ref().ok())
                        .is_some_and(|p| {
                            p.files.iter().any(|f| {
                                matches!(
                                    &f.diff,
                                    Some(WalkthroughFileDiff::Omitted {
                                        new_blob,
                                        old_blob,
                                        ..
                                    }) if new_blob.as_deref() == Some(sha.as_str())
                                        || old_blob.as_deref() == Some(sha.as_str())
                                )
                            })
                        })
                });
            if belongs {
                let blob = active
                    .walkthrough
                    .file_blobs
                    .entry(sha.clone())
                    .or_default();
                blob.loading = false;
                match &result {
                    Ok(text) => {
                        blob.text = Some(text.clone());
                        blob.failed = false;
                    }
                    Err(_) => {
                        blob.failed = true;
                    }
                }
                active.recompute_open_file_diffs(&theme);
            }
        }
    }

    pub(super) fn on_walkthrough_review_loaded(
        &mut self,
        run_id: String,
        name: String,
        result: Result<Option<WalkthroughReviewState>, String>,
    ) {
        let mut save_cmd: Option<AppCommand> = None;
        if let Some(active) = self.task_for_output(&run_id, &name) {
            let key = (run_id.clone(), name.clone());
            let payload_opt = active
                .outputs_cache
                .get(&key)
                .and_then(|c| c.decoded_walkthrough.as_ref())
                .and_then(|r| r.as_ref().ok());
            let review = active.walkthrough.reviews.entry(key).or_default();
            review.loading = false;
            review.ready = true;
            match result {
                Ok(stored) => {
                    review.persist_failed = false;
                    if let Some(payload) = payload_opt {
                        let rec = reconcile_review_state(payload, stored);
                        review.reset_sections = rec.reset_sections;
                        review.reset_files = rec.reset_files;
                        review.reset_dismissed = false;
                        review.reconciled = true;
                        if rec.changed {
                            let seq_entry = active
                                .walkthrough
                                .review_save_seqs
                                .entry((run_id.clone(), name.clone()))
                                .or_insert(0);
                            *seq_entry = seq_entry.saturating_add(1);
                            save_cmd = Some(AppCommand::SaveWalkthroughReview {
                                run_id,
                                name,
                                seq: *seq_entry,
                                state: rec.state.clone(),
                            });
                        }
                        review.state = Some(rec.state);
                    } else {
                        review.state = stored;
                        review.reconciled = false;
                    }
                }
                Err(_) => {
                    review.persist_failed = true;
                    if review.state.is_none()
                        && let Some(payload) = payload_opt
                    {
                        review.state = Some(empty_review_state(payload));
                        review.reconciled = true;
                    } else if payload_opt.is_none() {
                        review.reconciled = false;
                    }
                }
            }
        }
        if let Some(cmd) = save_cmd {
            self.send(cmd);
        }
    }

    pub(super) fn on_walkthrough_review_saved(
        &mut self,
        run_id: String,
        name: String,
        seq: u64,
        error: Option<String>,
    ) {
        if let Some(active) = self.task_for_output(&run_id, &name) {
            let key = (run_id, name);
            let latest_seq = active
                .walkthrough
                .review_save_seqs
                .get(&key)
                .copied()
                .unwrap_or(0);
            if seq >= latest_seq {
                let review = active.walkthrough.reviews.entry(key).or_default();
                review.persist_failed = error.is_some();
            }
        }
    }

    pub(super) fn on_task_run_history_loaded(
        &mut self,
        repository: String,
        number: u64,
        result: Result<Vec<RunSummaryView>, String>,
    ) {
        let entry = self
            .board_ui
            .run_history
            .entry((repository, number))
            .or_default();
        entry.loading = false;
        match result {
            Ok(runs) => {
                entry.runs = Some(runs);
                entry.error = None;
            }
            Err(err) => {
                entry.error = Some(err.clone());
                self.push_toast(format!("Load run history: {err}"), true);
            }
        }
    }

    pub(super) fn on_merge_check_loaded(
        &mut self,
        repository: String,
        pull_number: u64,
        merge: PullRequestMergeCheckView,
    ) {
        if let Some(active) = self.task_for_pull(&repository, pull_number) {
            if let Some((pr, expected_head)) = &active.confirm_merge_pr
                && *pr == pull_number
            {
                if !merge.can.merge.allowed {
                    active.confirm_merge_pr = None;
                    active.merge_error =
                        Some(merge.refusal_message().unwrap_or_else(|| {
                            "Pull request cannot be merged right now.".to_owned()
                        }));
                } else if merge.head.as_deref() != Some(expected_head.as_str()) {
                    active.confirm_merge_pr = None;
                    active.merge_error = Some(
                        merge
                            .head
                            .as_deref()
                            .map(merge_head_moved)
                            .unwrap_or_else(|| "Head not recorded yet".to_owned()),
                    );
                } else if merge.method.is_none() {
                    active.confirm_merge_pr = None;
                    active.merge_error =
                        Some("Pull request cannot be merged right now.".to_owned());
                }
            }
            active.merges.insert(pull_number, merge.clone());
            active.merge = Some(merge);
        }
    }

    pub(super) fn on_merge_pull_finished(
        &mut self,
        repository: String,
        pull_number: u64,
        error: Option<String>,
    ) {
        let merging = self
            .all_tasks()
            .find(|task| task.key.repository == repository && task.merging_pr == Some(pull_number));
        if let Some(active) = merging {
            active.merging_pr = None;
            match &error {
                Some(msg) => {
                    active.merge_error = Some(msg.clone());
                }
                None => {
                    active.confirm_merge_pr = None;
                    active.merge_error = None;
                }
            }
        }
        match error {
            Some(msg) => self.push_toast(format!("Merge pull request: {msg}"), true),
            None => self.push_toast("Merge pull request".to_owned(), false),
        }
    }
}
