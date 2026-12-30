use super::super::{ItemRef, RunSummaryView, VerifiedIssueView};
use super::{TaskOpeningView, is_open_item_state, is_pr_kind};
use serde::{Deserialize, Serialize};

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
    /// The runs that opened the task's issues, which `runs` includes.
    #[serde(default)]
    pub openings: Vec<TaskOpeningView>,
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

impl TaskView {
    /// Whether `number` is the task or one of its items.
    pub fn goes_by(&self, number: u64) -> bool {
        self.number == number || self.items.iter().any(|item| item.number == number)
    }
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
