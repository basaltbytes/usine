//! Backend event reducers for Tasks, pull-request file diffs, walkthrough outputs, and merges.

use rune::TextEdit;
use usine_rune_core::api::types::{
    FileChangesScope, FileChangesView, ItemView, PullRequestMergeCheckView, RunSummaryView,
    TaskRunsPageView, TaskView,
};
use usine_rune_core::commands::{AppCommand, TaskKey};
use usine_rune_core::walkthrough::{
    WalkthroughFileDiff, WalkthroughReviewState, decode_walkthrough, empty_review_state,
    reconcile_review_state,
};

use super::{AppState, Route, TaskState};

impl AppState {
    pub(super) fn on_task_loaded(
        &mut self,
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
    ) {
        let route_match = match &self.route {
            Route::TaskDetail {
                project,
                repository,
                number,
            } if *repository == key.repository
                && (*number == key.number || *number == task.number) =>
            {
                Some(project.clone())
            }
            _ => None,
        };
        if let Some(project) = route_match {
            let canonical_key = TaskKey {
                repository: task.repository.clone(),
                number: task.number,
            };
            if task.number != key.number || task.repository != key.repository {
                self.route = Route::TaskDetail {
                    project,
                    repository: canonical_key.repository.clone(),
                    number: canonical_key.number,
                };
            }
            let mut next = match self.active_task.take() {
                Some(prev)
                    if prev.key == key
                        || prev.key == canonical_key
                        || prev.task.as_ref().is_some_and(|t| {
                            t.repository == task.repository && t.number == task.number
                        }) =>
                {
                    TaskState {
                        key: canonical_key,
                        task: Some(task),
                        item: item.or(prev.item),
                        merge: merge.clone().or(prev.merge),
                        loading: false,
                        load_error: None,
                        ..prev
                    }
                }
                _ => TaskState::loaded(canonical_key, task, item, merge.clone()),
            };
            if let Some(m) = merge {
                next.merges.insert(m.pull_request, m);
            }
            // Head-moved auto-close guard for open merge confirmation dialog.
            if let Some((pr_num, expected_head)) = next.confirm_merge_pr.clone()
                && let Some(t) = &next.task
            {
                let current_open_head = t
                    .items
                    .iter()
                    .find(|i| i.number == pr_num && i.is_pull_request() && i.is_open())
                    .and_then(|i| i.pull_request.as_ref())
                    .map(|pr| pr.head.as_str());
                if current_open_head != Some(expected_head.as_str()) {
                    next.confirm_merge_pr = None;
                    if current_open_head.is_some() {
                        next.merge_error = Some(
                            "The pull request head moved. Review the new commits before you merge."
                                .to_owned(),
                        );
                    }
                }
            }
            if let Some(pr_num) = next.merging_pr
                && let Some(t) = &next.task
            {
                let still_open = t
                    .items
                    .iter()
                    .any(|i| i.number == pr_num && i.is_pull_request() && i.is_open());
                if !still_open || t.merges.iter().any(|m| m.pull_request == pr_num) {
                    next.merging_pr = None;
                }
            }
            // Clear stale_head markers now that the task snapshot has refreshed.
            for entry in next.pr_files.values_mut() {
                entry.stale_head = false;
            }
            self.active_task = Some(next);
            self.ensure_active_task_tab_loaded();
        }
    }

    pub(super) fn on_task_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == key.repository
            && (active.key.number == key.number
                || active.task.as_ref().is_some_and(|t| {
                    t.number == key.number || t.items.iter().any(|i| i.number == key.number)
                }))
        {
            active.item = Some(item);
        }
    }

    pub(super) fn on_task_load_failed(&mut self, key: TaskKey, error: String) {
        if let Some(active) = self.active_task.as_mut()
            && active.key == key
        {
            active.loading = false;
            if active.task.is_none() {
                active.load_error = Some(error);
            } else {
                self.push_toast(format!("Refresh task: {error}"), true);
            }
        }
    }

    pub(super) fn on_task_pr_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == key.repository
            && (active.key.number == key.number
                || active.task.as_ref().is_some_and(|t| {
                    t.number == key.number || t.items.iter().any(|i| i.number == key.number)
                }))
        {
            active.pr_item = Some(item);
        }
    }

    pub(super) fn on_task_runs_page_loaded(
        &mut self,
        key: TaskKey,
        result: Result<TaskRunsPageView, String>,
    ) {
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == key.repository
            && (active.key.number == key.number
                || active.task.as_ref().is_some_and(|t| t.number == key.number))
        {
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
        repository: String,
        pull_number: u64,
        range: (FileChangesScope, String, String),
        result: Result<FileChangesView, String>,
        stale_head: bool,
    ) {
        let (scope, base, head) = range;
        let mut refetch_key: Option<TaskKey> = None;
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == repository
        {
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
                .is_none_or(|(active_scope, active_base, active_head)| {
                    active_scope == scope && active_base == base && active_head == head
                });
            let cache_key = (pull_number, scope, base, head);
            match result {
                Ok(data) => {
                    if matches_active_compare || !active.pr_diff_states.contains_key(&pull_number) {
                        active.sync_pr_diff_state(pull_number, &data);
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
                refetch_key = Some(active.key.clone());
            }
        }
        if let Some(key) = refetch_key {
            self.send(AppCommand::OpenTask {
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
        if part == "result"
            && let Some(active) = self.active_task.as_mut()
        {
            let cache = active.run_texts.entry(run_id).or_default();
            cache.loading = false;
            match result {
                Ok(text) => {
                    cache.text = Some(text);
                    cache.error = None;
                }
                Err(err) => {
                    cache.error = Some(err);
                }
            }
        } else if part == "task"
            && let Ok(text) = result
            && let Some(active) = self.active_task.as_mut()
            && let Some((edit_rid, form)) = active.step_editing.as_mut()
            && *edit_rid == run_id
            && form.task_edit.text.is_empty()
        {
            form.task_edit = TextEdit::new(text);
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
        if let Some(active) = self.active_task.as_mut()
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
            active.recompute_open_file_diffs();
        }
        if let Some(cmd) = save_cmd {
            self.send(cmd);
        }
    }

    pub(super) fn on_project_blob_loaded(&mut self, sha: String, result: Result<String, String>) {
        if let Some(active) = self.active_task.as_mut() {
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
                let blob = active.walkthrough.file_blobs.entry(sha).or_default();
                blob.loading = false;
                match result {
                    Ok(text) => {
                        blob.text = Some(text);
                        blob.failed = false;
                    }
                    Err(_) => {
                        blob.failed = true;
                    }
                }
                active.recompute_open_file_diffs();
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
        if let Some(active) = self.active_task.as_mut()
            && active.task.as_ref().is_some_and(|t| {
                t.outputs
                    .iter()
                    .any(|o| o.run_id == run_id && o.name == name)
            })
        {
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
        if let Some(active) = self.active_task.as_mut()
            && active.task.as_ref().is_some_and(|t| {
                t.outputs
                    .iter()
                    .any(|o| o.run_id == run_id && o.name == name)
            })
        {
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
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == repository
        {
            let matches_task = active.key.number == pull_number
                || active
                    .task
                    .as_ref()
                    .is_some_and(|t| t.items.iter().any(|item| item.number == pull_number));
            if matches_task {
                if let Some((pr, expected_head)) = &active.confirm_merge_pr
                    && *pr == pull_number
                {
                    if !merge.can.merge.allowed {
                        active.confirm_merge_pr = None;
                        active.merge_error = Some(merge.refusal_message().unwrap_or_else(|| {
                            "Pull request cannot be merged right now.".to_owned()
                        }));
                    } else if merge.head.as_deref() != Some(expected_head.as_str()) {
                        active.confirm_merge_pr = None;
                        active.merge_error = Some(
                            "The pull request head moved. Review the new commits before you merge."
                                .to_owned(),
                        );
                    } else if merge.method.is_none() {
                        active.confirm_merge_pr = None;
                        active.merge_error = Some(
                            "Pull request cannot be merged right now.".to_owned(),
                        );
                    }
                }
                active.merges.insert(pull_number, merge.clone());
                active.merge = Some(merge);
            }
        }
    }

    pub(super) fn on_merge_pull_finished(
        &mut self,
        repository: String,
        pull_number: u64,
        error: Option<String>,
    ) {
        if let Some(active) = self.active_task.as_mut()
            && active.key.repository == repository
            && active.merging_pr == Some(pull_number)
        {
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
