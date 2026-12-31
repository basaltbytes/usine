use crate::state::{
    AppState, PrFilesCache, Route, RunTextCache, StepOutputCache, TaskState, TaskTab,
    WalkthroughMarks,
};
use crate::ui::scenes::{sample_run_summary, seed_ready_base};
use serde_json::json;
use std::collections::BTreeMap;
use usine_rune_core::api::types::{
    Can, ChangedFileView, FileChangesScope, FileChangesView, FilePatchView, ItemEntryView,
    ItemView, MergeCan, PullRequestMergeCheckView, TaskAttemptChangesView, TaskCommentView,
    TaskItemView, TaskLaneRef, TaskOutputView, TaskPullRequestMeta, TaskRunLaneView, TaskView,
};
use usine_rune_core::commands::TaskKey;
use usine_rune_core::walkthrough::{ReviewMark, WalkthroughReviewState};

/// The recorded head of #188, which its merge check also answers for.
const PULL_HEAD: &str = "a91f4c82d1b20e31";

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
                        head: PULL_HEAD.to_owned(),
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
            openings: Vec::new(),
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
                    length: 209,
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
            head: Some(PULL_HEAD.to_owned()),
            method: Some("squash".to_owned()),
            can: MergeCan {
                merge: Can::allowed(),
            },
        }),
    ));
    if let Some(ts) = state.active_task.as_mut() {
        for (run, result) in [
            (
                "run-142",
                "The transcript now asks for the events after its last `sequence` and adds them to the ones on screen, so an update no longer replaces the list.\n\nThe reducer drops an event that it has. Tool calls that you expanded stay open.",
            ),
            (
                "run-143",
                "No findings. I replayed a stream of 200 events with duplicates against the reducer.",
            ),
        ] {
            ts.run_texts.insert(
                run.to_owned(),
                RunTextCache {
                    text: Some(result.to_owned()),
                    error: None,
                },
            );
        }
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

/// The history before the results of its runs arrive.
pub(crate) fn scene_task_results_loading(state: &mut AppState) {
    scene_task(state);
    if let Some(ts) = state.active_task.as_mut() {
        ts.run_texts.clear();
    }
}

pub(crate) fn scene_task_palette(state: &mut AppState) {
    scene_task(state);
    state.palette_open = true;
    state.palette_query.focused = true;
}

pub(crate) fn scene_task_files(state: &mut AppState) {
    scene_task(state);
    if let Some(ts) = state.active_task.as_mut() {
        ts.active_tab = Some(TaskTab::Files);
        ts.selected_pr_files = Some(188);
        ts.expanded_pr_changes.insert(188);
        let changes = FileChangesView {
            base: "main".to_owned(),
            head: PULL_HEAD.to_owned(),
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
        let key = (
            188,
            FileChangesScope::PullRequestFiles,
            "main".to_owned(),
            PULL_HEAD.to_owned(),
        );
        ts.sync_pr_diff_state(key.clone(), &changes);
        ts.pr_files.insert(
            key,
            PrFilesCache {
                data: Some(changes),
                error: None,
                stale_head: false,
            },
        );
    }
}

pub(crate) fn scene_task_walkthrough(state: &mut AppState) {
    walkthrough(state, None);
}

pub(crate) fn scene_walkthrough_tables(state: &mut AppState) {
    walkthrough(
        state,
        Some(json!([
            {
                "b": "matrix", "head": ["Fetch", "Merge"],
                "rows": [{ "label": "Live tail", "cells": [true, true] }]
            },
            {
                "b": "i18n",
                "rows": [{
                    "path": "i18n/fr.po", "status": "M", "lang": "fr",
                    "additions": 2, "deletions": 1,
                    "entries": { "new": 1, "updated": 1, "removed": 0 }
                }]
            },
            {
                "b": "diagram",
                "intro": ["Transcript fields"],
                "hint": ["The sequence number orders incoming events."],
                "nodes": [{
                    "id": "tail", "model": "Transcript", "change": "ctx",
                    "col": 0, "row": 0,
                    "compartments": [{ "label": "Fields", "rows": [["sequence"]] }]
                }],
                "edges": []
            },
            { "b": "table", "head": [["Field"], ["Type"]], "rows": [[["sequence"], ["u64"]]] },
            { "b": "fence", "lang": "rust", "source": "let cursor = event.sequence;" }
        ])),
    );
}

fn walkthrough(state: &mut AppState, blocks: Option<serde_json::Value>) {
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

    let mut payload_json = json!({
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

    if let Some(blocks) = blocks {
        payload_json["payload"]["sections"][1]["blocks"] = blocks;
    }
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
    state.walkthrough_marks.insert(
        ("run-142".to_owned(), "walkthrough".to_owned()),
        WalkthroughMarks::loaded(WalkthroughReviewState {
            version: 1,
            walkthrough: "walkthroughs/pr-188.md".to_owned(),
            pr: Some(188),
            stamp: "a91f4c82d1b20e31".to_owned(),
            sections: reviewed_sections,
            files: BTreeMap::new(),
        }),
    );
    // Expand the primary changed file in section 2, block 0 so the diff & ChangeBar shine immediately.
    ts.walkthrough
        .expanded_files
        .insert("wt-block-2-0:p0:src/state/transcript_reducer.rs".to_owned());
    ts.recompute_open_file_diffs(&state.theme);
}
