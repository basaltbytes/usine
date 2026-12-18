use super::super::MergeCan;
use serde::{Deserialize, Serialize};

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

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestMergedView {
    pub pull_request: u64,
    pub method: String,
    pub head: String,
    pub commit: String,
    pub branch_deleted: bool,
}
