//! Deterministic headless UI scenes (part 2): task detail, run detail, loops, conversations, setup.

use std::collections::{BTreeMap, HashSet};

use serde_json::json;
use usine_rune_core::api::types::{
    AgentConfigSummary, AgentSessionView, AttemptGitHubChangesView, AttemptOutcomeView,
    AttemptView, AuthMember, BoardLaneView, Can, ChangedFileView, ConfigLaneSourceView,
    ConfigLaneView, ConfigProjectView, ConfigurationEntityKey, ConfigurationEntityView,
    ConfigurationView, ConversationEventEntry, ConversationListEntry, ConversationMessageView,
    ConversationRecord, ConversationStatusView, ConversationView, CostView, DeclaredLabelView,
    EarlierTranscriptCursor, FactoryOverview, FailureView, FileChangesScope, FileChangesView,
    FilePatchView, GitHubChangeView, InstanceSettingsView, ItemEntryView, ItemView, LabelView,
    LoopFileView, MergeCan, PermissionRequestView, PermissionScope, PreflightCheckView,
    ProviderAccepts, ProviderEntryView, ProviderStatusView, ProviderTargetView,
    PullRequestMergeCheckView, RepositoryConfigView, RoleBindingView, RunCan, RunDetailView,
    RunDurationView, RunGitHubChangesView, RunPoolUsageView, RunStateView, RunUsageView, RunView,
    SetupStateView, SupervisorSettingsView, TaskAttemptChangesView, TaskCommentView, TaskItemView,
    TaskLaneRef, TaskOutputView, TaskPullRequestMeta, TaskRunLaneView, TaskView,
    TranscriptEventView, TurnSourceView, TurnView, WorkerConfigurationView, WorkerSlots,
};
use usine_rune_core::commands::TaskKey;
use usine_rune_core::flow::same_label;
use usine_rune_core::walkthrough::{ReviewMark, WalkthroughReviewState};

use crate::state::{
    AppState, PrFilesCache, Route, RunState, StepOutputCache, TaskState, TaskTab,
    WalkthroughReviewCache,
};
use crate::ui::loops::{
    LoopsViewMode, nodes::label_anchor_key, open_label_popover, open_loop_drawer,
};
use crate::ui::scenes::{demo_brain, ready_server, sample_run_summary, seed_ready_base};

pub(crate) fn scene_task(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::TaskDetail {
        project: "core".to_owned(),
        repository: "acme/core".to_owned(),
        number: 142,
    };
    state.active_task = Some(TaskState::loaded(
        TaskKey {
            repository: "acme/core".to_owned(),
            number: 142,
        },
        TaskView {
            repository: "acme/core".to_owned(),
            number: 142,
            title: "Stream SSE delta updates directly into active transcript".to_owned(),
            current: "acme/core#142".to_owned(),
            lane: TaskLaneRef { id: "reviewing".to_owned(), name: "Reviewing".to_owned() },
            needs_you: false,
            items: vec![
                TaskItemView {
                    item_key: "acme/core#142".to_owned(),
                    kind: "issue".to_owned(),
                    number: 142,
                    title: "Stream SSE delta updates directly into active transcript".to_owned(),
                    url: "https://github.com/acme/core/issues/142".to_owned(),
                    state: "issue-open".to_owned(),
                    labels: vec!["working".to_owned(), "runtime".to_owned()],
                    conflicting: false,
                    pull_request: None,
                },
                TaskItemView {
                    item_key: "acme/core#188".to_owned(),
                    kind: "pr".to_owned(),
                    number: 188,
                    title: "feat: incremental SSE transcript tailing".to_owned(),
                    url: "https://github.com/acme/core/pull/188".to_owned(),
                    state: "pr-open".to_owned(),
                    labels: vec!["review".to_owned()],
                    conflicting: false,
                    pull_request: Some(TaskPullRequestMeta {
                        base: "main".to_owned(),
                        head: "feat/sse-tail".to_owned(),
                        checks: Some("Succeeded".to_owned()),
                        review: Some("Succeeded".to_owned()),
                    }),
                },
            ],
            runs: vec![
                sample_run_summary("run-142", "core/implement", "Succeeded"),
                sample_run_summary("run-143", "core/review", "Succeeded"),
            ],
            runs_total: Some(2),
            comment_runs: Vec::new(),
            comments: vec![TaskCommentView {
                run_id: "run-143".to_owned(),
                kind: "review".to_owned(),
                url: "https://github.com/acme/core/pull/188#pullrequestreview-1".to_owned(),
                posted_at: Some("2026-12-08T21:25:00Z".to_owned()),
                attempt_ended_at: Some("2026-12-08T21:25:05Z".to_owned()),
            }],
            attempt_changes: vec![TaskAttemptChangesView {
                run_id: "run-142".to_owned(),
                attempt_id: "att-run-142-1".to_owned(),
                number: 1,
                loop_name: "core/implement".to_owned(),
                pull_request: 188,
                base: "9c12ab00".to_owned(),
                head: "a91f4c82".to_owned(),
            }],
            run_lanes: vec![
                TaskRunLaneView {
                    run_id: "run-142".to_owned(),
                    lane: Some("working".to_owned()),
                },
                TaskRunLaneView {
                    run_id: "run-143".to_owned(),
                    lane: Some("reviewing".to_owned()),
                },
            ],
            outputs: vec![TaskOutputView {
                run_id: "run-142".to_owned(),
                attempt_id: "att-run-142-1".to_owned(),
                name: "verification-report".to_owned(),
                output_type: "json".to_owned(),
                commit: Some("a91f4c82d1b20e31".to_owned()),
                size: 1420,
                created_at: "2026-12-08T21:23:45Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: false,
            }],
            merges: Vec::new(),
            opened_by: None,
            issues: Vec::new(),
        },
        Some(ItemView {
            item_key: "acme/core#142".to_owned(),
            repository: "acme/core".to_owned(),
            kind: "issue".to_owned(),
            number: 142,
            title: "Stream SSE delta updates directly into active transcript".to_owned(),
            url: "https://github.com/acme/core/issues/142".to_owned(),
            state: "issue-open".to_owned(),
            labels: vec!["working".to_owned(), "runtime".to_owned()],
            author: Some("operator".to_owned()),
            entries: vec![
                ItemEntryView {
                    entry: 1,
                    kind: "issue".to_owned(),
                    author: Some("operator".to_owned()),
                    at: Some("2026-12-08T19:00:00Z".to_owned()),
                    state: None,
                    path: None,
                    text: "Append incoming transcript events using `after=<seq>` instead of refetching the full payload on every SSE notification.\n\n- Keep duplicate sequences out of the list\n- Preserve expanded tool calls across updates".to_owned(),
                    offset: 0,
                    length: 214,
                },
                ItemEntryView {
                    entry: 2,
                    kind: "comment".to_owned(),
                    author: Some("reviewer".to_owned()),
                    at: Some("2026-12-08T21:25:00Z".to_owned()),
                    state: Some("Succeeded".to_owned()),
                    path: None,
                    text: "Verified with a 200-event stream — zero jitter and all checks are green.".to_owned(),
                    offset: 0,
                    length: 72,
                },
            ],
            entries_total: 2,
            omitted: 0,
            next: None,
        }),
        Some(PullRequestMergeCheckView {
            pull_request: 188,
            head: Some("a91f4c82d1b20e31".to_owned()),
            method: Some("squash".to_owned()),
            can: MergeCan {
                merge: Can::allowed(),
            },
        }),
    ));
    if let Some(ts) = state.active_task.as_mut() {
        ts.pr_item = Some(ItemView {
            item_key: "acme/core#188".to_owned(),
            repository: "acme/core".to_owned(),
            kind: "pr".to_owned(),
            number: 188,
            title: "feat: incremental SSE transcript tailing".to_owned(),
            url: "https://github.com/acme/core/pull/188".to_owned(),
            state: "pr-open".to_owned(),
            labels: vec!["review".to_owned()],
            author: Some("coding-agent".to_owned()),
            entries: vec![ItemEntryView {
                entry: 1,
                kind: "pr".to_owned(),
                author: Some("coding-agent".to_owned()),
                at: Some("2026-12-08T21:20:00Z".to_owned()),
                state: None,
                path: None,
                text: "Implements incremental `?after=<seq>` transcript tailing and preserves `earlierTranscript` pagination cursors on live SSE pushes.\n\n- Dedupes by `(sequence, attempt_id)`\n- Keeps expanded tool disclosures intact across updates".to_owned(),
                offset: 0,
                length: 224,
            }],
            entries_total: 1,
            omitted: 0,
            next: None,
        });
    }
}

pub(crate) fn scene_task_files(state: &mut AppState) {
    scene_task(state);
    if let Some(ts) = state.active_task.as_mut() {
        ts.active_tab = Some(TaskTab::Files);
        ts.selected_pr_files = Some(188);
        ts.expanded_pr_changes.insert(188);
        let changes = FileChangesView {
            base: "main".to_owned(),
            head: "feat/sse-tail".to_owned(),
            files: vec![
                ChangedFileView {
                    path: "src/state/transcript_reducer.rs".to_owned(),
                    old_path: None,
                    status: "modified".to_owned(),
                    additions: 9,
                    deletions: 3,
                    patch: FilePatchView::Text {
                        text: "@@ -114,7 +114,13 @@ impl AppState {\n     pub fn merge_tail(&mut self, incoming: Vec<TranscriptEvent>) {\n-        self.events = incoming;\n+        self.events.extend(incoming);\n+        self.events.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));\n+        self.events.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n     }\n }\n".to_owned(),
                        truncated: false,
                    },
                    test: false,
                    generated: false,
                },
                ChangedFileView {
                    path: "src/state/transcript_reducer_test.rs".to_owned(),
                    old_path: None,
                    status: "added".to_owned(),
                    additions: 14,
                    deletions: 0,
                    patch: FilePatchView::Text {
                        text: "@@ -0,0 +1,8 @@\n+#[test]\n+fn merge_tail_deduplicates_overlapping_sequences() {\n+    let mut state = Reducer::new();\n+    state.merge_tail(vec![ev(1), ev(2)]);\n+    state.merge_tail(vec![ev(2), ev(3)]);\n+    assert_eq!(state.sequences(), vec![1, 2, 3]);\n+}\n".to_owned(),
                        truncated: false,
                    },
                    test: true,
                    generated: false,
                },
                ChangedFileView {
                    path: "Cargo.lock".to_owned(),
                    old_path: None,
                    status: "modified".to_owned(),
                    additions: 48,
                    deletions: 12,
                    patch: FilePatchView::Omitted,
                    test: false,
                    generated: true,
                },
            ],
            files_truncated: false,
            total: Some(3),
            next_offset: None,
        };
        ts.sync_pr_diff_state(188, &changes);
        ts.pr_files.insert(
            (
                188,
                FileChangesScope::PullRequestFiles,
                "main".to_owned(),
                "feat/sse-tail".to_owned(),
            ),
            PrFilesCache {
                loading: false,
                data: Some(changes),
                error: None,
                stale_head: false,
            },
        );
    }
}

pub(crate) fn scene_task_walkthrough(state: &mut AppState) {
    scene_task(state);
    let Some(ts) = state.active_task.as_mut() else {
        return;
    };
    if let Some(task) = ts.task.as_mut() {
        task.outputs.insert(
            0,
            TaskOutputView {
                run_id: "run-142".to_owned(),
                attempt_id: "att-run-142-1".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("a91f4c82d1b20e31".to_owned()),
                size: 18_420,
                created_at: "2026-12-08T21:24:10Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: false,
            },
        );
    }

    let payload_json = json!({
        "payload": {
            "format": 2,
            "walkthrough": 1,
            "title": "Incremental SSE Transcript Tailing",
            "commit": "a91f4c82d1b20e31",
            "headDistance": 0,
            "lang": "en",
            "meta": { "scope": "runtime", "area": "transcript" },
            "pr": {
                "number": 188,
                "url": "https://github.com/acme/core/pull/188",
                "author": "operator",
                "state": "open",
                "base": "main",
                "head": "a91f4c82d1b20e31",
                "commits": 3,
                "stats": { "files": 3, "additions": 42, "deletions": 11 }
            },
            "files": [
                {
                    "path": "src/state/transcript_reducer.rs",
                    "status": "M",
                    "additions": 24,
                    "deletions": 9,
                    "ref": "architecture",
                    "why": ["Deduplicates overlapping SSE sequences while keeping ", {"c": "earlierTranscript"}, " cursors intact."],
                    "hash": "file-hash-reducer",
                    "lang": "rust",
                    "diff": {
                        "unified": "@@ -2,4 +2,7 @@\n pub fn merge_tail(&mut self, incoming: Vec<Event>) {\n-    self.events = incoming;\n+    self.events.extend(incoming);\n+    self.events.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));\n+    self.events.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n }\n // trailing note",
                        "newContent": "// header\npub fn merge_tail(&mut self, incoming: Vec<Event>) {\n    self.events.extend(incoming);\n    self.events.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));\n    self.events.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n}\n// trailing note\n"
                    }
                },
                {
                    "path": "src/state/transcript_reducer_test.rs",
                    "status": "A",
                    "additions": 16,
                    "deletions": 0,
                    "why": "Covers duplicate sequences and live-tail cursor preservation.",
                    "hash": "file-hash-tests",
                    "lang": "rust",
                    "diff": {
                        "unified": "@@ -0,0 +1,6 @@\n+#[test]\n+fn merge_tail_deduplicates_overlapping_sequences() {\n+    let mut r = Reducer::new();\n+    r.merge_tail(vec![ev(1), ev(2)]);\n+    assert_eq!(r.sequences(), vec![1, 2]);\n+}",
                        "newContent": "#[test]\nfn merge_tail_deduplicates_overlapping_sequences() {\n    let mut r = Reducer::new();\n    r.merge_tail(vec![ev(1), ev(2)]);\n    assert_eq!(r.sequences(), vec![1, 2]);\n}\n"
                    }
                },
                {
                    "path": "src/api/tail_query.rs",
                    "status": "M",
                    "additions": 2,
                    "deletions": 2,
                    "hash": "file-hash-query",
                    "lang": "rust",
                    "diff": {
                        "unified": "@@ -1,3 +1,3 @@\n pub fn query_url(run_id: &str, after: u64) -> String {\n-    format!(\"/api/runs/{run_id}\")\n+    format!(\"/api/runs/{run_id}?after={after}\")\n }",
                        "newContent": "pub fn query_url(run_id: &str, after: u64) -> String {\n    format!(\"/api/runs/{run_id}?after={after}\")\n}\n"
                    }
                }
            ],
            "nav": [
                { "kind": "section", "label": "Overview", "icon": "book", "ref": "overview" },
                {
                    "kind": "group",
                    "label": "Implementation",
                    "children": [
                        { "kind": "section", "label": "Architecture & Flow", "icon": "workflow", "ref": "architecture" },
                        { "kind": "file", "label": "transcript_reducer.rs", "ref": "files-and-tests", "status": "M" }
                    ]
                }
            ],
            "sections": [
                {
                    "id": "overview",
                    "title": "Overview",
                    "icon": "book",
                    "badge": { "label": "Mod", "tone": "mod" },
                    "related": ["architecture"],
                    "hash": "sec-hash-overview",
                    "blocks": [
                        {
                            "b": "md",
                            "nodes": [
                                {
                                    "p": [
                                        "Streams incremental transcript updates with ",
                                        { "c": "?after=<seq>" },
                                        " instead of refetching the full event log on every notification."
                                    ]
                                },
                                {
                                    "list": [
                                        ["Preserves ", { "b": ["expanded tool disclosures"] }, " across SSE updates."],
                                        ["Retains ", { "m": "EarlierTranscriptCursor" }, " pagination handles during live tailing."]
                                    ],
                                    "ordered": false
                                }
                            ]
                        }
                    ]
                },
                {
                    "id": "architecture",
                    "title": "Architecture & Flow",
                    "icon": "workflow",
                    "badge": { "label": "New", "tone": "new" },
                    "file": "src/state/transcript_reducer.rs",
                    "related": ["overview", "files-and-tests"],
                    "hash": "sec-hash-architecture",
                    "blocks": [
                        {
                            "b": "callout",
                            "tone": "key",
                            "body": [
                                "Deduplication keys on ",
                                { "c": "(sequence, attempt_id)" },
                                " so overlapping tail fetches are strictly idempotent."
                            ]
                        },
                        {
                            "b": "mermaid",
                            "source": "flowchart LR\n  SSE[SSE Event] --> Fetch(Fetch ?after=seq)\n  Fetch --> Merge{Merge & Dedupe}\n  Merge -->|new rows| Render([Update Transcript])"
                        },
                        {
                            "b": "code",
                            "file": "src/state/transcript_reducer.rs",
                            "from": 114,
                            "to": 120,
                            "lang": "rust",
                            "view": "change",
                            "collapsed": false,
                            "lines": [
                                "pub fn merge_tail(&mut self, incoming: Vec<Event>) {",
                                "    self.events.extend(incoming);",
                                "    self.events.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));",
                                "    self.events.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);",
                                "}"
                            ],
                            "changed": [115, 116, 117],
                            "mark": [117]
                        },
                        {
                            "b": "fields",
                            "rows": [
                                {
                                    "name": "read_through",
                                    "kind": "Option<u64>",
                                    "badges": ["cursor"],
                                    "tags": ["monotonic"],
                                    "note": ["Highest sequence observed in ", { "c": "transcript" }, "."]
                                },
                                {
                                    "name": "earlier_transcript",
                                    "kind": "Vec<EarlierTranscriptCursor>",
                                    "badges": ["preserved"],
                                    "tags": ["pagination"],
                                    "note": ["Kept intact when live tail responses return an empty cursor list."]
                                }
                            ]
                        }
                    ]
                },
                {
                    "id": "files-and-tests",
                    "title": "Changed Files & Verification",
                    "icon": "file-diff",
                    "related": ["architecture"],
                    "hash": "sec-hash-files",
                    "blocks": [
                        {
                            "b": "files",
                            "paths": [
                                "src/state/transcript_reducer.rs",
                                "src/state/transcript_reducer_test.rs",
                                "src/api/tail_query.rs"
                            ]
                        },
                        {
                            "b": "tests",
                            "items": [
                                {
                                    "name": "merge_tail_deduplicates_overlapping_sequences",
                                    "kind": "unit",
                                    "ref": "src/state/transcript_reducer_test.rs:2",
                                    "scenario": ["Merges two overlapping tail batches sharing sequence ", { "c": "2" }, "."],
                                    "asserts": [
                                        ["Output retains strict ascending order ", { "c": "[1, 2, 3]" }, "."],
                                        ["Zero duplicate entries remain after ", { "c": "dedup_by" }, "."]
                                    ]
                                },
                                {
                                    "name": "live_tail_preserves_earlier_cursors",
                                    "kind": "unit",
                                    "ref": "src/ui/tests.rs:405",
                                    "scenario": ["Delivers an incremental ", { "c": "append_tail" }, " response with empty cursors."],
                                    "asserts": [
                                        ["Existing ", { "c": "earlier_transcript" }, " pagination cursors stay intact."]
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ],
            "errors": [],
            "sourcePath": "walkthroughs/pr-188.md"
        }
    });

    ts.active_tab = Some(TaskTab::Walkthrough);
    ts.walkthrough.active_section = Some("architecture".to_owned());
    ts.outputs_cache.insert(
        ("run-142".to_owned(), "walkthrough".to_owned()),
        StepOutputCache::from_walkthrough_json(payload_json),
    );
    let mut reviewed_sections = BTreeMap::new();
    reviewed_sections.insert(
        "overview".to_owned(),
        ReviewMark {
            hash: "sec-hash-overview".to_owned(),
            at: "2026-12-08T21:26:00Z".to_owned(),
        },
    );
    ts.walkthrough.reviews.insert(
        ("run-142".to_owned(), "walkthrough".to_owned()),
        WalkthroughReviewCache {
            loading: false,
            ready: true,
            reconciled: true,
            state: Some(WalkthroughReviewState {
                version: 1,
                walkthrough: "walkthroughs/pr-188.md".to_owned(),
                pr: Some(188),
                stamp: "a91f4c82d1b20e31".to_owned(),
                sections: reviewed_sections,
                files: BTreeMap::new(),
            }),
            persist_failed: false,
            reset_sections: Vec::new(),
            reset_files: Vec::new(),
            reset_dismissed: false,
        },
    );
    // Expand the primary changed file in section 2, block 0 so the diff & ChangeBar shine immediately.
    ts.walkthrough
        .expanded_files
        .insert("wt-block-2-0:p0:src/state/transcript_reducer.rs".to_owned());
    ts.recompute_open_file_diffs();
}

pub(crate) fn scene_run(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-142".to_owned(),
    };
    let mut expanded_tools = HashSet::new();
    expanded_tools.insert("tool-att-142-2-call-1".to_owned());

    let mut run_state = RunState::from_detail(RunDetailView {
            run: RunView {
                id: "run-142".to_owned(),
                item_key: "acme/core#142".to_owned(),
                item: None,
                issues: Vec::new(),
                loop_name: "core/implement".to_owned(),
                repository: "acme/core".to_owned(),
                agent: "coding-agent".to_owned(),
                agent_brain: demo_brain(),
                state: RunStateView::from("Running"),
                ci_wait: None,
                handoff: None,
                upgrade_wait: None,
                provider_retry: None,
                machine_wait: None,
                loop_paused: false,
                opened_at: "2026-12-08T21:30:00Z".to_owned(),
                closed_at: None,
                task: "Implement SSE delta tailing for run transcripts.".to_owned(),
                attempts: vec![
                    AttemptView {
                        id: "att-142-1".to_owned(),
                        number: 1,
                        worker: "local-worker".to_owned(),
                        worker_access: None,
                        brain: demo_brain(),
                        task: "Initial attempt".to_owned(),
                        agent: "coding-agent".to_owned(),
                        operator_intervened: false,
                        started_at: "2026-12-08T21:30:02Z".to_owned(),
                        outcome: Some(AttemptOutcomeView::Failed {
                            failure: FailureView::AgentFailure {
                                message: "Initial attempt failed".to_owned(),
                            },
                            report: None,
                            outcome: None,
                        }),
                        ended_at: Some("2026-12-08T21:35:00Z".to_owned()),
                        salvage: None,
                        start: None,
                        reattached_at: None,
                        out_of_memory: None,
                    },
                    AttemptView {
                        id: "att-142-2".to_owned(),
                        number: 2,
                        worker: "local-worker".to_owned(),
                        worker_access: None,
                        brain: demo_brain(),
                        task: "Retry with dedup guard".to_owned(),
                        agent: "coding-agent".to_owned(),
                        operator_intervened: true,
                        started_at: "2026-12-08T21:36:00Z".to_owned(),
                        outcome: None,
                        ended_at: None,
                        salvage: None,
                        start: None,
                        reattached_at: None,
                        out_of_memory: None,
                    },
                ],
                approval: None,
                approval_reason: None,
                run_again: None,
                result_message: None,
                pull_request_url: Some("https://github.com/acme/core/pull/188".to_owned()),
                failure_unresolved: false,
                can: RunCan {
                    cancel: Can::allowed(),
                    intervene: Can::allowed(),
                    ..RunCan::default()
                },
                pickable_outcomes: None,
                incomplete_workflow_run_ids: None,
            },
            agent_definition_changed: false,
            personal_token: None,
            event_dedup_key: "run-142:att-142-2:4".to_owned(),
            event_payload: serde_json::Value::Null,
            transcript: vec![
                TranscriptEventView {
                    sequence: 1,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:01Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({ "_tag": "Started" }),
                },
                TranscriptEventView {
                    sequence: 2,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:14Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "TextOutput",
                            "session": { "_tag": "ParentSession", "id": "sess-1", "agent": "coding-agent" },
                            "text": "Updated the transcript reducer to merge incremental tail pages without duplicating sequence IDs:\n\n```rust\nmerged.sort_by_key(|ev| (ev.sequence, ev.attempt_id.clone()));\nmerged.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n```\n\nRunning the targeted unit suite now."
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 3,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:20Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolStarted",
                            "callId": "call-edit",
                            "tool": "edit_file",
                            "input": { "path": "src/state.rs", "old_string": "self.events = incoming;", "new_string": "self.events.extend(incoming);" },
                            "session": { "_tag": "ParentSession", "id": "sess-1", "agent": "coding-agent" }
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 4,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:21Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolFinished",
                            "callId": "call-edit",
                            "tool": "edit_file",
                            "isError": false,
                            "output": "@@ -114,3 +114,5 @@\n-self.events = incoming;\n+self.events.extend(incoming);\n+self.events.dedup_by(|a, b| a.sequence == b.sequence);",
                            "session": { "_tag": "ParentSession", "id": "sess-1", "agent": "coding-agent" }
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 5,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:22Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolStarted",
                            "callId": "call-1",
                            "tool": "bash",
                            "input": { "command": "cargo test -p usine-rune transcript" },
                            "session": { "_tag": "ParentSession", "id": "sess-1", "agent": "coding-agent" }
                        }
                    }),
                },
                TranscriptEventView {
                    sequence: 6,
                    attempt_id: "att-142-2".to_owned(),
                    received_at: "2026-12-08T21:36:24Z".to_owned(),
                    direction: "outbound".to_owned(),
                    target: None,
                    operator: None,
                    payload: json!({
                        "_tag": "SessionEvent",
                        "event": {
                            "_tag": "ToolFinished",
                            "callId": "call-1",
                            "tool": "bash",
                            "isError": false,
                            "output": "test result: ok. 12 passed; 0 failed; 0 ignored",
                            "session": { "_tag": "ParentSession", "id": "sess-1", "agent": "coding-agent" }
                        }
                    }),
                },
            ],
            session_state: vec![TranscriptEventView {
                sequence: 1,
                attempt_id: "att-142-2".to_owned(),
                received_at: "2026-12-08T21:36:01Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionState",
                    "session": AgentSessionView::ParentSession {
                        id: "sess-1".to_owned(),
                        agent: "coding-agent".to_owned(),
                        brain: demo_brain(),
                        pool: Some("default".to_owned()),
                        endpoint: None,
                    },
                    "state": "Working"
                }),
            }],
            earlier_transcript: vec![EarlierTranscriptCursor {
                attempt_id: "att-142-2".to_owned(),
                before: 1,
            }],
            worker: Some("local-worker".to_owned()),
            settled_item_state: None,
            duration: RunDurationView {
                ended_millis: 184_000,
                running_since: Some("2026-12-08T21:36:00Z".to_owned()),
                unmeasured: 0,
            },
            usage: RunUsageView {
                tokens: 42_800,
                pools: vec![RunPoolUsageView {
                    pool: "default".to_owned(),
                    label: "Default".to_owned(),
                    tokens: 42_800,
                    cost: Some(CostView { usd: 0.38, estimate: false }),
                }],
                sessions: Vec::new(),
            },
            unconfirmed_stop: None,
            machine: None,
        });
    run_state.selected_attempt = Some("att-142-2".to_owned());
    run_state.expanded_tools = expanded_tools;
    run_state.github_changes = Some(RunGitHubChangesView {
        attempts: vec![AttemptGitHubChangesView {
            attempt_id: "att-142-2".to_owned(),
            changes: vec![
                GitHubChangeView::Commented {
                    at: "2026-12-08T21:36:25Z".to_owned(),
                    url: "https://github.com/acme/core/pull/188#issuecomment-1".to_owned(),
                },
                GitHubChangeView::BoardMoved {
                    at: "2026-12-08T21:36:26Z".to_owned(),
                    from_lane: "Working".to_owned(),
                    to_lane: "Reviewing".to_owned(),
                },
                GitHubChangeView::LabelAdded {
                    at: "2026-12-08T21:36:27Z".to_owned(),
                    label: LabelView {
                        name: "review".to_owned(),
                        color: Some("cba6f7".to_owned()),
                        description: None,
                    },
                },
            ],
        }],
    });
    state.active_run = Some(run_state);
}

pub(crate) fn scene_run_drawer(state: &mut AppState) {
    scene_run(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
    state.run_drawer = Some(crate::state::RunDrawerState::new("run-142".to_owned()));
}

pub(crate) fn scene_notification_tray(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
    state.notification_tray_open = true;
}

pub(crate) fn scene_loops(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Loops { project: "core".to_owned() };
    state.selected_loop = Some("core/implement".to_owned());
    state.last_updated = Some("21:22:57".to_owned());
    state.capabilities = usine_rune_core::api::types::ConfigurationCapabilitiesView {
        harnesses: vec!["default".to_owned()],
        harness_details: vec![usine_rune_core::api::types::HarnessPresentationView {
            id: "default".to_owned(),
            label: "Default".to_owned(),
            mark: Some(usine_rune_core::api::types::BrandMark {
                light: usine_rune_core::api::types::MarkDrawing {
                    view_box: [0.0, 0.0, 16.0, 16.0],
                    paths: vec![usine_rune_core::api::types::MarkPath {
                        d: "M8 1 L9.6 5.6 L14.5 4.5 L11.2 8 L14.5 11.5 L9.6 10.4 L8 15 L6.4 10.4 L1.5 11.5 L4.8 8 L1.5 4.5 L6.4 5.6 Z".to_owned(),
                        fill: usine_rune_core::api::types::MarkFill::Color("#d97757".to_owned()),
                        opacity: 1.0,
                        fill_rule: "nonzero".to_owned(),
                    }],
                },
                dark: usine_rune_core::api::types::MarkDarkVariant::Mode("light".to_owned()),
            }),
            handoff: None,
            own_tools: Some("read-only".to_owned()),
        }],
        supervisor_harnesses: vec!["default".to_owned()],
        efforts: vec![
            "low".to_owned(),
            "medium".to_owned(),
            "high".to_owned(),
        ],
        pools: Vec::new(),
        streams: Vec::new(),
        form_kinds: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };

    let decl_label = |name: &str, color: &str, desc: &str| DeclaredLabelView {
        name: name.to_owned(),
        color: Some(color.to_owned()),
        description: Some(desc.to_owned()),
    };
    let lane = |name: &str, label: &str| ConfigLaneView {
        name: name.to_owned(),
        sources: vec![ConfigLaneSourceView::Label {
            label: label.to_owned(),
        }],
    };

    let implement_prompt = "Read issue #{{ item.number }} ({{ item.title }}), implement the change with targeted tests, and open a pull request describing verification steps.";
    let review_prompt = "Audit pull request #{{ item.number }} against repository guidelines, check edge cases, and report an outcome (`approved` or `needs-changes`).";
    let fix_ci_prompt = "Inspect failing CI checks or review feedback on PR #{{ item.number }}, push the fix, and re-run local checks.";

    state.configuration = Some(ConfigurationView {
        rules: Vec::new(),
        supervisor_event_turns_today: 0,
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            repositories: vec!["acme/core".to_owned()],
            lanes: vec![
                lane("Ready", "ready"),
                lane("Working", "working"),
                lane("Reviewing", "review"),
                lane("Changes requested", "changes-requested"),
                lane("Needs input", "question"),
                lane("Blocked", "blocked"),
            ],
            labels: vec![
                decl_label("ready", "0e8a16", "Ready for an automated coding attempt"),
                decl_label("working", "1d76db", "Attempt currently in progress"),
                decl_label("review", "5319e7", "Ready for automated pull request review"),
                decl_label("changes-requested", "d93f0b", "Follow-up fixes requested"),
                decl_label("ci-failed", "b60205", "Continuous integration failed on PR"),
                decl_label("approved", "0e8a16", "Review passed and ready to merge"),
                decl_label("question", "fbca04", "Waiting on operator clarification"),
                decl_label("blocked", "b60205", "Blocked by an external dependency"),
            ],
            release_branches: Vec::new(),
        }],
        bindings: vec![
            RoleBindingView {
                name: "admin-operator".to_owned(),
                member: 1,
                role: "admin".to_owned(),
                scope: PermissionScope::Instance,
            },
            RoleBindingView {
                name: "core-maintainer".to_owned(),
                member: 2,
                role: "maintainer".to_owned(),
                scope: PermissionScope::Project {
                    project: "core".to_owned(),
                },
            },
        ],
        loops: vec![
            LoopFileView {
                name: "core/implement".to_owned(),
                file: "loops/core/implement.md".to_owned(),
                stream: "issue".to_owned(),
                condition: Some("item.state == \"OPEN\"".to_owned()),
                label: vec!["ready".to_owned()],
                without: vec!["blocked".to_owned(), "working".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                step: "implement".to_owned(),
                agent: "coding-agent".to_owned(),
                prompt: implement_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/review".to_owned(),
                file: "loops/core/review.md".to_owned(),
                stream: "pr".to_owned(),
                condition: Some("!item.isDraft".to_owned()),
                label: vec!["review".to_owned()],
                without: vec!["blocked".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 2,
                permissions: "read".to_owned(),
                check: Some("usine/review".to_owned()),
                step: "review".to_owned(),
                agent: "reviewer-agent".to_owned(),
                prompt: review_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/fix-ci".to_owned(),
                file: "loops/core/fix-ci.md".to_owned(),
                stream: "pr".to_owned(),
                condition: None,
                label: vec!["changes-requested".to_owned(), "ci-failed".to_owned()],
                without: vec!["blocked".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                step: "fix".to_owned(),
                agent: "coding-agent".to_owned(),
                prompt: fix_ci_prompt.to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/nightly-audit".to_owned(),
                file: "loops/core/nightly-audit.md".to_owned(),
                stream: "schedule".to_owned(),
                condition: Some("true".to_owned()),
                cron: Some("0 4 * * *".to_owned()),
                time_zone: Some("UTC".to_owned()),
                repositories: vec!["acme/core".to_owned()],
                approval: "required".to_owned(),
                max_cycles: 1,
                permissions: "read".to_owned(),
                step: "audit".to_owned(),
                agent: "audit-agent".to_owned(),
                prompt: "Summarize stale pull requests and open maintenance issues for the morning standup.".to_owned(),
                paused: true,
                ..LoopFileView::default()
            },
        ],
        quarantined_loops: Vec::new(),
        agents: vec![
            AgentConfigSummary {
                name: "coding-agent".to_owned(),
                file: "agents/coding-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                effort: "medium".to_owned(),
                persona: "Implements issues cleanly with unit tests.".to_owned(),
                loops: vec!["core/implement".to_owned(), "core/fix-ci".to_owned()],
            },
            AgentConfigSummary {
                name: "reviewer-agent".to_owned(),
                file: "agents/reviewer-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "review-model".to_owned(),
                effort: "high".to_owned(),
                persona: "Reviews diffs for correctness and maintainability.".to_owned(),
                loops: vec!["core/review".to_owned()],
            },
            AgentConfigSummary {
                name: "audit-agent".to_owned(),
                file: "agents/audit-agent.md".to_owned(),
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                effort: "low".to_owned(),
                persona: "Audits repository health on schedule.".to_owned(),
                loops: vec!["core/nightly-audit".to_owned()],
            },
        ],
        invalid_agents: Vec::new(),
        workers: vec![
            WorkerConfigurationView {
                name: "local-worker".to_owned(),
                kind: "local".to_owned(),
                max_concurrent_attempts: 4,
                slots: Some(WorkerSlots {
                    capacity: 4,
                    leased: 1,
                }),
                prerequisites: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-08T21:40:00Z".to_owned(),
                }),
                ..WorkerConfigurationView::default()
            },
            WorkerConfigurationView {
                name: "build-arm64".to_owned(),
                kind: "ssh".to_owned(),
                max_concurrent_attempts: 2,
                destination: Some("usine@build-arm64.internal".to_owned()),
                slots: Some(WorkerSlots {
                    capacity: 2,
                    leased: 0,
                }),
                prerequisites: Some(PreflightCheckView::Passed {
                    checked_at: "2026-12-08T21:39:00Z".to_owned(),
                }),
                ..WorkerConfigurationView::default()
            },
        ],
        removed_workers: Vec::new(),
        repositories: vec![RepositoryConfigView {
            name: "acme/core".to_owned(),
            loops: vec![
                "core/implement".to_owned(),
                "core/review".to_owned(),
                "core/fix-ci".to_owned(),
                "core/nightly-audit".to_owned(),
            ],
            ..RepositoryConfigView::default()
        }],
        settings: Some(InstanceSettingsView {
            ci_poll_interval: Some(30),
            max_children: 4,
            web_pages: "essential".to_owned(),
            supervisor: Some(SupervisorSettingsView {
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                effort: "medium".to_owned(),
                own_tools: Some("read-only".to_owned()),
                unavailable: None,
            }),
            ..InstanceSettingsView::default()
        }),
    });

    let project_entity = ConfigurationEntityView {
        key: ConfigurationEntityKey::new("project", "core"),
        value: json!({
            "id": "core",
            "name": "Core",
            "repositories": ["acme/core"],
            "lanes": [
                { "name": "Ready", "sources": [{ "label": "ready" }] },
                { "name": "Working", "sources": [{ "label": "working" }] },
                { "name": "Reviewing", "sources": [{ "label": "review" }] },
                { "name": "Changes requested", "sources": [{ "label": "changes-requested" }] },
                { "name": "Needs input", "sources": [{ "label": "question" }] },
                { "name": "Blocked", "sources": [{ "label": "blocked" }] }
            ]
        }),
        text: "id: core\nname: Core\n".to_owned(),
        number: 12,
        quarantine: None,
        can: None,
    };

    let loop_entities = vec![
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/implement"),
            value: json!({
                "name": "core/implement",
                "trigger": {
                    "on": "issue",
                    "label": ["ready"],
                    "without": ["blocked", "working"],
                    "if": "item.state == \"OPEN\""
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 3,
                "ci": {
                    "_tag": "Some",
                    "value": { "fixLoop": "core/fix-ci", "timeoutSeconds": 1800 }
                },
                "check": { "_tag": "None" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": ["ready"] },
                        "onGreen": {
                            "add": [],
                            "remove": ["working"],
                            "pullRequest": { "add": ["review"], "remove": [] }
                        },
                        "onQuestion": { "add": ["question"], "remove": ["working"] },
                        "onBlocked": { "add": ["blocked"], "remove": ["working"] }
                    }
                },
                "permissions": "write",
                "priority": { "_tag": "None" },
                "step": "implement",
                "agent": "coding-agent",
                "body": implement_prompt
            }),
            text: format!("---\ntrigger:\n  on: issue\n  label: [ready]\nagent: coding-agent\n---\n\n{implement_prompt}\n"),
            number: 12,
            quarantine: None,
            can: None,
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/review"),
            value: json!({
                "name": "core/review",
                "trigger": {
                    "on": "pr",
                    "label": ["review"],
                    "without": ["blocked"],
                    "if": "!item.isDraft"
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 2,
                "ci": { "_tag": "None" },
                "check": { "_tag": "Some", "value": "usine/review" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": [], "remove": ["review"] },
                        "outcomes": {
                            "approved": {
                                "when": "All changes satisfy repo standards and tests pass.",
                                "add": ["approved"],
                                "remove": []
                            },
                            "needs-changes": {
                                "when": "Review found blocking bugs or missing tests.",
                                "add": ["changes-requested"],
                                "remove": []
                            }
                        },
                        "onQuestion": { "add": ["question"], "remove": [] }
                    }
                },
                "permissions": "read",
                "priority": { "_tag": "None" },
                "step": "review",
                "agent": "reviewer-agent",
                "body": review_prompt
            }),
            text: format!("---\ntrigger:\n  on: pr\n  label: [review]\nagent: reviewer-agent\n---\n\n{review_prompt}\n"),
            number: 12,
            quarantine: None,
            can: None,
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/fix-ci"),
            value: json!({
                "name": "core/fix-ci",
                "trigger": {
                    "on": "pr",
                    "label": ["changes-requested", "ci-failed"],
                    "without": ["blocked"]
                },
                "selector": { "_tag": "None" },
                "approval": "none",
                "maxCycles": 3,
                "ci": {
                    "_tag": "Some",
                    "value": { "fixLoop": "core/fix-ci", "timeoutSeconds": 1800 }
                },
                "check": { "_tag": "None" },
                "labels": {
                    "_tag": "Some",
                    "value": {
                        "onStart": { "add": ["working"], "remove": [] },
                        "onGreen": {
                            "add": ["review"],
                            "remove": ["changes-requested", "ci-failed", "working"]
                        },
                        "onBlocked": { "add": ["blocked"], "remove": ["working"] }
                    }
                },
                "permissions": "write",
                "priority": { "_tag": "Some", "value": 10 },
                "step": "fix",
                "agent": "coding-agent",
                "body": fix_ci_prompt
            }),
            text: format!("---\ntrigger:\n  on: pr\n  label: [changes-requested, ci-failed]\nagent: coding-agent\n---\n\n{fix_ci_prompt}\n"),
            number: 12,
            quarantine: None,
            can: None,
        },
        ConfigurationEntityView {
            key: ConfigurationEntityKey::new("loop", "core/nightly-audit"),
            value: json!({
                "name": "core/nightly-audit",
                "trigger": {
                    "on": "schedule",
                    "if": "true",
                    "cron": "0 4 * * *",
                    "tz": "UTC"
                },
                "selector": { "_tag": "None" },
                "approval": "required",
                "maxCycles": 1,
                "ci": { "_tag": "None" },
                "check": { "_tag": "None" },
                "labels": { "_tag": "None" },
                "permissions": "read",
                "priority": { "_tag": "None" },
                "step": "audit",
                "agent": "audit-agent",
                "body": "Summarize stale pull requests and open maintenance issues for the morning standup."
            }),
            text: "---\ntrigger:\n  on: schedule\n  if: \"true\"\n  cron: \"0 4 * * *\"\n  tz: UTC\nagent: audit-agent\n---\n\nSummarize stale pull requests and open maintenance issues for the morning standup.\n".to_owned(),
            number: 12,
            quarantine: None,
            can: None,
        },
    ];

    state.loops_ui.hydrate_from_entities(
        "core",
        12,
        Some(project_entity),
        loop_entities,
        state.configuration.as_ref(),
    );
}

pub(crate) fn scene_loops_drawer(state: &mut AppState) {
    scene_loops(state);
    open_loop_drawer(state, "core/implement");
}

pub(crate) fn scene_loops_label_edit(state: &mut AppState) {
    scene_loops(state);
    let scene = state
        .loops_ui
        .build_scene_data("core", state.configuration.as_ref());
    if let Some(ready) = scene.labels.iter().find(|l| same_label(&l.name, "ready")) {
        open_label_popover(state, Some(ready), label_anchor_key("ready"));
    }
}

pub(crate) fn scene_loops_list(state: &mut AppState) {
    scene_loops(state);
    state.loops_ui.view_mode = LoopsViewMode::List;
}

pub(crate) fn scene_conversations(state: &mut AppState) {
    seed_ready_base(state);

    // Enrich project #129 as closed with a merged PR ("Done" badge) and attach a 32-hex run
    // plus loop configuration so every inline Markdown reference chip resolves in the scene.
    if let Some(proj) = state.projects.get_mut("core") {
        for lane in &mut proj.board.lanes {
            let items = match lane {
                BoardLaneView::WritableBoardLane { items, .. }
                | BoardLaneView::ReadOnlyBoardLane { items, .. } => items,
            };
            for item in items {
                if item.number == 129 {
                    item.state = "issue-closed".to_owned();
                    if let Some(first) = item.items.first_mut() {
                        first.state = "issue-closed".to_owned();
                    }
                    if let Some(pr) = item.pull_request.as_mut() {
                        pr.state = "pr-merged".to_owned();
                    }
                }
            }
        }
        proj.runs = Some(vec![
            sample_run_summary("0123456789abcdef0123456789abcdef", "core/review", "Running"),
            sample_run_summary("run-139", "core/review", "Succeeded"),
        ]);
        let mut full = proj.clone();
        for lane in &mut full.board.lanes {
            if let BoardLaneView::ReadOnlyBoardLane { total_items, .. } = lane {
                *total_items = None;
            }
        }
        state.projects_full.insert("core".to_owned(), full);
    }

    state.configuration = Some(ConfigurationView {
        rules: Vec::new(),
        supervisor_event_turns_today: 0,
        projects: vec![ConfigProjectView {
            id: "core".to_owned(),
            name: "Core".to_owned(),
            repositories: vec!["acme/core".to_owned()],
            labels: Vec::new(),
            lanes: Vec::new(),
            release_branches: Vec::new(),
        }],
        bindings: vec![RoleBindingView {
            name: "admin-operator".to_owned(),
            member: 1,
            role: "admin".to_owned(),
            scope: PermissionScope::Instance,
        }],
        loops: vec![
            LoopFileView {
                name: "core/implement".to_owned(),
                file: "loops/core/implement.md".to_owned(),
                stream: "issue".to_owned(),
                label: vec!["ready".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "write".to_owned(),
                step: "implement".to_owned(),
                agent: "coding-agent".to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
            LoopFileView {
                name: "core/review".to_owned(),
                file: "loops/core/review.md".to_owned(),
                stream: "pr".to_owned(),
                label: vec!["review".to_owned()],
                repositories: vec!["acme/core".to_owned()],
                approval: "none".to_owned(),
                max_cycles: 3,
                permissions: "read".to_owned(),
                step: "review".to_owned(),
                agent: "coding-agent".to_owned(),
                paused: false,
                ..LoopFileView::default()
            },
        ],
        quarantined_loops: Vec::new(),
        agents: vec![AgentConfigSummary {
            name: "coding-agent".to_owned(),
            file: "agents/coding-agent.md".to_owned(),
            harness: "default".to_owned(),
            model: "primary-model".to_owned(),
            effort: "medium".to_owned(),
            persona: "Implements issues cleanly with unit tests.".to_owned(),
            loops: vec!["core/implement".to_owned(), "core/review".to_owned()],
        }],
        invalid_agents: Vec::new(),
        workers: vec![WorkerConfigurationView {
            name: "local-worker".to_owned(),
            kind: "local".to_owned(),
            max_concurrent_attempts: 4,
            slots: Some(WorkerSlots {
                capacity: 4,
                leased: 1,
            }),
            ..WorkerConfigurationView::default()
        }],
        removed_workers: Vec::new(),
        repositories: vec![RepositoryConfigView {
            name: "acme/core".to_owned(),
            loops: vec!["core/implement".to_owned(), "core/review".to_owned()],
            ..RepositoryConfigView::default()
        }],
        settings: Some(InstanceSettingsView {
            ci_poll_interval: Some(30),
            max_children: 4,
            web_pages: "essential".to_owned(),
            supervisor: Some(SupervisorSettingsView {
                harness: "default".to_owned(),
                model: "primary-model".to_owned(),
                effort: "medium".to_owned(),
                own_tools: Some("read-only".to_owned()),
                unavailable: None,
            }),
            ..InstanceSettingsView::default()
        }),
    });

    state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: None,
    });
    state.route = Route::Conversations;

    let conv_1 = ConversationRecord {
        id: "conv-1".to_owned(),
        title: "Investigate stalled review loop".to_owned(),
        scope: json!({ "_tag": "Project", "project": "core" }),
        anchor: None,
        created_by: "operator".to_owned(),
        created_at: "2026-12-08T21:20:00Z".to_owned(),
    };
    let conv_2 = ConversationRecord {
        id: "conv-2".to_owned(),
        title: "Worker capacity summary".to_owned(),
        scope: json!({ "_tag": "Instance" }),
        anchor: None,
        created_by: "operator".to_owned(),
        created_at: "2026-12-08T19:40:00Z".to_owned(),
    };

    let conv_2_live_turn = TurnView {
        id: "turn-cap-1".to_owned(),
        conversation: "conv-2".to_owned(),
        member: AuthMember {
            id: 1,
            login: "operator".to_owned(),
        },
        message: 1,
        reply: "waiting".to_owned(),
        queued_at: "2026-12-08T19:45:00Z".to_owned(),
        state: json!({ "_tag": "Running", "startedAt": "2026-12-08T19:45:02Z" }),
    };

    state.conversations = vec![
        ConversationListEntry {
            conversation: conv_1.clone(),
            last_turn: None,
            last_message: 3,
            last_activity: "2026-12-08T21:44:00Z".to_owned(),
            preview: "Requesting permission to reset cycle budget on acme/core#139.".to_owned(),
            unread: Some(true),
        },
        ConversationListEntry {
            conversation: conv_2,
            last_turn: Some(conv_2_live_turn),
            last_message: 1,
            last_activity: "2026-12-08T19:45:00Z".to_owned(),
            preview: "Inspecting local worker slot utilization.".to_owned(),
            unread: Some(false),
        },
    ];

    state.conversation_events.insert(
        "conv-1".to_owned(),
        vec![
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 1,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolStarted",
                "callId": "call-inspect-1",
                "tool": "bash",
                "input": { "command": "git status --short" }
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 2,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolFinished",
                "callId": "call-inspect-1",
                "tool": "bash",
                "output": "M src/state.rs\n",
                "isError": false
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 3,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolStarted",
                "callId": "call-read-2",
                "tool": "read",
                "input": { "path": "src/state.rs", "offset": 35, "limit": 20 }
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 4,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolFinished",
                "callId": "call-read-2",
                "tool": "read",
                "output": "pub const MAX_CYCLES: u32 = 3;\n",
                "isError": false
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 5,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolStarted",
                "callId": "call-perm-ran",
                "tool": "reconcile_labels",
                "input": { "repository": "acme/core", "issue": 139 }
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 6,
            turn: "turn-1".to_owned(),
            event: json!({
                "_tag": "ToolStarted",
                "callId": "call-perm-failed",
                "tool": "rerun_ci",
                "input": { "pullRequest": 184 }
            }),
        },
        ConversationEventEntry {
            conversation: "conv-1".to_owned(),
            sequence: 7,
            turn: "turn-2".to_owned(),
            event: json!({
                "_tag": "ToolStarted",
                "callId": "call-reset",
                "tool": "reset_cycle_budget",
                "input": { "askId": "ask-budget-9", "repository": "acme/core" }
            }),
        },
        ],
    );

    state.conversation_ui.selected_conversation_id = Some("conv-1".to_owned());
    state.active_conversation = Some(ConversationView {
        conversation: conv_1,
        messages: vec![
            ConversationMessageView {
                automatic: None,
                conversation: "conv-1".to_owned(),
                sequence: 1,
                turn: "turn-1".to_owned(),
                format: "markdown".to_owned(),
                body: json!("Why did `core/review` stop running on #139 while #142 is active?"),
                created_at: "2026-12-08T21:20:05Z".to_owned(),
                role: "member".to_owned(),
                author: Some("operator".to_owned()),
                sources: Vec::new(),
                reports: None,
            },
            ConversationMessageView {
                automatic: None,
                conversation: "conv-1".to_owned(),
                sequence: 2,
                turn: "turn-1".to_owned(),
                format: "markdown".to_owned(),
                body: json!(
                    "`core/review` reached `max_cycles: 3` on #139 (label `review`, run 0123456789abcdef0123456789abcdef, agent `coding-agent`). Meanwhile #142 is still running and #129 is already done — see `acme/core/src/state.rs:42`."
                ),
                created_at: "2026-12-08T21:20:14Z".to_owned(),
                role: "supervisor".to_owned(),
                author: None,
                sources: vec![TurnSourceView {
                    repository: "acme/core".to_owned(),
                    revision: "a91f4c82d1b20e310123456789abcdef01234567".to_owned(),
                }],
                reports: None,
            },
            ConversationMessageView {
                automatic: None,
                conversation: "conv-1".to_owned(),
                sequence: 3,
                turn: "turn-2".to_owned(),
                format: "markdown".to_owned(),
                body: json!("Recorded permission request outcomes from the previous turn."),
                created_at: "2026-12-08T21:43:48Z".to_owned(),
                role: "usine".to_owned(),
                author: None,
                sources: Vec::new(),
                reports: Some("turn-1".to_owned()),
            },
        ],
        turns: vec![
            TurnView {
                id: "turn-1".to_owned(),
                conversation: "conv-1".to_owned(),
                member: AuthMember {
                    id: 1,
                    login: "operator".to_owned(),
                },
                message: 1,
                reply: "replied".to_owned(),
                queued_at: "2026-12-08T21:20:05Z".to_owned(),
                state: json!({
                    "_tag": "Succeeded",
                    "startedAt": "2026-12-08T21:20:06Z",
                    "endedAt": "2026-12-08T21:20:14Z"
                }),
            },
            TurnView {
                id: "turn-2".to_owned(),
                conversation: "conv-1".to_owned(),
                member: AuthMember {
                    id: 1,
                    login: "operator".to_owned(),
                },
                message: 3,
                reply: "waiting".to_owned(),
                queued_at: "2026-12-08T21:43:50Z".to_owned(),
                state: json!({
                    "_tag": "Running",
                    "startedAt": "2026-12-08T21:43:52Z"
                }),
            },
        ],
        requests: vec![
            PermissionRequestView {
                id: "perm-ran".to_owned(),
                conversation: "conv-1".to_owned(),
                turn: "turn-1".to_owned(),
                tool_call: Some("call-perm-ran".to_owned()),
                operation: "reconcile_labels".to_owned(),
                summary: "Reconcile labels on acme/core#139".to_owned(),
                arguments: json!({ "issue": 139, "label": "review" }),
                target: "core".to_owned(),
                project: Some("core".to_owned()),
                permission: "operate".to_owned(),
                grantable: false,
                requested_at: "2026-12-08T21:20:09Z".to_owned(),
                state: json!({
                    "_tag": "Ran",
                    "allowance": {
                        "_tag": "AllowedOnce",
                        "by": { "id": 1, "login": "operator" },
                        "at": "2026-12-08T21:20:10Z"
                    },
                    "endedAt": "2026-12-08T21:20:11Z",
                    "result": "{\"reconciled\":true,\"labels\":[\"review\",\"api\"]}"
                }),
                reported_in: Some("turn-2".to_owned()),
                answerable: false,
            },
            PermissionRequestView {
                id: "perm-failed".to_owned(),
                conversation: "conv-1".to_owned(),
                turn: "turn-1".to_owned(),
                tool_call: Some("call-perm-failed".to_owned()),
                operation: "rerun_ci".to_owned(),
                summary: "Rerun CI checks on acme/core#184".to_owned(),
                arguments: json!({ "pullRequest": 184 }),
                target: "core".to_owned(),
                project: Some("core".to_owned()),
                permission: "operate".to_owned(),
                grantable: false,
                requested_at: "2026-12-08T21:20:12Z".to_owned(),
                state: json!({
                    "_tag": "Failed",
                    "allowance": {
                        "_tag": "AllowedOnce",
                        "by": { "id": 1, "login": "operator" },
                        "at": "2026-12-08T21:20:12Z"
                    },
                    "endedAt": "2026-12-08T21:20:13Z",
                    "error": "Workflow run 98211 is already queued on GitHub Actions"
                }),
                reported_in: Some("turn-2".to_owned()),
                answerable: false,
            },
            PermissionRequestView {
                id: "perm-1".to_owned(),
                conversation: "conv-1".to_owned(),
                turn: "turn-2".to_owned(),
                tool_call: Some("call-reset".to_owned()),
                operation: "reset_cycle_budget".to_owned(),
                summary: "Reset cycle budget for acme/core#139".to_owned(),
                arguments: json!({ "askId": "ask-budget-9", "repository": "acme/core" }),
                target: "core".to_owned(),
                project: Some("core".to_owned()),
                permission: "operate".to_owned(),
                grantable: true,
                requested_at: "2026-12-08T21:44:00Z".to_owned(),
                state: json!({ "_tag": "Waiting" }),
                reported_in: None,
                answerable: true,
            },
        ],
    });
}

pub(crate) fn scene_setup(state: &mut AppState) {
    state.mark_scene_fixture();
    state.server = ready_server("/Users/operator/usine-factory");
    state.sse_live = true;
    state.overview = Some(FactoryOverview::NeedsSetup {
        error_tag: "IdentityMissing".to_owned(),
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: Vec::new(),
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    });
    state.route = Route::Setup;
    state.setup = Some(SetupStateView {
        raw: json!({
            "_tag": "PersonalReady",
            "login": "operator",
            "source": "gh CLI auth token"
        }),
    });
    state.providers = Some(ProviderStatusView {
        targets: vec![ProviderTargetView {
            target: "local-worker".to_owned(),
            label: "Local worker".to_owned(),
            providers: vec![
                ProviderEntryView {
                    provider: "primary-api".to_owned(),
                    id: "primary-api".to_owned(),
                    label: "Primary Model API".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: true,
                        login: Some("browser".to_owned()),
                    },
                    mark: None,
                    credential: None,
                    expires_at: None,
                    last_refresh: None,
                    refreshable: None,
                    error: None,
                },
                ProviderEntryView {
                    provider: "secondary-sub".to_owned(),
                    id: "secondary-sub".to_owned(),
                    label: "Subscription Account".to_owned(),
                    accepts: ProviderAccepts {
                        api_key: false,
                        login: Some("device code".to_owned()),
                    },
                    mark: None,
                    credential: Some("subscription".to_owned()),
                    expires_at: Some("2027-01-15".to_owned()),
                    last_refresh: Some("2026-12-08T20:00:00Z".to_owned()),
                    refreshable: Some(true),
                    error: None,
                },
            ],
            error: None,
        }],
        logins: Vec::new(),
    });
}
