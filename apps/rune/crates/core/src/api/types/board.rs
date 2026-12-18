//! Project, Kanban board, task detail, GitHub item, and pull-request merge DTOs.

use std::borrow::Cow;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    BoardTaskCan, ItemRef, MergeCan, ProjectCan, RunStateView, RunSummaryView, VerifiedIssueView,
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct CreatedIssue {
    pub repository: String,
    pub number: u64,
    pub url: String,
}

/// Returns whether a wire `item.kind` string represents a pull request (`"pr"` on the wire).
pub fn is_pr_kind(kind: &str) -> bool {
    kind.eq_ignore_ascii_case("pr")
        || kind.eq_ignore_ascii_case("pullrequest")
        || kind.eq_ignore_ascii_case("pull_request")
}

/// Returns whether a wire `LaneItemState` string represents an open issue or PR.
pub fn is_open_item_state(state: &str) -> bool {
    matches!(state, "issue-open" | "pr-open" | "open" | "OPEN")
}

/// Returns whether a wire `LaneItemState` string is a closed issue or closed/merged pull request.
pub fn is_settled_item_state(state: &str) -> bool {
    matches!(state, "issue-closed" | "pr-closed" | "pr-merged")
}

/// Returns a concise human label for a wire `LaneItemState` string.
pub fn display_item_state(state: &str) -> &str {
    match state {
        "issue-open" | "pr-open" => "Open",
        "issue-closed" | "pr-closed" => "Closed",
        "pr-merged" => "Merged",
        other => other,
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub repositories: Vec<String>,
    pub repository: String,
    pub status: String,
    #[serde(default)]
    pub runs: Option<Vec<RunSummaryView>>,
    #[serde(default)]
    pub board: BoardView,
    #[serde(default)]
    pub labels: Option<Vec<LabelView>>,
    #[serde(default)]
    pub preflight_findings: Vec<Value>,
    #[serde(default)]
    pub can: Option<ProjectCan>,
}

/// Derives the canonical `ProjectId` slug for a repository name (`owner/repo` -> `owner-repo`),
/// matching `packages/core/src/project.ts::repositoryProjectSlug`.
pub fn repository_project_slug(repository: &str) -> String {
    let mut out = String::with_capacity(repository.len());
    let mut prev_dash = true;
    for ch in repository.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
            out.push(lower);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "project".to_owned()
    } else {
        out
    }
}

impl ProjectView {
    pub fn project_id(&self) -> Cow<'_, str> {
        match self.id.as_deref() {
            Some(id) => Cow::Borrowed(id),
            None => Cow::Owned(repository_project_slug(&self.repository)),
        }
    }

    pub fn display_name(&self) -> &str {
        self.name
            .as_deref()
            .or(self.id.as_deref())
            .unwrap_or(&self.repository)
    }

    /// Merges lightweight `/api/views/navigation` project metadata and runs into `self` while
    /// preserving richer cached board lanes, failures, carded keys, and label colors.
    pub fn merge_shell(&mut self, shell: &Self) {
        self.id = shell.id.clone();
        self.name = shell.name.clone();
        self.repositories = shell.repositories.clone();
        self.repository = shell.repository.clone();
        self.status = shell.status.clone();
        if shell.runs.is_some() {
            self.runs = shell.runs.clone();
        }
        let incoming_has_cards = shell
            .board
            .lanes
            .iter()
            .any(|lane| !lane.items().is_empty());
        let existing_has_cards = self
            .board
            .lanes
            .iter()
            .any(|lane| !lane.items().is_empty());
        if (!shell.board.lanes.is_empty() && (incoming_has_cards || !existing_has_cards))
            || (self.board.lanes.is_empty() && !shell.board.failures.is_empty())
        {
            self.board = shell.board.clone();
        }
        if shell.labels.as_ref().is_some_and(|l| !l.is_empty()) {
            self.labels = shell.labels.clone();
        }
        self.preflight_findings = shell.preflight_findings.clone();
        if shell.can.is_some() {
            self.can = shell.can.clone();
        }
    }

    /// Returns `true` when any lane omits folded cards (`items` is empty while `total_items > 0`),
    /// as returned by the lightweight `/api/views/projects/:project/board` projection.
    pub fn has_unloaded_folded_lanes(&self) -> bool {
        self.board.lanes.iter().any(|lane| {
            lane.items().is_empty() && lane.total_items().is_some_and(|total| total > 0)
        })
    }
}

/// An item that could not be projected onto the board because its stored payload failed to decode.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardProjectionError {
    pub repository: String,
    pub item_key: String,
    pub message: String,
}

/// A label or item-state source that selects tasks into a board lane.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BoardLaneSource {
    Label { label: String },
    State { state: String },
    Unknown(Value),
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardView {
    #[serde(default)]
    pub lanes: Vec<BoardLaneView>,
    #[serde(default)]
    pub carded_item_keys: Option<Vec<String>>,
    #[serde(default)]
    pub failures: Vec<BoardProjectionError>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum BoardLaneView {
    #[serde(rename_all = "camelCase")]
    WritableBoardLane {
        id: String,
        name: String,
        #[serde(default)]
        sources: Vec<BoardLaneSource>,
        origin: String,
        #[serde(default)]
        labels: Vec<String>,
        #[serde(default)]
        items: Vec<BoardTaskView>,
        #[serde(default)]
        total_items: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    ReadOnlyBoardLane {
        id: String,
        name: String,
        #[serde(default)]
        sources: Vec<BoardLaneSource>,
        origin: String,
        #[serde(default)]
        items: Vec<BoardTaskView>,
        #[serde(default)]
        total_items: Option<u64>,
    },
}

impl BoardLaneView {
    pub fn id(&self) -> &str {
        match self {
            Self::WritableBoardLane { id, .. } | Self::ReadOnlyBoardLane { id, .. } => id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::WritableBoardLane { name, .. } | Self::ReadOnlyBoardLane { name, .. } => name,
        }
    }

    pub fn sources(&self) -> &[BoardLaneSource] {
        match self {
            Self::WritableBoardLane { sources, .. } | Self::ReadOnlyBoardLane { sources, .. } => {
                sources
            }
        }
    }

    pub fn origin(&self) -> &str {
        match self {
            Self::WritableBoardLane { origin, .. } | Self::ReadOnlyBoardLane { origin, .. } => {
                origin
            }
        }
    }

    pub fn labels(&self) -> &[String] {
        match self {
            Self::WritableBoardLane { labels, .. } => labels,
            Self::ReadOnlyBoardLane { .. } => &[],
        }
    }

    pub fn total_items(&self) -> Option<u64> {
        match self {
            Self::WritableBoardLane { total_items, .. }
            | Self::ReadOnlyBoardLane { total_items, .. } => *total_items,
        }
    }

    pub fn is_writable(&self) -> bool {
        matches!(self, Self::WritableBoardLane { .. })
    }

    pub fn items(&self) -> &[BoardTaskView] {
        match self {
            Self::WritableBoardLane { items, .. } | Self::ReadOnlyBoardLane { items, .. } => items,
        }
    }

    pub fn total_count(&self) -> usize {
        self.total_items()
            .map(|n| n as usize)
            .unwrap_or_else(|| self.items().len())
    }

    /// Returns whether every source of this lane selects settled (closed or merged) item states.
    pub fn is_closed_only(&self) -> bool {
        let sources = self.sources();
        !sources.is_empty()
            && sources
                .iter()
                .all(|s| matches!(s, BoardLaneSource::State { state } if is_settled_item_state(state)))
    }

    /// Alias kept for callers checking closed-only history lanes.
    pub fn is_history_lane(&self) -> bool {
        self.is_closed_only()
    }

    /// Returns whether the operator can fold this lane to a rail.
    pub fn is_foldable(&self) -> bool {
        self.origin() == "fallback" || self.is_closed_only()
    }

    /// Returns whether this lane starts folded by default (closed-only, or fallback with no open item).
    pub fn folds_by_default(&self) -> bool {
        self.is_closed_only()
            || (self.origin() == "fallback"
                && self.items().iter().all(|t| {
                    is_settled_item_state(&t.state)
                        && t.items.iter().all(|m| is_settled_item_state(&m.state))
                }))
    }
}

/// Orders lanes matching the web board: writable lanes first, then non-fallback read-only lanes,
/// then fallback lanes, preserving relative order within each bucket.
pub fn order_board_lanes(lanes: &[BoardLaneView]) -> Vec<BoardLaneView> {
    let mut ordered = Vec::with_capacity(lanes.len());
    ordered.extend(lanes.iter().filter(|l| l.is_writable()).cloned());
    ordered.extend(
        lanes
            .iter()
            .filter(|l| !l.is_writable() && l.origin() != "fallback")
            .cloned(),
    );
    ordered.extend(
        lanes
            .iter()
            .filter(|l| !l.is_writable() && l.origin() == "fallback")
            .cloned(),
    );
    ordered
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelView {
    pub name: String,
    pub color: Option<String>,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardItemLink {
    pub item_key: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub conflicting: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestRef {
    pub number: u64,
    pub url: String,
    pub state: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LoopStateEntry {
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub state: RunStateView,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPoolUsageView {
    pub pool: String,
    pub label: String,
    pub tokens: u64,
    #[serde(default)]
    pub cost: Option<CostView>,
    #[serde(default)]
    pub unpriced: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    #[serde(default)]
    pub duration_millis: u64,
    #[serde(default)]
    pub running_since: Vec<String>,
    #[serde(default)]
    pub unmeasured: u64,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub pools: Vec<TaskPoolUsageView>,
    #[serde(default)]
    pub cost: Option<CostView>,
}

impl UsageSummary {
    pub fn cost_unpriced(&self) -> bool {
        self.pools.iter().any(|p| p.unpriced)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CostView {
    pub usd: f64,
    #[serde(default)]
    pub estimate: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardTaskView {
    pub item_key: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub repository: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub items: Vec<BoardItemLink>,
    pub pull_request: Option<PullRequestRef>,
    #[serde(default)]
    pub run_count: u64,
    #[serde(default)]
    pub attempt_count: u64,
    #[serde(default)]
    pub run_context: Vec<RunSummaryView>,
    #[serde(default)]
    pub loop_states: Vec<LoopStateEntry>,
    pub run: Option<RunSummaryView>,
    #[serde(default)]
    pub needs_you: bool,
    #[serde(default)]
    pub conflicting: bool,
    #[serde(default)]
    pub loops: Vec<String>,
    #[serde(default)]
    pub usage: UsageSummary,
    #[serde(default)]
    pub can: Option<BoardTaskCan>,
}

impl BoardTaskView {
    pub fn is_pull_request(&self) -> bool {
        is_pr_kind(&self.kind)
    }

    /// Combines `run_context` and `run`, deduplicating by `id` (preserving the last occurrence)
    /// and sorting by `(opened_at, id)`.
    pub fn board_task_runs(&self) -> Vec<&RunSummaryView> {
        let mut by_id: HashMap<&str, &RunSummaryView> =
            HashMap::with_capacity(self.run_context.len() + usize::from(self.run.is_some()));
        for run in self.run_context.iter().chain(self.run.iter()) {
            by_id.insert(run.id.as_str(), run);
        }
        let mut runs: Vec<&RunSummaryView> = by_id.into_values().collect();
        runs.sort_by(|a, b| {
            (a.opened_at.as_str(), a.id.as_str()).cmp(&(b.opened_at.as_str(), b.id.as_str()))
        });
        runs
    }

    /// Returns the originating item of this task: the earliest `issue` by number, or else the
    /// earliest linked item by number.
    pub fn origin_item(&self) -> Option<&BoardItemLink> {
        self.items
            .iter()
            .filter(|item| item.kind == "issue")
            .min_by_key(|item| item.number)
            .or_else(|| self.items.iter().min_by_key(|item| item.number))
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneItemsPage {
    pub items: Vec<BoardTaskView>,
    pub total: u64,
    pub next_offset: Option<u64>,
}

pub type TaskDetailView = TaskView;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCommentRunRef {
    pub id: String,
    pub repository: String,
    pub item_key: String,
    #[serde(rename = "loop")]
    pub loop_name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCommentView {
    pub run_id: String,
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub posted_at: Option<String>,
    #[serde(default)]
    pub attempt_ended_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskAttemptChangesView {
    pub run_id: String,
    pub attempt_id: String,
    pub number: u64,
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub pull_request: u64,
    pub base: String,
    pub head: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunLaneView {
    pub run_id: String,
    #[serde(default)]
    pub lane: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOutputView {
    pub run_id: String,
    pub attempt_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub output_type: String,
    #[serde(default)]
    pub commit: Option<String>,
    pub size: u64,
    pub created_at: String,
    #[serde(default)]
    pub pruned_at: Option<String>,
    pub item: u64,
    #[serde(default)]
    pub pull_request: Option<u64>,
    #[serde(default)]
    pub stale: bool,
}

/// Originating run and source item that opened a task's issue (`#1670`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskOpenedByView {
    pub run_id: String,
    pub item: ItemRef,
}

/// Verified issue opened by an agent during a task's run (`#1670`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskIssueLinkView {
    pub run_id: String,
    pub issue: VerifiedIssueView,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub repository: String,
    pub number: u64,
    pub title: String,
    pub current: String,
    pub lane: TaskLaneRef,
    #[serde(default)]
    pub needs_you: bool,
    #[serde(default)]
    pub items: Vec<TaskItemView>,
    #[serde(default)]
    pub runs: Vec<RunSummaryView>,
    #[serde(default)]
    pub runs_total: Option<u64>,
    #[serde(default)]
    pub comment_runs: Vec<TaskCommentRunRef>,
    #[serde(default)]
    pub opened_by: Option<TaskOpenedByView>,
    #[serde(default)]
    pub issues: Vec<TaskIssueLinkView>,
    #[serde(default)]
    pub comments: Vec<TaskCommentView>,
    #[serde(default)]
    pub attempt_changes: Vec<TaskAttemptChangesView>,
    #[serde(default)]
    pub run_lanes: Vec<TaskRunLaneView>,
    #[serde(default)]
    pub outputs: Vec<TaskOutputView>,
    #[serde(default)]
    pub merges: Vec<TaskMergeView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TaskLaneRef {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskItemView {
    pub item_key: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub conflicting: bool,
    pub pull_request: Option<TaskPullRequestMeta>,
}

impl TaskItemView {
    pub fn is_pull_request(&self) -> bool {
        self.pull_request.is_some() || is_pr_kind(&self.kind)
    }

    pub fn is_open(&self) -> bool {
        is_open_item_state(&self.state)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TaskPullRequestMeta {
    pub base: String,
    pub head: String,
    pub checks: Option<String>,
    pub review: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMergeView {
    pub pull_request: u64,
    pub method: String,
    pub head: String,
    pub commit: String,
    pub merged_by: String,
    pub merged_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ItemEntryCursor {
    pub entry: u64,
    pub offset: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemView {
    pub item_key: String,
    pub repository: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    #[serde(default)]
    pub labels: Vec<String>,
    pub author: Option<String>,
    #[serde(default)]
    pub entries: Vec<ItemEntryView>,
    #[serde(default)]
    pub entries_total: u64,
    #[serde(default)]
    pub omitted: u64,
    #[serde(default)]
    pub next: Option<ItemEntryCursor>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ItemEntryView {
    pub entry: u64,
    pub kind: String,
    pub author: Option<String>,
    pub at: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    pub text: String,
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub length: u64,
}

/// Typed reason why usine refuses to merge a pull request.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum MergeRefusalView {
    HeadMoved {
        #[serde(default)]
        expected: String,
        #[serde(default)]
        actual: String,
    },
    PullRequestNotOpen {
        #[serde(default)]
        state: String,
    },
    DraftPullRequest,
    ReleasePullRequest {
        #[serde(default)]
        branch: String,
        #[serde(default)]
        pattern: String,
    },
    MergeConflict,
    MergeabilityUnknown,
    ChecksMissing,
    ChecksPending,
    ChecksFailed,
    #[serde(rename_all = "camelCase")]
    AttemptRunning {
        #[serde(default)]
        run_id: String,
        #[serde(default)]
        state: String,
    },
    MergeMethodNotAllowed {
        #[serde(default)]
        method: String,
    },
    #[serde(other)]
    Unknown,
}

impl MergeRefusalView {
    /// Returns a concise one-sentence explanation matching `@usine/core`'s `mergeRefusalMessage`.
    pub fn label(&self) -> String {
        match self {
            Self::HeadMoved { expected, actual } => {
                let exp: String = expected.chars().take(7).collect();
                let act: String = actual.chars().take(7).collect();
                format!(
                    "The head moved from {exp} to {act}. Read the new commits before you merge."
                )
            }
            Self::PullRequestNotOpen { state } => format!("The pull request is {state}."),
            Self::DraftPullRequest => "The pull request is a draft.".to_owned(),
            Self::ReleasePullRequest { branch, pattern } => format!(
                "The branch {branch} matches the release branch pattern {pattern}, which usine never merges."
            ),
            Self::MergeConflict => "The pull request conflicts with its base.".to_owned(),
            Self::MergeabilityUnknown => {
                "GitHub is still checking whether the pull request can merge. Try again in a moment."
                    .to_owned()
            }
            Self::ChecksMissing => "No check has reported on the head yet.".to_owned(),
            Self::ChecksPending => "Checks on the head are still running.".to_owned(),
            Self::ChecksFailed => "A check on the head failed.".to_owned(),
            Self::AttemptRunning { run_id, state } => {
                if state == "Queued" {
                    format!("An attempt is about to start on the task, in run {run_id}.")
                } else {
                    format!("An attempt is running on the task, in run {run_id}.")
                }
            }
            Self::MergeMethodNotAllowed { method } => format!(
                "The repository setting names the {method} method, which the repository doesn't allow."
            ),
            Self::Unknown => "Pull request cannot be merged right now.".to_owned(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestMergeCheckView {
    pub pull_request: u64,
    #[serde(default)]
    pub head: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub can: MergeCan,
}

impl PullRequestMergeCheckView {
    /// Returns whether the member may merge this pull request now.
    pub fn can_merge(&self) -> bool {
        self.can.merge.allowed && self.head.is_some()
    }

    /// Returns the plain-text refusal explanation when merging is refused.
    pub fn refusal_message(&self) -> Option<String> {
        self.can.merge.reason_plain()
    }
}

/// Selection scope for reading pull request or attempt changed files.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
pub enum FileChangesScope {
    PullRequestFiles,
    CommitRangeFiles,
}

impl FileChangesScope {
    pub fn as_query_str(self) -> &'static str {
        match self {
            Self::PullRequestFiles => "PullRequestFiles",
            Self::CommitRangeFiles => "CommitRangeFiles",
        }
    }
}

/// Patch content for one changed file returned by `pullRequestFiles`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FilePatchView {
    Text {
        text: String,
        #[serde(default)]
        truncated: bool,
    },
    Omitted,
}

/// One changed file in a pull request or commit range.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFileView {
    pub path: String,
    #[serde(default)]
    pub old_path: Option<String>,
    pub status: String,
    #[serde(default)]
    pub additions: u64,
    #[serde(default)]
    pub deletions: u64,
    pub patch: FilePatchView,
    #[serde(default)]
    pub test: bool,
    #[serde(default)]
    pub generated: bool,
}

/// Commit-pinned file changes returned by `GET /api/projects/:project/pull-requests/:repository/:item/files`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangesView {
    pub base: String,
    pub head: String,
    #[serde(default)]
    pub files: Vec<ChangedFileView>,
    #[serde(default)]
    pub files_truncated: bool,
    #[serde(default)]
    pub total: Option<u64>,
    #[serde(default)]
    pub next_offset: Option<u64>,
}

/// One page of task runs returned by `GET /api/projects/:owner/:repo/tasks/:item/runs`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRunsPageView {
    #[serde(default)]
    pub runs: Vec<RunSummaryView>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub next_offset: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestMergedView {
    pub pull_request: u64,
    pub method: String,
    pub head: String,
    pub commit: String,
    pub branch_deleted: bool,
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::api::types::AgentBrain;

    fn sample_link(kind: &str, number: u64, state: &str) -> BoardItemLink {
        BoardItemLink {
            item_key: format!("acme/repo#{number}"),
            kind: kind.to_owned(),
            number,
            title: format!("Item #{number}"),
            url: format!("https://github.com/acme/repo/issues/{number}"),
            state: state.to_owned(),
            labels: Vec::new(),
            conflicting: false,
        }
    }

    fn sample_run(id: &str, opened_at: &str, state: &str) -> RunSummaryView {
        RunSummaryView {
            id: id.to_owned(),
            item_key: "acme/repo#1".to_owned(),
            loop_name: "proj/work".to_owned(),
            repository: "acme/repo".to_owned(),
            agent: "worker".to_owned(),
            agent_brain: AgentBrain::default(),
            state: RunStateView::from(state),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            provider_retry: None,
            machine_wait: None,
            loop_paused: false,
            opened_at: opened_at.to_owned(),
            closed_at: None,
            attempts: Vec::new(),
            approval: None,
            approval_reason: None,
            run_again: None,
            pull_request_url: None,
            failure_unresolved: false,
            can: crate::api::types::RunCan::default(),
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        }
    }

    fn sample_task(state: &str, items: Vec<BoardItemLink>) -> BoardTaskView {
        BoardTaskView {
            item_key: "acme/repo#1".to_owned(),
            kind: "issue".to_owned(),
            number: 1,
            title: "Task".to_owned(),
            url: "https://github.com/acme/repo/issues/1".to_owned(),
            state: state.to_owned(),
            repository: "acme/repo".to_owned(),
            labels: Vec::new(),
            items,
            pull_request: None,
            run_count: 0,
            attempt_count: 0,
            run_context: Vec::new(),
            loop_states: Vec::new(),
            run: None,
            needs_you: false,
            conflicting: false,
            loops: Vec::new(),
            usage: UsageSummary::default(),
            can: None,
        }
    }

    #[test]
    fn board_lane_source_and_projection_error_deserialize_from_wire() {
        let view: BoardView = serde_json::from_value(json!({
            "lanes": [
                {
                    "_tag": "WritableBoardLane",
                    "id": "todo",
                    "name": "Todo",
                    "sources": [{ "label": "ready" }],
                    "origin": "authored",
                    "labels": ["ready"],
                    "items": []
                },
                {
                    "_tag": "ReadOnlyBoardLane",
                    "id": "done",
                    "name": "Done",
                    "sources": [{ "state": "issue-closed" }, { "state": "pr-merged" }],
                    "origin": "authored",
                    "items": [],
                    "totalItems": 14
                }
            ],
            "failures": [
                {
                    "_tag": "BoardProjectionError",
                    "repository": "acme/repo",
                    "itemKey": "acme/repo#9",
                    "message": "corrupt payload"
                }
            ]
        }))
        .expect("deserialize board");

        assert_eq!(view.failures.len(), 1);
        assert_eq!(view.failures[0].item_key, "acme/repo#9");
        assert_eq!(view.lanes[0].labels(), &["ready".to_owned()]);
        assert!(view.lanes[1].labels().is_empty());
        assert_eq!(view.lanes[1].total_items(), Some(14));
        assert!(!view.lanes[0].is_closed_only());
        assert!(view.lanes[1].is_closed_only());
        assert!(view.lanes[1].is_foldable());
        assert!(view.lanes[1].folds_by_default());
    }

    #[test]
    fn fallback_lane_folds_by_default_only_when_every_item_is_settled() {
        let settled_fallback = BoardLaneView::ReadOnlyBoardLane {
            id: "unmapped".to_owned(),
            name: "Unmapped".to_owned(),
            sources: Vec::new(),
            origin: "fallback".to_owned(),
            items: vec![sample_task(
                "pr-merged",
                vec![sample_link("issue", 1, "issue-closed"), sample_link("pr", 2, "pr-merged")],
            )],
            total_items: None,
        };
        assert!(settled_fallback.is_foldable());
        assert!(settled_fallback.folds_by_default());

        let open_member_fallback = BoardLaneView::ReadOnlyBoardLane {
            id: "unmapped".to_owned(),
            name: "Unmapped".to_owned(),
            sources: Vec::new(),
            origin: "fallback".to_owned(),
            items: vec![sample_task(
                "pr-merged",
                vec![sample_link("issue", 1, "issue-open"), sample_link("pr", 2, "pr-merged")],
            )],
            total_items: None,
        };
        assert!(open_member_fallback.is_foldable());
        assert!(!open_member_fallback.folds_by_default());
    }

    #[test]
    fn order_board_lanes_groups_writable_then_readonly_then_fallback() {
        let lanes = vec![
            BoardLaneView::ReadOnlyBoardLane {
                id: "fallback".to_owned(),
                name: "Fallback".to_owned(),
                sources: Vec::new(),
                origin: "fallback".to_owned(),
                items: Vec::new(),
                total_items: None,
            },
            BoardLaneView::ReadOnlyBoardLane {
                id: "done".to_owned(),
                name: "Done".to_owned(),
                sources: vec![BoardLaneSource::State { state: "pr-merged".to_owned() }],
                origin: "authored".to_owned(),
                items: Vec::new(),
                total_items: None,
            },
            BoardLaneView::WritableBoardLane {
                id: "todo".to_owned(),
                name: "Todo".to_owned(),
                sources: vec![BoardLaneSource::Label { label: "todo".to_owned() }],
                origin: "authored".to_owned(),
                labels: vec!["todo".to_owned()],
                items: Vec::new(),
                total_items: None,
            },
            BoardLaneView::WritableBoardLane {
                id: "doing".to_owned(),
                name: "Doing".to_owned(),
                sources: vec![BoardLaneSource::Label { label: "doing".to_owned() }],
                origin: "authored".to_owned(),
                labels: vec!["doing".to_owned()],
                items: Vec::new(),
                total_items: None,
            },
        ];
        let ordered = order_board_lanes(&lanes);
        let ids: Vec<&str> = ordered.iter().map(BoardLaneView::id).collect();
        assert_eq!(ids, vec!["todo", "doing", "done", "fallback"]);
    }

    #[test]
    fn board_task_runs_dedups_and_sorts_and_origin_prefers_earliest_issue() {
        let mut task = sample_task(
            "pr-open",
            vec![
                sample_link("pr", 12, "pr-open"),
                sample_link("issue", 20, "issue-open"),
                sample_link("issue", 5, "issue-open"),
            ],
        );
        task.run_context = vec![
            sample_run("r-2", "2026-12-08T02:00:00Z", "Failed"),
            sample_run("r-1", "2026-12-08T01:00:00Z", "Succeeded"),
        ];
        task.run = Some(sample_run("r-2", "2026-12-08T02:00:00Z", "Running"));

        let runs = task.board_task_runs();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].id, "r-1");
        assert_eq!(runs[1].id, "r-2");
        assert_eq!(runs[1].state, "Running");

        assert_eq!(task.origin_item().map(|i| i.number), Some(5));

        let pr_only = sample_task(
            "pr-open",
            vec![sample_link("pr", 30, "pr-open"), sample_link("pr", 12, "pr-open")],
        );
        assert_eq!(pr_only.origin_item().map(|i| i.number), Some(12));
    }

    #[test]
    fn merge_refusal_file_changes_task_fields_and_usage_pools_deserialize() {
        let refusal: MergeRefusalView = serde_json::from_value(json!({
            "_tag": "HeadMoved",
            "expected": "1234567890abcdef",
            "actual": "fedcba0987654321"
        }))
        .expect("head moved");
        assert!(refusal.label().contains("1234567"));
        assert!(refusal.label().contains("fedcba0"));

        let running: MergeRefusalView = serde_json::from_value(json!({
            "_tag": "AttemptRunning",
            "runId": "run-9",
            "state": "Queued"
        }))
        .expect("attempt running");
        assert!(running.label().contains("about to start"));

        let unknown: MergeRefusalView =
            serde_json::from_value(json!({ "_tag": "FutureRefusal" })).expect("unknown");
        assert_eq!(unknown, MergeRefusalView::Unknown);

        let files: FileChangesView = serde_json::from_value(json!({
            "base": "aaaa",
            "head": "bbbb",
            "files": [
                {
                    "path": "src/lib.rs",
                    "oldPath": null,
                    "status": "modified",
                    "additions": 2,
                    "deletions": 1,
                    "patch": { "kind": "text", "text": "@@ -1 +1,2 @@\n-old\n+new\n+more", "truncated": false },
                    "test": false,
                    "generated": false
                },
                {
                    "path": "assets/logo.png",
                    "oldPath": null,
                    "status": "added",
                    "additions": 0,
                    "deletions": 0,
                    "patch": { "kind": "omitted" },
                    "test": false,
                    "generated": false
                }
            ],
            "filesTruncated": false
        }))
        .expect("file changes");
        assert_eq!(files.files.len(), 2);
        assert!(matches!(files.files[0].patch, FilePatchView::Text { truncated: false, .. }));
        assert_eq!(files.files[1].patch, FilePatchView::Omitted);

        let usage: UsageSummary = serde_json::from_value(json!({
            "durationMillis": 1000,
            "tokens": 500,
            "pools": [
                { "pool": "planA", "label": "Plan A", "tokens": 500, "cost": null, "unpriced": true }
            ]
        }))
        .expect("usage summary");
        assert!(usage.cost_unpriced());

        let task: TaskView = serde_json::from_value(json!({
            "repository": "acme/repo",
            "number": 7,
            "title": "Fix it",
            "current": "acme/repo#7",
            "lane": { "id": "doing", "name": "Doing" },
            "commentRuns": [{ "id": "run-1", "repository": "acme/repo", "itemKey": "acme/repo#7", "loop": "proj/work" }],
            "comments": [{ "runId": "run-1", "kind": "comment", "url": "https://github.com/acme/repo/issues/7#issuecomment-1", "postedAt": "2026-12-09T01:00:00Z", "attemptEndedAt": null }],
            "attemptChanges": [{ "runId": "run-1", "attemptId": "att-1", "number": 1, "loop": "proj/work", "pullRequest": 8, "base": "aaa", "head": "bbb" }],
            "runLanes": [{ "runId": "run-1", "lane": "Doing" }],
            "outputs": [{ "runId": "run-1", "attemptId": "att-1", "name": "walkthrough", "type": "balade.walkthrough", "commit": "bbb", "size": 128, "createdAt": "2026-12-09T01:05:00Z", "prunedAt": null, "item": 7, "pullRequest": 8, "stale": false }]
        }))
        .expect("task view");
        assert_eq!(task.comment_runs.len(), 1);
        assert_eq!(task.comments.len(), 1);
        assert_eq!(task.attempt_changes.len(), 1);
        assert_eq!(task.run_lanes.len(), 1);
        assert_eq!(task.outputs.len(), 1);
        assert_eq!(task.outputs[0].output_type, "balade.walkthrough");
    }

    #[test]
    fn merge_check_can_task_issues_opened_by_and_navigation_project_decode() {
        let refused_check: PullRequestMergeCheckView = serde_json::from_value(json!({
            "pullRequest": 42,
            "method": null,
            "head": null,
            "can": {
                "merge": {
                    "allowed": false,
                    "reason": {
                        "code": "merge.draft",
                        "data": {},
                        "message": "Pull request \\#42 is still a draft\\."
                    }
                }
            }
        }))
        .expect("refused merge check");
        assert!(!refused_check.can_merge());
        assert_eq!(refused_check.head, None);
        assert_eq!(
            refused_check.refusal_message().as_deref(),
            Some("Pull request #42 is still a draft.")
        );

        let allowed_check: PullRequestMergeCheckView = serde_json::from_value(json!({
            "pullRequest": 42,
            "method": "squash",
            "head": "abc1234",
            "can": { "merge": { "allowed": true } }
        }))
        .expect("allowed merge check");
        assert!(allowed_check.can_merge());
        assert_eq!(allowed_check.head.as_deref(), Some("abc1234"));
        assert_eq!(allowed_check.refusal_message(), None);

        // Navigation project omits `board` and carries `can`.
        let nav_project: ProjectView = serde_json::from_value(json!({
            "id": "core",
            "name": "Core",
            "repository": "acme/core",
            "status": "active",
            "can": {
                "createEntity": { "loop": { "allowed": true }, "label": { "allowed": false } },
                "converse": { "allowed": true }
            }
        }))
        .expect("nav project");
        assert!(nav_project.board.lanes.is_empty());
        let pcan = nav_project.can.expect("project can");
        assert!(pcan.create_entity.loop_entity.allowed);
        assert!(!pcan.create_entity.label.allowed);
        assert!(pcan.converse.allowed);

        // TaskView decodes `#1670` `openedBy` and `issues`.
        let task: TaskView = serde_json::from_value(json!({
            "repository": "acme/core",
            "number": 99,
            "title": "Fix Sentry crash",
            "current": "acme/core#99",
            "lane": { "id": "todo", "name": "Todo" },
            "openedBy": {
                "runId": "run-open-1",
                "item": {
                    "key": "sentry:12345",
                    "source": "sentry",
                    "stream": "issue",
                    "label": "SENTRY-42",
                    "url": "https://sentry.io/issues/12345"
                }
            },
            "issues": [{
                "runId": "run-work-2",
                "issue": {
                    "_tag": "Issue",
                    "number": 105,
                    "url": "https://github.com/acme/core/issues/105",
                    "title": "Follow-up cleanup",
                    "at": "2026-12-12T07:00:00Z"
                }
            }]
        }))
        .expect("task with provenance");
        let opened = task.opened_by.expect("opened_by");
        assert_eq!(opened.run_id, "run-open-1");
        assert_eq!(opened.item.source, "sentry");
        assert_eq!(opened.item.label, "SENTRY-42");
        assert_eq!(task.issues.len(), 1);
        assert_eq!(task.issues[0].issue.number, 105);
        assert_eq!(task.issues[0].issue.title, "Follow-up cleanup");
    }
}
