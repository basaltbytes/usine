//! Task detail, pull-request file caches, step output caches, and Walkthrough viewer UI state.

mod pending;

use std::collections::{BTreeSet, HashMap, HashSet};

use crate::theme::UsineTheme;
use crate::ui::components::code_lines::{HunkLine, diff_spans, with_word_changes};
use rune::Span;
use rune_kit::diff::{DiffMode, DiffState};
use rune_kit::syntax::lang_for_path;
use usine_rune_core::api::types::{
    FileChangesScope, FileChangesView, ItemView, PullRequestMergeCheckView, TaskItemView, TaskView,
};
use usine_rune_core::commands::{AppCommand, FileComparison, ReadError, TaskKey};
use usine_rune_core::walkthrough::{
    Block, CodeView, FileContentResolution, GapExpansion, SplitDiffRow, UnifiedDiffRow,
    WalkthroughDecodeError, WalkthroughFile, WalkthroughFileDiff, WalkthroughPayload,
    WalkthroughReviewState, build_file_diff_rows, decode_walkthrough, resolve_file_contents,
};

use super::merge::merge_head_moved;
use super::{AppState, MergeCheck, MergeConfirmation, Route, RunEditFormState};
pub use pending::Pending;

/// Active tab on the `TaskDetail` screen (matching `apps/web`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskTab {
    Walkthrough,
    Result,
    Files,
    Issue,
}

/// Which commit range is selected in a pull request's `Files` tab compare picker.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrCompareChoice {
    WholePullRequest,
    Attempt {
        attempt_id: String,
        base: String,
        head: String,
    },
}

/// A pull request and the comparison of its files: scope, base, and head.
pub type PrFilesKey = (u64, FileChangesScope, String, String);

pub(super) fn files_key(comparison: &FileComparison) -> PrFilesKey {
    (
        comparison.pull_number,
        comparison.scope,
        comparison.base.clone(),
        comparison.head.clone(),
    )
}

/// Cached PR or commit-range file diff payload.
#[derive(Clone, Debug, Default)]
pub struct PrFilesCache {
    pub data: Option<FileChangesView>,
    pub error: Option<String>,
    pub stale_head: bool,
}

/// Cached lazy-fetched run text (`GET /api/runs/:id/text/:part`).
#[derive(Clone, Debug, Default)]
pub struct RunTextCache {
    pub text: Option<String>,
    pub error: Option<String>,
}

/// Cached step output JSON (`GET /api/runs/:id/outputs/:name`) with one-shot walkthrough AST
/// decode.
#[derive(Clone, Debug, Default)]
pub struct StepOutputCache {
    pub value: Option<serde_json::Value>,
    pub decoded_walkthrough: Option<Result<WalkthroughPayload, WalkthroughDecodeError>>,
    pub error: Option<String>,
    pub pruned: bool,
}

impl StepOutputCache {
    /// Builds a loaded cache entry and decodes its walkthrough payload once (for scenes and tests).
    pub fn from_walkthrough_json(value: serde_json::Value) -> Self {
        let decoded = decode_walkthrough(&value);
        Self {
            value: Some(value),
            decoded_walkthrough: Some(decoded),
            error: None,
            pruned: false,
        }
    }
}

/// Precomputed content resolution and unified/split diff rows for an expanded walkthrough file.
#[derive(Clone, Debug)]
pub struct CachedFileDiff {
    pub resolved: FileContentResolution,
    pub unified_rows: Vec<UnifiedDiffRow>,
    pub split_rows: Vec<SplitDiffRow>,
    /// Both layouts share these spans through the unified row index.
    pub spans: Vec<Vec<Span>>,
}

/// Resolves file contents and builds unified + split diff rows for one expanded walkthrough file.
pub fn compute_cached_file_diff(
    file: &WalkthroughFile,
    file_blobs: &HashMap<String, BlobLoadCache>,
    expansions: &HashMap<usize, GapExpansion>,
    theme: &UsineTheme,
) -> CachedFileDiff {
    let blob_sha = match &file.diff {
        Some(WalkthroughFileDiff::Omitted { new_blob, .. }) => new_blob.as_deref(),
        _ => None,
    };
    let blob_cache = blob_sha.and_then(|sha| file_blobs.get(sha));
    let loaded_blob = blob_cache.and_then(|b| b.text.as_deref());
    let blob_failed = blob_cache.is_some_and(|b| b.failed);
    let resolved = resolve_file_contents(file, loaded_blob, blob_failed);
    let (unified_rows, split_rows) = match &file.diff {
        Some(diff) if !diff.unified().trim().is_empty() => {
            build_file_diff_rows(diff.unified(), &resolved, expansions)
        }
        _ => (Vec::new(), Vec::new()),
    };
    let lines = unified_rows.iter().map(|row| match row {
        UnifiedDiffRow::Added { text, .. } => HunkLine::Added(text),
        UnifiedDiffRow::Removed { text, .. } => HunkLine::Removed(text),
        UnifiedDiffRow::Context { text, .. } => HunkLine::Context(text),
        UnifiedDiffRow::HunkHeader(_) | UnifiedDiffRow::HunkGap(_) => HunkLine::Boundary,
        UnifiedDiffRow::Meta(_) => HunkLine::Meta,
    });
    let spans = diff_spans(lang_for_path(&file.path), lines, theme);
    let spans = unified_rows
        .iter()
        .zip(spans)
        .map(|(row, spans)| match row {
            UnifiedDiffRow::Added {
                text, highlights, ..
            } => with_word_changes(
                text,
                spans,
                highlights,
                theme.colors.run_succeeded.alpha(0.26),
            ),
            UnifiedDiffRow::Removed {
                text, highlights, ..
            } => with_word_changes(text, spans, highlights, theme.colors.run_failed.alpha(0.26)),
            _ => spans,
        })
        .collect();
    CachedFileDiff {
        spans,
        resolved,
        unified_rows,
        split_rows,
    }
}

/// Diff presentation mode inside a walkthrough file browser row.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WalkthroughDiffMode {
    #[default]
    Unified,
    Split,
}

/// Lazy-fetched git blob text cache keyed by blob SHA for walkthrough file context expansion.
#[derive(Clone, Debug, Default)]
pub struct BlobLoadCache {
    pub text: Option<String>,
    pub failed: bool,
}

/// Loaded and reconciled review-mark state for one walkthrough `(run_id, name)`.
#[derive(Clone, Debug, Default)]
pub struct WalkthroughReviewCache {
    pub ready: bool,
    pub reconciled: bool,
    pub state: Option<WalkthroughReviewState>,
    pub persist_failed: bool,
    pub reset_sections: Vec<String>,
    pub reset_files: Vec<String>,
    pub reset_dismissed: bool,
}

/// Interactive viewer UI state for the `Walkthrough` tab on `TaskDetail`.
#[derive(Clone, Debug, Default)]
pub struct WalkthroughUiState {
    pub active_section: Option<String>,
    pub hide_reviewed: bool,
    pub revealed_sections: BTreeSet<String>,
    pub picker_open: bool,
    pub reviews: HashMap<(String, String), WalkthroughReviewCache>,
    pub review_save_seqs: HashMap<(String, String), u64>,
    pub file_blobs: HashMap<String, BlobLoadCache>,
    pub expanded_file_groups: HashSet<String>,
    pub expanded_files: HashSet<String>,
    pub file_diff_modes: HashMap<String, WalkthroughDiffMode>,
    pub file_gap_expansions: HashMap<String, HashMap<usize, GapExpansion>>,
    pub file_diff_cache: HashMap<String, CachedFileDiff>,
    pub code_views: HashMap<String, CodeView>,
    pub code_collapsed: HashMap<String, bool>,
    pub diagram_hover: crate::ui::task_detail::walkthrough::diagram::DiagramHoverStore,
}

impl WalkthroughUiState {
    /// Clears transient per-walkthrough expansion, diff, code-view, and focus state when switching
    /// to a different walkthrough output while preserving `hide_reviewed`, cached reviews, and
    /// `review_save_seqs`.
    pub fn reset_for_walkthrough_switch(&mut self) {
        self.active_section = None;
        self.revealed_sections.clear();
        self.expanded_file_groups.clear();
        self.expanded_files.clear();
        self.file_diff_modes.clear();
        self.file_gap_expansions.clear();
        self.file_diff_cache.clear();
        self.code_views.clear();
        self.code_collapsed.clear();
        self.diagram_hover.clear();
    }
}

#[derive(Debug)]
pub struct TaskState {
    pub etag: Option<String>,
    pub updated: Option<String>,
    pub preview: Option<super::TaskPreview>,
    /// The address of the page: the number that it was opened under. [`Self::task`] can have another
    /// number, when this one is a pull request of it.
    pub key: TaskKey,
    /// Every request beside the task that has no answer yet.
    pending: HashSet<Pending>,
    pub task: Option<TaskView>,
    pub item: Option<ItemView>,
    pub pr_item: Option<ItemView>,
    /// The latest merge check of each pull request, by its number.
    pub merge_checks: HashMap<u64, MergeCheck>,
    pub loading: bool,
    pub load_error: Option<ReadError>,
    pub description_errors: HashMap<u64, String>,
    pub active_tab: Option<TaskTab>,
    pub selected_walkthrough: Option<String>,
    pub walkthrough: WalkthroughUiState,
    pub move_menu_open: bool,
    pub confirm_merge_pr: Option<MergeConfirmation>,
    pub merge_error: Option<String>,
    pub body_expanded: bool,
    pub expanded_pr_changes: HashSet<u64>,
    pub selected_pr_files: Option<u64>,
    pub pr_compare: HashMap<u64, PrCompareChoice>,
    pub pr_files: HashMap<PrFilesKey, PrFilesCache>,
    pub review: super::review::TaskReview,
    pub pr_diff_states: HashMap<u64, DiffState>,
    /// The comparison that each of `pr_diff_states` holds.
    pr_diff_sources: HashMap<u64, PrFilesKey>,
    pub diff_mode: DiffMode,
    pub diff_wrap: bool,
    pub expanded_diff_files: HashSet<String>,
    pub run_texts: HashMap<String, RunTextCache>,
    pub expanded_step_details: HashSet<String>,
    pub step_menu_run: Option<String>,
    pub step_editing: Option<(String, RunEditFormState)>,
    pub step_confirm_cancel: Option<String>,
    pub outputs_cache: HashMap<(String, String), StepOutputCache>,
    pub runs_error: Option<String>,
}

impl TaskState {
    pub fn loading(key: TaskKey) -> Self {
        Self {
            etag: None,
            updated: None,
            preview: None,
            key,
            pending: HashSet::new(),
            task: None,
            item: None,
            pr_item: None,
            merge_checks: HashMap::new(),
            loading: true,
            load_error: None,
            description_errors: HashMap::new(),
            active_tab: None,
            selected_walkthrough: None,
            walkthrough: WalkthroughUiState::default(),
            move_menu_open: false,
            confirm_merge_pr: None,
            merge_error: None,
            body_expanded: false,
            expanded_pr_changes: HashSet::new(),
            selected_pr_files: None,
            pr_compare: HashMap::new(),
            pr_files: HashMap::new(),
            review: Default::default(),
            pr_diff_states: HashMap::new(),
            pr_diff_sources: HashMap::new(),
            diff_mode: DiffMode::Unified,
            diff_wrap: false,
            expanded_diff_files: HashSet::new(),
            run_texts: HashMap::new(),
            expanded_step_details: HashSet::new(),
            step_menu_run: None,
            step_editing: None,
            step_confirm_cancel: None,
            outputs_cache: HashMap::new(),
            runs_error: None,
        }
    }

    /// Closes what is open over the page.
    pub(super) fn close_popovers(&mut self) {
        self.move_menu_open = false;
        self.confirm_merge_pr = None;
        self.step_menu_run = None;
        self.step_confirm_cancel = None;
        self.walkthrough.picker_open = false;
    }

    /// Goes back to the time before the first read, with the text and the choices of the operator.
    pub(super) fn forget_read(&mut self) {
        let old = std::mem::replace(self, Self::loading(self.key.clone()));
        *self = Self {
            active_tab: old.active_tab,
            selected_walkthrough: old.selected_walkthrough,
            walkthrough: WalkthroughUiState {
                picker_open: false,
                reviews: HashMap::new(),
                ..old.walkthrough
            },
            body_expanded: old.body_expanded,
            expanded_pr_changes: old.expanded_pr_changes,
            selected_pr_files: old.selected_pr_files,
            pr_compare: old.pr_compare,
            review: old.review,
            diff_mode: old.diff_mode,
            diff_wrap: old.diff_wrap,
            expanded_diff_files: old.expanded_diff_files,
            expanded_step_details: old.expanded_step_details,
            step_editing: old.step_editing,
            ..Self::loading(old.key)
        };
        self.review.leave();
    }

    pub fn loaded(
        key: TaskKey,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
    ) -> Self {
        let merge_checks = merge
            .map(|check| (check.pull_request, MergeCheck::Checked(check)))
            .into_iter()
            .collect();
        Self {
            etag: None,
            updated: None,
            preview: None,
            key,
            task: Some(task),
            item,
            pr_item: None,
            merge_checks,
            loading: false,
            ..Self::loading(TaskKey {
                repository: String::new(),
                number: 0,
            })
        }
    }

    /// Takes a new read of the task, and keeps how the operator left the page.
    pub(super) fn reloaded(
        self,
        task: TaskView,
        item: Option<ItemView>,
        merge: Option<PullRequestMergeCheckView>,
    ) -> Self {
        let mut next = Self {
            item: item.or(self.item),
            loading: false,
            load_error: None,
            preview: None,
            ..self
        };
        if let Some(merge) = merge {
            next.record_merge_check(merge.pull_request, MergeCheck::Checked(merge));
        }
        if let Some(confirmation) = &next.confirm_merge_pr {
            let open = task.items.iter().find(|i| {
                i.number == confirmation.pull_number && i.is_pull_request() && i.is_open()
            });
            let head = open
                .and_then(|i| i.pull_request.as_ref())
                .map(|pr| &pr.head);
            if head != Some(&confirmation.head) {
                next.merge_error = head.map(|head| merge_head_moved(head)).or(next.merge_error);
                next.confirm_merge_pr = None;
            }
        }
        if let Some(pull) = next.merging() {
            let still_open = task
                .items
                .iter()
                .any(|i| i.number == pull && i.is_pull_request() && i.is_open());
            if !still_open || task.merges.iter().any(|m| m.pull_request == pull) {
                next.answered(&Pending::Merge(pull));
            }
        }
        // The new read has the heads that the files are compared with.
        for files in next.pr_files.values_mut() {
            files.stale_head = false;
        }
        // A pull request that got an issue is now the second description of the page.
        if let Some(old) = next.item.take_if(|item| item.number != task.number) {
            next.pr_item.get_or_insert(old);
        }
        next.task = Some(task);
        next.sync_moved_diffs();
        next
    }

    /// The task that the page shows, or `None` while an error or a preview takes its place.
    pub fn shown_task(&self) -> Option<&TaskView> {
        let missing = matches!(self.load_error, Some(ReadError::NotFound));
        self.task.as_ref().filter(|_| !missing)
    }

    /// The files of a comparison, unless **Files** shows a refresh, a read, or an error in their
    /// place.
    pub fn ready_files(&self, comparison: &PrFilesKey) -> Option<&FileChangesView> {
        let files = self.pr_files.get(comparison)?;
        let waits = self.waits_for(&Pending::Files(comparison.clone()));
        let ready = !files.stale_head && !waits && files.error.is_none();
        files.data.as_ref().filter(|_| ready)
    }

    /// Fills the diff of each pull request whose comparison changed from the files that are already
    /// there. No read follows that would do it.
    fn sync_moved_diffs(&mut self) {
        let items = self.task.iter().flat_map(|task| &task.items);
        let moved: Vec<_> = items
            .filter(|item| item.is_pull_request())
            .filter_map(|pull| {
                let meta = pull.pull_request.as_ref()?;
                let (scope, base, head) =
                    crate::ui::task_detail::files::resolve_pr_compare(self, pull.number, meta);
                let key = (pull.number, scope, base, head);
                if self.pr_diff_sources.get(&pull.number) == Some(&key) {
                    return None;
                }
                let files = self.pr_files.get(&key)?.data.clone()?;
                Some((key, files))
            })
            .collect();
        for (key, files) in moved {
            tracing::info!(task = ?self.key, comparison = ?key, "Showing the kept files of a moved pull request");
            self.sync_pr_diff_state(key, &files);
        }
    }

    /// Builds or refreshes the virtualized [`DiffState`] of the pull request in `key` from
    /// `changes`, the files of that comparison, applying persisted `diff_mode`, `diff_wrap`, and
    /// per-file collapse states.
    pub fn sync_pr_diff_state(&mut self, key: PrFilesKey, changes: &FileChangesView) {
        let pull_number = key.0;
        let total_files = changes.files.len();
        let expanded_flags: Vec<bool> = changes
            .files
            .iter()
            .map(|file| {
                crate::ui::task_detail::diff::is_file_expanded(
                    self,
                    pull_number,
                    &changes.base,
                    &changes.head,
                    file,
                    total_files,
                )
            })
            .collect();
        let file_diffs = crate::ui::task_detail::diff::file_changes_to_file_diffs(changes);
        let diff_mode = self.diff_mode;
        let diff_wrap = self.diff_wrap;
        let state = self.pr_diff_states.entry(pull_number).or_default();
        state.set_mode(diff_mode);
        state.set_wrap(diff_wrap);
        state.set_files(file_diffs);
        self.pr_diff_sources.insert(pull_number, key);
        for (idx, expanded) in expanded_flags.into_iter().enumerate() {
            state.set_collapsed(idx, !expanded);
        }
    }

    /// Recomputes cached diff resolution and rows for every currently expanded walkthrough file so
    /// `view()` hits `file_diff_cache` in O(1) without re-patching or re-running word-diff.
    pub fn recompute_open_file_diffs(&mut self, theme: &UsineTheme) {
        self.walkthrough.file_diff_cache.clear();
        if self.walkthrough.expanded_files.is_empty() {
            return;
        }
        let Some(task) = self.task.as_ref() else {
            return;
        };
        let Some(wt_key) = crate::ui::task_detail::outputs::active_walkthrough_target(task, self)
        else {
            return;
        };
        let Some(Ok(payload)) = self
            .outputs_cache
            .get(&wt_key)
            .and_then(|c| c.decoded_walkthrough.as_ref())
        else {
            return;
        };

        let by_path: HashMap<&str, &WalkthroughFile> =
            payload.files.iter().map(|f| (f.path.as_str(), f)).collect();
        let empty_expansions = HashMap::new();

        for (s_idx, section) in payload.sections.iter().enumerate() {
            for (b_idx, block) in section.blocks.iter().enumerate() {
                let Block::Files { paths, groups } = block else {
                    continue;
                };
                let block_key = format!("wt-block-{s_idx}-{b_idx}");
                for (g_idx, group) in groups.iter().enumerate() {
                    for (p_idx, path) in group.paths.iter().enumerate() {
                        let file_key = format!("{block_key}:g{g_idx}:{p_idx}:{path}");
                        if self.walkthrough.expanded_files.contains(&file_key)
                            && let Some(&file) = by_path.get(path.as_str())
                        {
                            let expansions = self
                                .walkthrough
                                .file_gap_expansions
                                .get(&file_key)
                                .unwrap_or(&empty_expansions);
                            let cached = compute_cached_file_diff(
                                file,
                                &self.walkthrough.file_blobs,
                                expansions,
                                theme,
                            );
                            self.walkthrough.file_diff_cache.insert(file_key, cached);
                        }
                    }
                }
                for (p_idx, path) in paths.iter().enumerate() {
                    let file_key = format!("{block_key}:p{p_idx}:{path}");
                    if self.walkthrough.expanded_files.contains(&file_key)
                        && let Some(&file) = by_path.get(path.as_str())
                    {
                        let expansions = self
                            .walkthrough
                            .file_gap_expansions
                            .get(&file_key)
                            .unwrap_or(&empty_expansions);
                        let cached = compute_cached_file_diff(
                            file,
                            &self.walkthrough.file_blobs,
                            expansions,
                            theme,
                        );
                        self.walkthrough.file_diff_cache.insert(file_key, cached);
                    }
                }
            }
        }
    }
}

impl AppState {
    /// Saves the review marks of a walkthrough. The server keeps one set of them for each member, so
    /// every page that shows the walkthrough gets the marks, and the next save has them all.
    pub fn save_review_marks(
        &mut self,
        run_id: String,
        name: String,
        state: WalkthroughReviewState,
    ) {
        let key = (run_id, name);
        let saves = self.all_tasks();
        let saves = saves.filter_map(|page| page.walkthrough.review_save_seqs.get(&key).copied());
        let seq = saves.max().unwrap_or_default().saturating_add(1);
        for page in self.all_tasks() {
            let walkthrough = &mut page.walkthrough;
            if let Some(review) = walkthrough.reviews.get_mut(&key)
                && review.ready
            {
                review.state = Some(state.clone());
                walkthrough.review_save_seqs.insert(key.clone(), seq);
            }
        }
        let (run_id, name) = key;
        self.send(AppCommand::SaveWalkthroughReview {
            run_id,
            name,
            seq,
            state,
        });
    }

    /// Auto-dispatches lazy payloads for the currently active `TaskDetail` tab (`Walkthrough` or
    /// `Files`) once `TaskLoaded` delivers a task snapshot or fresh PR heads.
    pub(super) fn ensure_active_task_tab_loaded(&mut self) {
        let project_id = match &self.route {
            Route::TaskDetail { project, .. } => project.clone(),
            _ => return,
        };
        let Some(active) = self.active_task.as_ref() else {
            return;
        };
        let Some(task) = active.task.as_ref() else {
            return;
        };
        let tab = crate::ui::task_detail::resolve_active_tab(task, active.active_tab);
        match tab {
            TaskTab::Walkthrough => {
                if let Some((run_id, name)) =
                    crate::ui::task_detail::outputs::active_walkthrough_target(task, active)
                {
                    let key = (run_id.clone(), name.clone());
                    let need_output = !active.outputs_cache.contains_key(&key);
                    let need_review = !active.walkthrough.reviews.contains_key(&key);
                    if need_output {
                        crate::ui::task_detail::outputs::dispatch_step_output(
                            self,
                            run_id.clone(),
                            name.clone(),
                            false,
                        );
                    }
                    if need_review {
                        crate::ui::task_detail::outputs::dispatch_walkthrough_review(
                            self, run_id, name, false,
                        );
                    }
                }
            }
            TaskTab::Files => {
                let prs: Vec<(u64, FileChangesScope, String, String)> = {
                    let all_prs: Vec<&TaskItemView> =
                        task.items.iter().filter(|i| i.is_pull_request()).collect();
                    let single_pr = all_prs.len() == 1;
                    all_prs
                        .into_iter()
                        .filter(|pr| {
                            single_pr
                                || active.selected_pr_files == Some(pr.number)
                                || active.expanded_pr_changes.contains(&pr.number)
                        })
                        .filter_map(|pr| {
                            let meta = pr.pull_request.as_ref()?;
                            let (scope, base, head) =
                                crate::ui::task_detail::files::resolve_pr_compare(
                                    active, pr.number, meta,
                                );
                            let key = (pr.number, scope, base.clone(), head.clone());
                            // Only auto-fetch keys that have never been requested yet (prevents
                            // infinite 409 loops when GitHub hasn't polled a new head yet).
                            (!active.pr_files.contains_key(&key))
                                .then_some((pr.number, scope, base, head))
                        })
                        .collect()
                };
                let repo = task.repository.clone();
                let needs_lookup = active.review.needs_lookup();
                for (pr_num, scope, base, head) in prs {
                    crate::ui::task_detail::files::dispatch_pr_files(
                        self,
                        &project_id,
                        &repo,
                        pr_num,
                        scope,
                        base,
                        head,
                        false,
                    );
                }
                // Files that were already there can have filled the diff behind another page.
                self.place_comments();
                if needs_lookup {
                    self.load_task_review();
                }
            }
            TaskTab::Result | TaskTab::Issue => {}
        }
    }
}
