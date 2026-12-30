//! Backend event reducers for board moves, Tasks, pull-request file diffs, walkthrough outputs, and
//! merges.

use usine_rune_core::api::types::{
    FileChangesView, ItemView, PullRequestMergeCheckView, RunSummaryView, TaskRunsPageView,
    TaskView,
};
use usine_rune_core::commands::{AppCommand, FileComparison, MergeOrigin, ReadError, TaskKey};
use usine_rune_core::walkthrough::decode_walkthrough;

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
            self.settle_moves(&project);
        }
    }

    /// Shows the task that the server answered with on the page `key`, which asked for it. A prefetch
    /// has no page yet.
    pub(super) fn on_task_loaded(
        &mut self,
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
        etag: Option<String>,
    ) {
        self.settle_moves_of_task(&task);
        let page = self.route.task_key().filter(|page| page.same_as(&key));
        let on_screen = page.is_some();
        let shown = self.active_task.take_if(|page| page.key.same_as(&key));
        let mut next = match shown.or_else(|| self.take_kept_task(&key)) {
            Some(kept) => kept.reloaded(task, item, merge),
            None => TaskState::loaded(page.unwrap_or(key), task, item, merge),
        };
        next.etag = etag;
        if on_screen {
            next.updated.clone_from(&self.refresh.last_updated);
            self.active_task = Some(next);
            self.ensure_active_task_tab_loaded();
            self.close_settled_refusal();
        } else {
            next.updated = Some(super::super::refresh::local_time());
            self.keep_task(next);
        }
    }

    pub(super) fn on_task_item_loaded(&mut self, key: TaskKey, item: ItemView) {
        if let Some(active) = self.task_for_update(&key) {
            active.description_errors.remove(&item.number);
            let task = active.task.as_ref();
            if task.is_none_or(|task| task.number == item.number) {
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
                repository: key.repository,
                number: key.number,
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
        self.load_run_results();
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
        if let Some(active) = self.task_for_update(&comparison.task) {
            active.answered(&Pending::Files(cache_key.clone()));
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
        page: &TaskKey,
        run_id: String,
        part: String,
        result: Result<String, String>,
    ) {
        let Some(task) = self.task_for_update(page) else {
            tracing::info!(
                ?page,
                run_id,
                part,
                "Dropped the text of a page that is gone"
            );
            return;
        };
        if part == "result" {
            let asked = Pending::RunText(run_id.clone());
            if !task.answered(&asked) && !task.run_texts.contains_key(&run_id) {
                return;
            }
            let cache = task.run_texts.entry(run_id).or_default();
            match result {
                Ok(text) => {
                    cache.text = Some(text);
                    cache.error = None;
                }
                Err(err) => cache.error = Some(err),
            }
        } else if part == "task"
            && let Ok(text) = result
            && let Some((run, form)) = &mut task.step_editing
            && *run == run_id
            && form.task_edit.text.is_empty()
        {
            form.fill(text);
        }
    }

    pub(super) fn on_step_output_loaded(
        &mut self,
        page: &TaskKey,
        run_id: String,
        name: String,
        result: Result<serde_json::Value, String>,
        pruned: bool,
    ) {
        let theme = self.theme.clone();
        let mut page = self.task_for_update(page);
        if let Some(page) = &mut page {
            page.answered(&Pending::Output(run_id.clone(), name.clone()));
        }
        if let Some(active) = page
            && let Some(output) = active.task.as_ref().and_then(|t| {
                t.outputs
                    .iter()
                    .find(|o| o.run_id == run_id && o.name == name)
            })
        {
            let is_walkthrough = crate::ui::task_detail::outputs::is_walkthrough_output(output);
            let key = (run_id.clone(), name.clone());
            let cache = active.outputs_cache.entry(key).or_default();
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
            active.recompute_open_file_diffs(&theme);
        }
        self.reconcile_walkthrough_marks((run_id, name));
    }

    pub(super) fn on_project_blob_loaded(
        &mut self,
        page: &TaskKey,
        sha: String,
        result: Result<String, String>,
    ) {
        let theme = self.theme.clone();
        let Some(active) = self.task_for_update(page) else {
            tracing::info!(?page, sha, "Dropped the file of a page that is gone");
            return;
        };
        active.answered(&Pending::Blob(sha.clone()));
        let blob = active.walkthrough.file_blobs.entry(sha).or_default();
        match result {
            Ok(text) => {
                blob.text = Some(text);
                blob.failed = false;
            }
            Err(_) => blob.failed = true,
        }
        active.recompute_open_file_diffs(&theme);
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

    pub(super) fn on_merge_check(
        &mut self,
        page: &TaskKey,
        pull_number: u64,
        check: MergeCheck,
        origin: MergeOrigin,
    ) {
        if let Some(active) = self.task_for_update(page) {
            if let MergeOrigin::Operator(request) = origin {
                let pull = pull_number;
                let current = active.answered(&Pending::MergeCheck { pull, request });
                if !current && active.checks_merge_of(pull) {
                    tracing::info!(
                        task = ?page,
                        pull_request = pull,
                        request,
                        reason = "The page waits for a newer check of the operator",
                        "Skipped the answer to a merge check"
                    );
                    return;
                }
            }
            active.record_merge_check(pull_number, check);
        }
        self.close_settled_refusal();
    }

    pub(super) fn on_merge_check_dropped(&mut self, page: &TaskKey, pull: u64, request: u64) {
        if let Some(active) = self.task_for_update(page) {
            active.answered(&Pending::MergeCheck { pull, request });
        }
        self.close_settled_refusal();
    }

    pub(super) fn on_merge_pull_finished(
        &mut self,
        page: &TaskKey,
        pull_number: u64,
        error: Option<String>,
    ) {
        if let Some(active) = self.task_that_asked(page, &Pending::Merge(pull_number)) {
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
