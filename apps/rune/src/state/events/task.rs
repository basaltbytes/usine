//! Backend event reducers for board moves, Tasks, pull-request file diffs, walkthrough outputs, and
//! merges.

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

use crate::state::task::files_key;
use crate::state::{AppState, BoardMovePhase, MergeCheck, Pending, TaskState};

impl AppState {
    pub(super) fn on_board_move_finished(
        &mut self,
        project: String,
        item_key: String,
        error: Option<String>,
    ) {
        if let Some(msg) = error {
            if let Some(list) = self.board_ui.moves.get_mut(&project) {
                list.retain(|m| m.item_key != item_key);
                if list.is_empty() {
                    self.board_ui.moves.remove(&project);
                }
            }
            self.board_ui
                .move_errors
                .insert(project.clone(), msg.clone());
            self.push_toast(format!("Move item: {msg}"), true);
            self.send(AppCommand::SelectProject(project));
        } else {
            self.board_ui.move_errors.remove(&project);
            if let Some(list) = self.board_ui.moves.get_mut(&project)
                && let Some(mv) = list.iter_mut().find(|m| m.item_key == item_key)
            {
                mv.phase = BoardMovePhase::Syncing;
            }
            if let Some(proj) = self.projects.get(&project).cloned() {
                self.board_ui.reconcile_moves(&proj, &self.folded_lanes);
            }
        }
    }

    /// Shows a read of a task on its page, whichever number the read or the page went by. Returns
    /// whether another tab is selected.
    pub(super) fn on_task_loaded(
        &mut self,
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
        etag: Option<String>,
    ) -> bool {
        let canonical = TaskKey {
            repository: task.repository.clone(),
            number: task.number,
        };
        let names = self.other_names(&key, &task);
        for name in &names {
            self.join_pages(name, &canonical);
        }
        let shown = self.active_task.take_if(|page| page.key == canonical);
        let on_screen = shown.is_some();
        let mut next = match shown.or_else(|| self.take_kept_task(&canonical)) {
            Some(kept) => kept.reloaded(canonical.clone(), task, item, merge),
            None => TaskState::loaded(canonical.clone(), task, item, merge),
        };
        next.etag = etag;
        if on_screen {
            next.updated.clone_from(&self.refresh.last_updated);
            self.active_task = Some(next);
        } else {
            next.updated = Some(super::super::refresh::local_time());
            self.recent.put_task(next);
        }
        let selected = self.join_tabs(&names, &canonical);
        self.go_on_loading(&canonical);
        selected
    }

    /// Reads what the tab of `task` still needs, if that task is on screen.
    fn go_on_loading(&mut self, task: &TaskKey) {
        let shown = self.active_task.as_ref();
        if shown.is_some_and(|page| page.key == *task) {
            self.ensure_active_task_tab_loaded();
        }
    }

    /// Joins the page of `key` with the task `canonical`, which keeps what a later read showed. A
    /// page that has no read of it yet goes on loading. Returns whether another tab is selected.
    pub(in crate::state) fn on_task_renamed(&mut self, key: &TaskKey, canonical: &TaskKey) -> bool {
        self.join_pages(key, canonical);
        let selected = self.join_tabs(std::slice::from_ref(key), canonical);
        self.go_on_loading(canonical);
        selected
    }

    pub(super) fn on_task_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.task_for_update(&key) {
            active.description_errors.remove(&item.number);
            if item.number == active.key.number {
                active.item = Some(item);
            } else {
                active.pr_item.get_or_insert(item);
            }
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
        offset: u64,
        result: Result<TaskRunsPageView, String>,
    ) {
        let Some(active) = self.task_that_asked(&key, &Pending::Runs(offset)) else {
            tracing::info!(
                ?key,
                offset,
                "Dropped the runs of a page that no longer waits"
            );
            return;
        };
        let page = match result {
            Ok(page) => page,
            Err(err) => {
                active.runs_error = Some(err.clone());
                self.push_toast(format!("Load more runs: {err}"), true);
                return;
            }
        };
        active.runs_error = None;
        let Some(task) = active.task.as_mut() else {
            return;
        };
        let listed = task.runs.len() as u64;
        if listed < offset {
            tracing::info!(
                ?key,
                offset,
                listed,
                "Read the runs again from the end of a shorter list"
            );
            let command = AppCommand::LoadMoreTaskRuns {
                repository: task.repository.clone(),
                number: task.number,
                offset: listed,
            };
            if active.ask(Pending::Runs(listed)) {
                self.send(command);
            }
            return;
        }
        for run in page.runs {
            if !task.runs.iter().any(|existing| existing.id == run.id) {
                task.runs.push(run);
            }
        }
        task.runs_total = Some(page.total);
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
        let asked = Pending::Files(cache_key.clone());
        let waited = self.task_that_asked(&comparison.task, &asked);
        let page = waited.map(|page| page.key.clone());
        let page = page.unwrap_or_else(|| self.address_of(&comparison.task));
        if let Some(active) = self.task_for_update(&page) {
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
                    cache.stale_head = stale_head;
                    cache.data = Some(data);
                    cache.error = None;
                }
                Err(err) => {
                    let cache = active.pr_files.entry(cache_key).or_default();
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
        self.place_comments();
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
            let asked = Pending::RunText(run_id.clone());
            for task in self.all_tasks() {
                if !task.answered(&asked) && !task.run_texts.contains_key(&run_id) {
                    continue;
                }
                let cache = task.run_texts.entry(run_id.clone()).or_default();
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
        let asked = Pending::Output(run_id.clone(), name.clone());
        if let Some(active) = self.task_for_output(&run_id, &name, &asked)
            && let Some(output) = active.task.as_ref().and_then(|t| {
                t.outputs
                    .iter()
                    .find(|o| o.run_id == run_id && o.name == name)
            })
        {
            let is_walkthrough = crate::ui::task_detail::outputs::is_walkthrough_output(output);
            let key = (run_id.clone(), name.clone());
            let cache = active.outputs_cache.entry(key.clone()).or_default();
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
        let asked = Pending::Blob(sha.clone());
        for active in self.all_tasks() {
            let belongs = active.answered(&asked)
                || active.walkthrough.file_blobs.contains_key(&sha)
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
        let asked = Pending::ReviewMarks(run_id.clone(), name.clone());
        if let Some(active) = self.task_for_output(&run_id, &name, &asked) {
            let key = (run_id.clone(), name.clone());
            let payload_opt = active
                .outputs_cache
                .get(&key)
                .and_then(|c| c.decoded_walkthrough.as_ref())
                .and_then(|r| r.as_ref().ok());
            let review = active.walkthrough.reviews.entry(key).or_default();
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
        if let Some(active) = self.task_with_output(&run_id, &name) {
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
            active.record_merge_check(pull_number, MergeCheck::Checked(merge));
        }
    }

    pub(super) fn on_merge_check_failed(
        &mut self,
        repository: &str,
        pull_number: u64,
        error: String,
    ) {
        if let Some(active) = self.task_for_pull(repository, pull_number) {
            active.record_merge_check(pull_number, MergeCheck::Failed(error));
        }
    }

    pub(super) fn on_merge_pull_finished(
        &mut self,
        repository: String,
        pull_number: u64,
        error: Option<String>,
    ) {
        let asked = Pending::Merge(pull_number);
        let merging = self
            .all_tasks()
            .find(|page| page.key.repository == repository && page.waits_for(&asked));
        if let Some(active) = merging {
            active.answered(&asked);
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
