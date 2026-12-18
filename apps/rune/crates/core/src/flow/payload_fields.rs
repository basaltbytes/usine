//! CEL payload field catalog and completion helpers per loop trigger stream.

use crate::flow::model::FlowStream;

/// One CEL payload path available in loop conditions, priority, approval, and prompt templates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PayloadField {
    pub path: &'static str,
    pub description: &'static str,
    pub group: &'static str,
}

const REPO_FIELDS: &[PayloadField] = &[
    PayloadField {
        path: "repo",
        description: "Repository context object",
        group: "repo",
    },
    PayloadField {
        path: "repo.name",
        description: "Full repository name (`owner/name`)",
        group: "repo",
    },
    PayloadField {
        path: "repo.owner",
        description: "Repository owner login",
        group: "repo",
    },
    PayloadField {
        path: "repo.url",
        description: "Repository web URL",
        group: "repo",
    },
];

const ISSUE_FIELDS: &[PayloadField] = &[
    PayloadField {
        path: "item",
        description: "Issue payload object",
        group: "item",
    },
    PayloadField {
        path: "item.number",
        description: "Issue number",
        group: "item",
    },
    PayloadField {
        path: "item.title",
        description: "Issue title",
        group: "item",
    },
    PayloadField {
        path: "item.body",
        description: "Issue Markdown body",
        group: "item",
    },
    PayloadField {
        path: "item.url",
        description: "Issue web URL",
        group: "item",
    },
    PayloadField {
        path: "item.state",
        description: "Issue state (`OPEN` or `CLOSED`)",
        group: "item",
    },
    PayloadField {
        path: "item.stateReason",
        description: "Issue close reason, or null",
        group: "item",
    },
    PayloadField {
        path: "item.createdAt",
        description: "ISO 8601 creation timestamp",
        group: "item",
    },
    PayloadField {
        path: "item.updatedAt",
        description: "ISO 8601 last-update timestamp",
        group: "item",
    },
    PayloadField {
        path: "item.closedAt",
        description: "ISO 8601 close timestamp, or null",
        group: "item",
    },
    PayloadField {
        path: "item.author",
        description: "Issue author object, or null",
        group: "item.author",
    },
    PayloadField {
        path: "item.author.login",
        description: "Issue author login",
        group: "item.author",
    },
    PayloadField {
        path: "item.issueType",
        description: "Issue type object, or null",
        group: "item.issueType",
    },
    PayloadField {
        path: "item.issueType.name",
        description: "Issue type name",
        group: "item.issueType",
    },
    PayloadField {
        path: "item.milestone",
        description: "Milestone object, or null",
        group: "item.milestone",
    },
    PayloadField {
        path: "item.milestone.title",
        description: "Milestone title",
        group: "item.milestone",
    },
    PayloadField {
        path: "item.labels",
        description: "Issue labels connection",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.totalCount",
        description: "Total label count",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes",
        description: "List of label objects",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes[0]",
        description: "Label object at index",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes[0].name",
        description: "Label name at index",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labelEvents",
        description: "Map from label name to last label event",
        group: "item",
    },
    PayloadField {
        path: "item.assignees",
        description: "Issue assignees connection",
        group: "item.assignees",
    },
    PayloadField {
        path: "item.assignees.totalCount",
        description: "Total assignee count",
        group: "item.assignees",
    },
    PayloadField {
        path: "item.assignees.nodes",
        description: "List of assignee actors",
        group: "item.assignees",
    },
    PayloadField {
        path: "item.assignees.nodes[0]",
        description: "Assignee actor at index",
        group: "item.assignees",
    },
    PayloadField {
        path: "item.assignees.nodes[0].login",
        description: "Assignee login at index",
        group: "item.assignees",
    },
    PayloadField {
        path: "item.comments",
        description: "Issue comments connection",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.totalCount",
        description: "Total comment count",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes",
        description: "List of issue comments",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0]",
        description: "Issue comment at index",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].author",
        description: "Comment author object, or null",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].author.login",
        description: "Comment author login",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].body",
        description: "Comment Markdown body",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].createdAt",
        description: "Comment creation timestamp",
        group: "item.comments",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences",
        description: "Pull requests referencing this issue",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.totalCount",
        description: "Total linked pull request count",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes",
        description: "List of linked pull requests",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes[0]",
        description: "Linked pull request at index",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes[0].number",
        description: "Linked pull request number",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes[0].state",
        description: "Linked pull request state",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes[0].isDraft",
        description: "Whether the linked pull request is a draft",
        group: "item.closedByPullRequestsReferences",
    },
    PayloadField {
        path: "item.closedByPullRequestsReferences.nodes[0].url",
        description: "Linked pull request URL",
        group: "item.closedByPullRequestsReferences",
    },
];

const PR_FIELDS: &[PayloadField] = &[
    PayloadField {
        path: "item",
        description: "Pull request payload object",
        group: "item",
    },
    PayloadField {
        path: "item.number",
        description: "Pull request number",
        group: "item",
    },
    PayloadField {
        path: "item.title",
        description: "Pull request title",
        group: "item",
    },
    PayloadField {
        path: "item.body",
        description: "Pull request Markdown body",
        group: "item",
    },
    PayloadField {
        path: "item.url",
        description: "Pull request web URL",
        group: "item",
    },
    PayloadField {
        path: "item.state",
        description: "Pull request state (`OPEN`, `CLOSED`, or `MERGED`)",
        group: "item",
    },
    PayloadField {
        path: "item.isDraft",
        description: "Whether the pull request is a draft",
        group: "item",
    },
    PayloadField {
        path: "item.merged",
        description: "Whether the pull request has been merged",
        group: "item",
    },
    PayloadField {
        path: "item.createdAt",
        description: "ISO 8601 creation timestamp",
        group: "item",
    },
    PayloadField {
        path: "item.updatedAt",
        description: "ISO 8601 last-update timestamp",
        group: "item",
    },
    PayloadField {
        path: "item.mergedAt",
        description: "ISO 8601 merge timestamp, or null",
        group: "item",
    },
    PayloadField {
        path: "item.author",
        description: "Pull request author object, or null",
        group: "item.author",
    },
    PayloadField {
        path: "item.author.login",
        description: "Pull request author login",
        group: "item.author",
    },
    PayloadField {
        path: "item.baseRefName",
        description: "Target base branch name",
        group: "item",
    },
    PayloadField {
        path: "item.baseRefOid",
        description: "Target base commit SHA, or null",
        group: "item",
    },
    PayloadField {
        path: "item.headRefName",
        description: "Source head branch name",
        group: "item",
    },
    PayloadField {
        path: "item.headRefOid",
        description: "Source head commit SHA",
        group: "item",
    },
    PayloadField {
        path: "item.additions",
        description: "Added line count",
        group: "item",
    },
    PayloadField {
        path: "item.deletions",
        description: "Deleted line count",
        group: "item",
    },
    PayloadField {
        path: "item.changedFiles",
        description: "Changed file count",
        group: "item",
    },
    PayloadField {
        path: "item.reviewDecision",
        description: "Overall review decision (`APPROVED`, `CHANGES_REQUESTED`, etc.), or null",
        group: "item",
    },
    PayloadField {
        path: "item.mergeable",
        description: "Mergeability (`MERGEABLE`, `CONFLICTING`, or `UNKNOWN`)",
        group: "item",
    },
    PayloadField {
        path: "item.mergeStateStatus",
        description: "Detailed GitHub merge state status",
        group: "item",
    },
    PayloadField {
        path: "item.statusCheckRollup",
        description: "Combined CI check rollup, or null",
        group: "item.statusCheckRollup",
    },
    PayloadField {
        path: "item.statusCheckRollup.state",
        description: "Combined CI state (`SUCCESS`, `FAILURE`, `PENDING`, etc.)",
        group: "item.statusCheckRollup",
    },
    PayloadField {
        path: "item.labels",
        description: "Pull request labels connection",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.totalCount",
        description: "Total label count",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes",
        description: "List of label objects",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes[0]",
        description: "Label object at index",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labels.nodes[0].name",
        description: "Label name at index",
        group: "item.labels",
    },
    PayloadField {
        path: "item.labelEvents",
        description: "Map from label name to last label event",
        group: "item",
    },
    PayloadField {
        path: "item.reviewRequests",
        description: "Pending review requests connection",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviewRequests.totalCount",
        description: "Total pending review request count",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviewRequests.nodes",
        description: "List of review requests",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviewRequests.nodes[0]",
        description: "Review request at index",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviewRequests.nodes[0].requestedReviewer",
        description: "Requested reviewer object, or null",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviewRequests.nodes[0].requestedReviewer.login",
        description: "Requested reviewer login, or null",
        group: "item.reviewRequests",
    },
    PayloadField {
        path: "item.reviews",
        description: "Pull request reviews connection",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.totalCount",
        description: "Total review count",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes",
        description: "List of reviews",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0]",
        description: "Review at index",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].author",
        description: "Review author object, or null",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].author.login",
        description: "Review author login",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].state",
        description: "Review state (`APPROVED`, `COMMENTED`, `CHANGES_REQUESTED`)",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].body",
        description: "Review summary body",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].submittedAt",
        description: "Review submission timestamp, or null",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].commit",
        description: "Reviewed commit object, or null",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviews.nodes[0].commit.oid",
        description: "Reviewed commit SHA",
        group: "item.reviews",
    },
    PayloadField {
        path: "item.reviewThreads",
        description: "Inline review threads connection",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.totalCount",
        description: "Total inline review thread count",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes",
        description: "List of review threads",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0]",
        description: "Review thread at index",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].isResolved",
        description: "Whether the review thread is resolved",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].isOutdated",
        description: "Whether the review thread is outdated",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].path",
        description: "Repository-relative file path of the thread",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments",
        description: "Comments inside the review thread",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.totalCount",
        description: "Comment count inside the thread",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.nodes",
        description: "List of thread comments",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.nodes[0]",
        description: "Thread comment at index",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.nodes[0].author",
        description: "Thread comment author object, or null",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.nodes[0].author.login",
        description: "Thread comment author login",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.reviewThreads.nodes[0].comments.nodes[0].body",
        description: "Thread comment Markdown body",
        group: "item.reviewThreads",
    },
    PayloadField {
        path: "item.comments",
        description: "Pull request issue comments connection",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.totalCount",
        description: "Total comment count",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes",
        description: "List of pull request comments",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0]",
        description: "Pull request comment at index",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].author",
        description: "Comment author object, or null",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].author.login",
        description: "Comment author login",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].body",
        description: "Comment Markdown body",
        group: "item.comments",
    },
    PayloadField {
        path: "item.comments.nodes[0].createdAt",
        description: "Comment creation timestamp",
        group: "item.comments",
    },
    PayloadField {
        path: "item.closingIssuesReferences",
        description: "Issues closed by this pull request",
        group: "item.closingIssuesReferences",
    },
    PayloadField {
        path: "item.closingIssuesReferences.totalCount",
        description: "Total closing issue count",
        group: "item.closingIssuesReferences",
    },
    PayloadField {
        path: "item.closingIssuesReferences.nodes",
        description: "List of closing issue references",
        group: "item.closingIssuesReferences",
    },
    PayloadField {
        path: "item.closingIssuesReferences.nodes[0]",
        description: "Closing issue reference at index",
        group: "item.closingIssuesReferences",
    },
    PayloadField {
        path: "item.closingIssuesReferences.nodes[0].number",
        description: "Closing issue number",
        group: "item.closingIssuesReferences",
    },
    PayloadField {
        path: "item.closingIssuesReferences.nodes[0].state",
        description: "Closing issue state",
        group: "item.closingIssuesReferences",
    },
];

const SCHEDULE_FIELDS: &[PayloadField] = &[
    PayloadField {
        path: "item",
        description: "Schedule payload object",
        group: "item",
    },
    PayloadField {
        path: "item.tick",
        description: "Scheduled tick metadata",
        group: "item.tick",
    },
    PayloadField {
        path: "item.tick.scheduledAt",
        description: "Tick timestamp in UTC ISO 8601 format",
        group: "item.tick",
    },
    PayloadField {
        path: "item.tick.scheduledAtLocal",
        description: "Tick timestamp in the trigger's time zone",
        group: "item.tick",
    },
    PayloadField {
        path: "item.tick.cron",
        description: "Five-field cron expression",
        group: "item.tick",
    },
    PayloadField {
        path: "item.tick.tz",
        description: "IANA time zone name",
        group: "item.tick",
    },
];

/// Returns all CEL payload fields exposed to `stream` in display order (repo fields followed by
/// stream-specific item fields).
pub fn payload_fields_for_stream(stream: FlowStream) -> Vec<PayloadField> {
    let stream_fields = match stream {
        FlowStream::Issue => ISSUE_FIELDS,
        FlowStream::Pr => PR_FIELDS,
        FlowStream::Schedule => SCHEDULE_FIELDS,
        FlowStream::Plugin(_) => return Vec::new(),
    };
    let mut out = Vec::with_capacity(REPO_FIELDS.len() + stream_fields.len());
    out.extend_from_slice(REPO_FIELDS);
    out.extend_from_slice(stream_fields);
    out
}

/// Inserts `field` at byte offset `cursor` in `text`, replacing any trailing `item...`/`repo...`
/// path token and optionally wrapping in `{{ ... }}` for Markdown prompt templates.
pub fn insert_payload_field(
    text: &str,
    cursor: usize,
    field: &str,
    wrap_braces: bool,
) -> (String, usize) {
    let clamped = cursor.min(text.len());
    let mut safe_cursor = clamped;
    while safe_cursor > 0 && !text.is_char_boundary(safe_cursor) {
        safe_cursor -= 1;
    }
    let before = &text[..safe_cursor];
    let token_start = trailing_path_start(before);
    let prefix = &before[token_start..];
    let inside_braces = before[..token_start].trim_end().ends_with("{{");
    let piece = if wrap_braces && prefix.is_empty() && !inside_braces {
        format!("{{{{ {field} }}}}")
    } else {
        field.to_owned()
    };
    let mut result = String::with_capacity(text.len() + piece.len());
    result.push_str(&text[..token_start]);
    result.push_str(&piece);
    result.push_str(&text[safe_cursor..]);
    (result, token_start + piece.len())
}

fn trailing_path_start(before: &str) -> usize {
    let bytes = before.as_bytes();
    let mut idx = bytes.len();
    while idx > 0 {
        let ch = bytes[idx - 1];
        if ch.is_ascii_alphanumeric() || matches!(ch, b'_' | b'.' | b'[' | b']') {
            idx -= 1;
        } else {
            break;
        }
    }
    let token = &before[idx..];
    if token.starts_with("item") || token.starts_with("repo") {
        idx
    } else {
        before.len()
    }
}
