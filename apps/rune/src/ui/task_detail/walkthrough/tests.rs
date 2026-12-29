//! Headless `rune::Runtime` tests for the native GPU `@balade/viewer` walkthrough viewer.

mod layout;

use std::collections::BTreeMap;
use std::path::PathBuf;

use rune::{Env, Key, KeyEvent, Runtime, Tx};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use usine_rune_core::api::types::TaskOutputView;
use usine_rune_core::commands::{AppCommand, BackendEvent, TaskKey};
use usine_rune_core::walkthrough::{CodeView, ReviewMark, WalkthroughReviewState};

use crate::state::{AppState, StepOutputCache, TaskTab, WalkthroughMarks, scenes};
use crate::ui::tests_design::keyed;
use crate::ui::{on_key, view as app_view};

/// The address of the page on screen.
fn page_key() -> TaskKey {
    TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    }
}

fn build_scene(scene_name: &str) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-walkthrough-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == scene_name)
        .expect("scene should exist");
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, app_view, (1440.0, 2600.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

fn build_with_payload(
    payload: Value,
    review_ready: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (mut rt, rx) = build_scene("task");
    if let Some(ts) = rt.state.active_task.as_mut() {
        if let Some(task) = ts.task.as_mut() {
            task.outputs.clear();
            task.outputs.push(TaskOutputView {
                run_id: "run-142".to_owned(),
                attempt_id: "att-1".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("a91f4c82d1b20e31".to_owned()),
                size: 4096,
                created_at: "2026-12-08T21:24:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: false,
            });
        }
        ts.active_tab = Some(TaskTab::Walkthrough);
        ts.outputs_cache.insert(
            ("run-142".to_owned(), "walkthrough".to_owned()),
            StepOutputCache::from_walkthrough_json(payload),
        );
    }
    if review_ready {
        rt.state.walkthrough_marks.insert(
            ("run-142".to_owned(), "walkthrough".to_owned()),
            WalkthroughMarks::loaded(WalkthroughReviewState {
                version: 1,
                walkthrough: "walkthroughs/test.md".to_owned(),
                pr: Some(188),
                stamp: "a91f4c82d1b20e31".to_owned(),
                sections: BTreeMap::new(),
                files: BTreeMap::new(),
            }),
        );
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements() {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

fn click_key(rt: &mut Runtime<AppState>, key: &str) {
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let (x, y) = rt
        .find(key)
        .unwrap_or_else(|| panic!("expected key `{key}` to be mounted"));
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

fn drain_commands(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    let mut out = Vec::new();
    while let Ok(cmd) = rx.try_recv() {
        out.push(cmd);
    }
    out
}

/// The number of the last read of review marks that the app sent.
fn marks_read(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Option<u64> {
    let mut commands = drain_commands(rx).into_iter().rev();
    commands.find_map(|command| match command {
        AppCommand::LoadWalkthroughReview { read, .. } => Some(read),
        _ => None,
    })
}

fn apply_event(rt: &mut Runtime<AppState>, event: BackendEvent) {
    let mut dummy_tx = Tx::default();
    rt.state.apply_backend_event(event, &mut dummy_tx);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

#[test]
fn all_sixteen_blocks_preset_placeholder_and_hostile_xss_render_safely() {
    let xss = "<script>alert(1)</script><img src=x onerror=alert(2)>";
    let blocks: Vec<Value> = vec![
        json!({
            "b": "md",
            "nodes": [
                { "h": "Inline Coverage" },
                {
                    "p": [
                        "Plain text ",
                        { "b": ["bold ", { "i": ["nested italic"] }] },
                        " ",
                        { "c": "inline_code()" },
                        " ",
                        { "m": "ModelName" },
                        " ",
                        { "tag": "badge-tag" },
                        " ",
                        [xss]
                    ]
                },
                { "list": [["First item"], ["Second item"]], "ordered": true }
            ]
        }),
        json!({ "b": "callout", "tone": "key", "body": ["Key insight body."] }),
        json!({ "b": "callout", "tone": "warn", "body": ["Warning note body."] }),
        json!({ "b": "callout", "body": ["Neutral note body."] }),
        json!({
            "b": "fields",
            "rows": [{
                "name": "cursor_id",
                "kind": "u64",
                "badges": ["required"],
                "tags": ["indexed"],
                "note": ["Monotonic sequence cursor."]
            }]
        }),
        json!({
            "b": "method",
            "decorator": "#[inline]",
            "sig": "pub fn apply(&mut self, ev: Event)",
            "chips": ["pure"],
            "body": ["Applies one event deterministically."]
        }),
        json!({
            "b": "tests",
            "items": [{
                "name": "test_idempotent_replay",
                "kind": "unit",
                "ref": "src/demo.rs:42",
                "scenario": ["Replays the same batch twice."],
                "asserts": [["State hash stays identical."]]
            }]
        }),
        json!({
            "b": "matrix",
            "head": ["Read", "Write"],
            "rows": [{ "label": "operator", "cells": [true, false] }]
        }),
        json!({
            "b": "table",
            "head": [["Key"], ["Value"]],
            "rows": [[["timeout_ms"], ["5000"]]],
            "firstColMono": true
        }),
        json!({
            "b": "i18n",
            "rows": [{
                "path": "i18n/fr.po",
                "status": "M",
                "lang": "fr",
                "additions": 10,
                "deletions": 2,
                "entries": { "new": 3, "updated": 1, "removed": 0 },
                "note": "Walkthrough labels"
            }],
            "note": ["All strings reviewed."]
        }),
        json!({
            "b": "cards",
            "cols": 2,
            "items": [
                { "icon": "shield", "title": "Safe AST", "body": [["Zero raw HTML."]] },
                { "icon": "code", "title": "GPU Native", "body": [["Crisp text & vectors."]] }
            ]
        }),
        json!({
            "b": "patterns",
            "items": [{
                "icon": "layers",
                "term": "One-shot decode",
                "ref": "src/state.rs:1200",
                "body": ["Decoded once on event arrival."]
            }]
        }),
        json!({ "b": "attrs", "items": ["idempotent", "zero-unsafe", "offline"] }),
        json!({ "b": "fence", "lang": "rust", "source": "let x = 42;\nprintln!(\"{x}\");" }),
        json!({
            "b": "code",
            "file": "src/demo.rs",
            "from": 1,
            "to": 2,
            "lang": "rust",
            "view": "plain",
            "lines": ["fn run() {}", "new();"],
            "changed": [2],
            "mark": [1]
        }),
        json!({ "b": "files", "paths": ["src/demo.rs"] }),
        json!({
            "b": "diagram",
            "intro": ["Component graph:"],
            "hint": ["Hover a node to focus neighbours."],
            "nodes": [
                { "id": "a", "model": "Alpha", "change": "new", "col": 0, "row": 0, "compartments": [] },
                { "id": "b", "model": "Beta", "change": "mod", "col": 1, "row": 0, "compartments": [] }
            ],
            "edges": [
                { "from": "a", "to": "b", "kind": "new", "label": "feeds", "thick": true }
            ]
        }),
        json!({ "b": "mermaid", "source": "flowchart LR\n  A[Start] --> B[End]" }),
        json!({ "b": "custom/widget", "ignoredProp": 123 }),
    ];

    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Kitchen Sink Walkthrough",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": { "scope": "all-blocks" },
        "pr": {
            "number": 188,
            "url": "https://github.com/acme/core/pull/188",
            "author": "operator",
            "state": "open",
            "base": "main",
            "head": "a91f4c82d1b20e31",
            "commits": 2,
            "stats": { "files": 1, "additions": 5, "deletions": 2 }
        },
        "files": [
            {
                "path": "src/demo.rs",
                "status": "M",
                "additions": 5,
                "deletions": 2,
                "why": "Updates core state transitions.",
                "hash": "fh-demo",
                "lang": "rust",
                "diff": {
                    "unified": "@@ -1,2 +1,3 @@\n fn run() {}\n-old();\n+new();\n+extra();",
                    "newContent": "fn run() {}\nnew();\nextra();\n"
                }
            }
        ],
        "nav": [
            { "kind": "section", "label": "All Blocks", "icon": "book", "ref": "sec-all" }
        ],
        "sections": [
            {
                "id": "sec-all",
                "title": "All Blocks",
                "icon": "book",
                "badge": { "label": "New", "tone": "new" },
                "file": "src/demo.rs",
                "hash": "sh-all",
                "blocks": blocks
            }
        ],
        "errors": [
            {
                "code": "E_REF",
                "message": "Symbol moved since pin",
                "reference": "src/old.rs:9",
                "sectionId": "sec-all",
                "line": 9
            }
        ],
        "sourcePath": "walkthroughs/test.md"
    });

    let (rt, _rx) = build_with_payload(payload, true);
    let texts = collect_text(&rt);

    assert!(texts.iter().any(|t| t == "All Blocks"));
    assert!(texts.iter().any(|t| t == "Key point"));
    assert!(texts.iter().any(|t| t == "Warning"));
    assert!(texts.iter().any(|t| t == "cursor_id"));
    assert!(texts.iter().any(|t| t.contains("pub fn apply")));
    assert!(texts.iter().any(|t| t == "test_idempotent_replay"));
    assert!(texts.iter().any(|t| t == "operator"));
    assert!(texts.iter().any(|t| t == "timeout_ms"));
    assert!(texts.iter().any(|t| t == "i18n/fr.po"));
    assert!(texts.iter().any(|t| t == "Safe AST"));
    assert!(texts.iter().any(|t| t == "One-shot decode"));
    assert!(texts.iter().any(|t| t == "zero-unsafe"));
    assert!(texts.iter().any(|t| t == "let x = 42;"));
    assert!(texts.iter().any(|t| t == "Alpha"));
    assert!(
        texts
            .iter()
            .any(|t| t == "No renderer for “custom/widget” blocks.")
    );
    assert!(texts.iter().any(|t| t == "E_REF"));
    assert_eq!(
        keyed(&rt.elements(), "walkthrough-section-error-sec-all-0").role,
        "note"
    );
    assert!(
        texts
            .iter()
            .any(|t| t.contains("<script>alert(1)</script>")),
        "hostile HTML/XSS string must render literally as safe text"
    );
}

#[test]
fn nav_review_progress_mark_reviewed_hide_reviewed_and_next_unreviewed() {
    let (mut rt, mut rx) = build_scene("task-walkthrough");
    let texts = collect_text(&rt);
    assert!(
        texts.iter().any(|t| t == "1 / 3 reviewed"),
        "task-walkthrough scene starts with 1 / 3 reviewed"
    );
    assert!(rt.find("walkthrough-section-body-overview").is_some());

    // Toggle Hide reviewed -> reviewed section `overview` collapses its body.
    click_key(&mut rt, "walkthrough-nav-hide-reviewed");
    assert!(rt.find("walkthrough-section-body-overview").is_none());
    assert!(rt.find("walkthrough-section-collapsed-overview").is_some());

    // Mark `architecture` reviewed -> dispatches SaveWalkthroughReview and increments progress.
    click_key(&mut rt, "walkthrough-mark-reviewed-architecture");
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::SaveWalkthroughReview { run_id, name, state, .. }
                if run_id == "run-142"
                    && name == "walkthrough"
                    && state.sections.contains_key("architecture")
                    && state.sections.contains_key("overview")
        )),
        "Mark reviewed must dispatch SaveWalkthroughReview, got: {cmds:?}"
    );
    let after_mark = collect_text(&rt);
    assert!(after_mark.iter().any(|t| t == "2 / 3 reviewed"));

    // Click "Next unreviewed" -> jumps active section to `files-and-tests`.
    click_key(&mut rt, "walkthrough-nav-next-unreviewed");
    let active_sec = rt
        .state
        .active_task
        .as_ref()
        .and_then(|ts| ts.walkthrough.active_section.as_deref());
    assert_eq!(active_sec, Some("files-and-tests"));
}

#[test]
fn code_block_switches_views_and_shows_expect_mismatch_banner() {
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Code Block Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "Excerpt", "ref": "sec-code" }],
        "sections": [{
            "id": "sec-code",
            "title": "Excerpt",
            "hash": "sh-code",
            "blocks": [{
                "b": "code",
                "file": "src/lib.rs",
                "from": 10,
                "to": 12,
                "lang": "rust",
                "view": "plain",
                "lines": ["fn actual() {", "    let added = 1;", "}"],
                "changed": [11],
                "mark": [10],
                "expect": { "value": "fn expected()", "status": "mismatch" }
            }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/code.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    assert!(rt.find("wt-block-0-0-expect-mismatch").is_some());
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "expect mismatch"));

    // Switch plain -> change -> diff.
    click_key(&mut rt, "wt-block-0-0-view/segment1");
    assert_eq!(
        rt.state
            .active_task
            .as_ref()
            .and_then(|ts| ts.walkthrough.code_views.get("wt-block-0-0"))
            .copied(),
        Some(CodeView::Change)
    );

    click_key(&mut rt, "wt-block-0-0-view/segment2");
    assert_eq!(
        rt.state
            .active_task
            .as_ref()
            .and_then(|ts| ts.walkthrough.code_views.get("wt-block-0-0"))
            .copied(),
        Some(CodeView::Diff)
    );
    assert!(rt.find("wt-block-0-0-diff-rows").is_some());
    let diff_texts = collect_text(&rt);
    assert!(diff_texts.iter().any(|t| t == "    let added = 1;"));
    assert!(
        !diff_texts.iter().any(|t| t.starts_with("@@ ")),
        "CodeBlock diff mode must hide synthetic @@ hunk headers"
    );
}

#[test]
fn file_browser_groups_blob_load_unified_split_gap_expand_and_viewed() {
    let mut full_lines = Vec::new();
    for i in 1..=30 {
        if i == 25 {
            full_lines.push("line_25_new();".to_owned());
        } else {
            full_lines.push(format!("line_{i}();"));
        }
    }
    let full_text = format!("{}\n", full_lines.join("\n"));

    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "File Browser Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [{
            "path": "src/big.rs",
            "status": "M",
            "additions": 1,
            "deletions": 1,
            "hash": "fh-big",
            "lang": "rust",
            "diff": {
                "unified": "@@ -24,3 +24,3 @@\n line_24();\n-line_25_old();\n+line_25_new();\n line_26();",
                "contentOmitted": "referenced",
                "newBlob": "9999999999999999999999999999999999999999"
            }
        }],
        "nav": [{ "kind": "section", "label": "Files", "ref": "sec-files" }],
        "sections": [{
            "id": "sec-files",
            "title": "Files",
            "hash": "sh-files",
            "blocks": [{
                "b": "files",
                "paths": [],
                "groups": [{
                    "label": "Core Changes",
                    "paths": ["src/big.rs"]
                }]
            }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/files.md"
    });

    let (mut rt, mut rx) = build_with_payload(payload, true);
    let file_key = "wt-block-0-0:g0:0:src/big.rs";

    // Group starts collapsed.
    assert!(rt.find(file_key).is_none());
    click_key(&mut rt, "wt-block-0-0-group-0");
    assert!(rt.find(file_key).is_some());

    // Open file -> auto-dispatches LoadProjectBlob for `blob-sha-999`.
    click_key(&mut rt, &format!("{file_key}-toggle"));
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadProjectBlob { task, project, repository, sha }
                if *task == page_key()
                    && project == "core"
                    && repository == "acme/core"
                    && sha == "9999999999999999999999999999999999999999"
        )),
        "opening a referenced file must dispatch LoadProjectBlob, got: {cmds:?}"
    );

    // Deliver blob text -> HunkGap becomes expandable.
    apply_event(
        &mut rt,
        BackendEvent::ProjectBlobLoaded {
            task: page_key(),
            sha: "9999999999999999999999999999999999999999".to_owned(),
            result: Ok(full_text),
        },
    );
    let gap_all_key = format!("{file_key}-gap-0-all");
    assert!(rt.find(&gap_all_key).is_some());
    assert!(!collect_text(&rt).iter().any(|t| t == "line_12();"));

    // Click Expand all -> hidden context lines appear.
    click_key(&mut rt, &gap_all_key);
    assert!(collect_text(&rt).iter().any(|t| t == "line_12();"));

    // Switch Unified -> Split.
    assert!(rt.find(&format!("{file_key}-unified")).is_some());
    click_key(&mut rt, "wt-block-0-0_g0_0_src_big.rs-mode/segment1");
    assert!(rt.find(&format!("{file_key}-split")).is_some());
    assert!(rt.find(&format!("{file_key}-unified")).is_none());

    // Toggle Viewed checkbox -> dispatches SaveWalkthroughReview with `sec-files//src/big.rs`.
    click_key(&mut rt, &format!("{file_key}-viewed"));
    let save_cmds = drain_commands(&mut rx);
    assert!(
        save_cmds.iter().any(|c| matches!(
            c,
            AppCommand::SaveWalkthroughReview { run_id, name, state, .. }
                if run_id == "run-142"
                    && name == "walkthrough"
                    && state.files.contains_key("sec-files//src/big.rs")
        )),
        "toggling Viewed must dispatch SaveWalkthroughReview, got: {save_cmds:?}"
    );
}

#[test]
fn diagram_node_jump_and_mermaid_flowchart_sequence_and_unsupported_fallback() {
    let diag_blocks = vec![
        json!({
            "b": "diagram",
            "nodes": [
                {
                    "id": "src",
                    "model": "Source",
                    "nlabel": "entry",
                    "change": "new",
                    "badge": "New",
                    "ref": "sec-target",
                    "col": 0,
                    "row": 0,
                    "compartments": [
                        { "label": "Fields", "rows": [["id: ", { "c": "u64" }]] }
                    ]
                },
                {
                    "id": "dst",
                    "model": "Sink",
                    "change": "ctx",
                    "col": 1,
                    "row": 0,
                    "compartments": []
                }
            ],
            "edges": [
                { "from": "src", "to": "dst", "kind": "derived", "label": "emits", "thick": false }
            ]
        }),
        json!({
            "b": "mermaid",
            "source": "flowchart TD\n  subgraph Core\n    A([Start]) --> B{Check}\n    B -->|ok| C((Done))\n    B -.->|retry| A\n  end"
        }),
        json!({
            "b": "mermaid",
            "source": "sequenceDiagram\n  actor Op as Operator\n  participant Srv as Server\n  Op->>Srv: Open walkthrough\n  alt cached\n    Srv-->>Op: 200 payload\n  else missing\n    Srv-xOp: 404 error\n  end\n  Note over Srv: Reconciles marks"
        }),
        json!({
            "b": "mermaid",
            "source": "pie title Coverage Breakdown\n  \"Unit\" : 60\n  \"Integration\" : 40"
        }),
        json!({
            "b": "mermaid",
            "source": "kanban\n  todo[Unsupported board]"
        }),
    ];
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Diagrams Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [
            { "kind": "section", "label": "Diagrams", "ref": "sec-diag" },
            { "kind": "section", "label": "Target", "ref": "sec-target" }
        ],
        "sections": [
            {
                "id": "sec-diag",
                "title": "Diagrams",
                "hash": "sh-diag",
                "blocks": diag_blocks
            },
            {
                "id": "sec-target",
                "title": "Target",
                "hash": "sh-target",
                "blocks": [
                    { "b": "md", "nodes": [{ "p": ["Destination section."] }] }
                ]
            }
        ],
        "errors": [],
        "sourcePath": "walkthroughs/diag.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    let texts = collect_text(&rt);

    assert!(texts.iter().any(|t| t == "Source"));
    assert!(texts.iter().any(|t| t == "Check"));
    assert!(texts.iter().any(|t| t == "Open walkthrough"));
    assert!(texts.iter().any(|t| t == "Coverage Breakdown"));
    assert!(texts.iter().any(|t| t == "Unit"));
    assert!(rt.find("wt-block-0-3-unsupported-header").is_none());
    assert!(rt.find("wt-block-0-4-unsupported-header").is_some());
    assert!(
        texts
            .iter()
            .any(|t| t == "This diagram could not be drawn; its source is shown instead.")
    );
    assert!(texts.iter().any(|t| t.contains("kanban")));

    // Clicking diagram node with `ref: "sec-target"` jumps active section.
    click_key(&mut rt, "wt-block-0-0-node-0-src");
    let active = rt
        .state
        .active_task
        .as_ref()
        .and_then(|ts| ts.walkthrough.active_section.as_deref());
    assert_eq!(active, Some("sec-target"));
}

#[test]
fn review_reconciliation_before_output_load_picker_escape_and_fr_decode_error() {
    let (mut rt, mut rx) = build_scene("task");
    if let Some(ts) = rt.state.active_task.as_mut() {
        if let Some(task) = ts.task.as_mut() {
            task.outputs.clear();
            task.outputs.push(TaskOutputView {
                run_id: "run-142".to_owned(),
                attempt_id: "att-2".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("bbbb2222cccc3333".to_owned()),
                size: 2048,
                created_at: "2026-12-08T21:30:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: false,
            });
            task.outputs.push(TaskOutputView {
                run_id: "run-141".to_owned(),
                attempt_id: "att-1".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("aaaa1111bbbb2222".to_owned()),
                size: 1024,
                created_at: "2026-12-08T20:00:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: true,
            });
        }
        ts.active_tab = Some(TaskTab::Walkthrough);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Open picker popover with 2 walkthroughs and dismiss with Escape.
    click_key(&mut rt, "task-walkthrough-picker-btn");
    assert!(rt.find("task-walkthrough-picker-menu").is_some());
    rt.key(KeyEvent::from(Key::Escape));
    rt.frame(1.0 / 60.0);
    assert!(rt.find("task-walkthrough-picker-menu").is_none());

    rt.state
        .load_walkthrough_marks("run-142".to_owned(), "walkthrough".to_owned());
    let read = marks_read(&mut rx).expect("a read of the marks");
    // Deliver WalkthroughReviewLoaded BEFORE StepOutputLoaded with one stale hash and one matching hash.
    let mut stored_sections = BTreeMap::new();
    stored_sections.insert(
        "s1".to_owned(),
        ReviewMark {
            hash: "hash-s1-kept".to_owned(),
            at: "2026-12-08T21:00:00Z".to_owned(),
        },
    );
    stored_sections.insert(
        "s2".to_owned(),
        ReviewMark {
            hash: "hash-s2-old".to_owned(),
            at: "2026-12-08T21:00:00Z".to_owned(),
        },
    );
    apply_event(
        &mut rt,
        BackendEvent::WalkthroughReviewLoaded {
            run_id: "run-142".to_owned(),
            name: "walkthrough".to_owned(),
            read,
            result: Ok(Some(WalkthroughReviewState {
                version: 1,
                walkthrough: "walkthroughs/pr-188.md".to_owned(),
                pr: Some(188),
                stamp: "aaaa1111".to_owned(),
                sections: stored_sections,
                files: BTreeMap::new(),
            })),
        },
    );

    // Now deliver StepOutputLoaded -> must reconcile, mount ResetBanner, and auto-save!
    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            task: page_key(),
            run_id: "run-142".to_owned(),
            name: "walkthrough".to_owned(),
            pruned: false,
            result: Ok(json!({
                "format": 2,
                "walkthrough": 1,
                "title": "Reconciled",
                "commit": "bbbb2222cccc3333",
                "headDistance": 0,
                "lang": "en",
                "meta": {},
                "files": [],
                "nav": [],
                "sections": [
                    { "id": "s1", "title": "Kept Section", "hash": "hash-s1-kept", "blocks": [] },
                    { "id": "s2", "title": "Changed Section", "hash": "hash-s2-new", "blocks": [] }
                ],
                "errors": [],
                "sourcePath": "walkthroughs/pr-188.md"
            })),
        },
    );
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::SaveWalkthroughReview { run_id, name, state, .. }
                if run_id == "run-142"
                    && name == "walkthrough"
                    && state.sections.contains_key("s1")
                    && !state.sections.contains_key("s2")
        )),
        "StepOutputLoaded after WalkthroughReviewLoaded must reconcile and auto-save, got: {cmds:?}"
    );
    assert!(rt.find("walkthrough-reset-banner").is_some());

    // Switch to second walkthrough via picker and deliver a French unsupported format payload.
    click_key(&mut rt, "task-walkthrough-picker-btn");
    click_key(&mut rt, "walkthrough-pick-att-1/walkthrough");
    let pick_cmds = drain_commands(&mut rx);
    assert!(pick_cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadStepOutput { task, run_id, name }
            if *task == page_key() && run_id == "run-141" && name == "walkthrough"
    )));
    assert!(pick_cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadWalkthroughReview { run_id, name, .. }
            if run_id == "run-141" && name == "walkthrough"
    )));

    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            task: page_key(),
            run_id: "run-141".to_owned(),
            name: "walkthrough".to_owned(),
            pruned: false,
            result: Ok(json!({ "format": 99, "lang": "fr" })),
        },
    );
    assert!(rt.find("task-walkthrough-decode-error").is_some());
    let fr_texts = collect_text(&rt);
    assert!(
        fr_texts
            .iter()
            .any(|t| t.contains("Format de balade non pris en charge"))
    );
}

#[test]
fn switching_walkthroughs_clears_transient_state_and_preserves_review_settings() {
    let (mut rt, _rx) = build_scene("task");
    if let Some(ts) = rt.state.active_task.as_mut() {
        if let Some(task) = ts.task.as_mut() {
            task.outputs.clear();
            task.outputs.push(TaskOutputView {
                run_id: "run-2".to_owned(),
                attempt_id: "att-2".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("bbbb2222cccc3333".to_owned()),
                size: 2048,
                created_at: "2026-12-08T21:30:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: false,
            });
            task.outputs.push(TaskOutputView {
                run_id: "run-1".to_owned(),
                attempt_id: "att-1".to_owned(),
                name: "walkthrough".to_owned(),
                output_type: "balade.walkthrough".to_owned(),
                commit: Some("aaaa1111bbbb2222".to_owned()),
                size: 1024,
                created_at: "2026-12-08T20:00:00Z".to_owned(),
                pruned_at: None,
                item: 188,
                pull_request: Some(188),
                stale: true,
            });
        }
        ts.active_tab = Some(TaskTab::Walkthrough);
        ts.walkthrough.hide_reviewed = true;
        ts.walkthrough.active_section = Some("sec-1".to_owned());
        ts.walkthrough.revealed_sections.insert("sec-1".to_owned());
        ts.walkthrough
            .expanded_file_groups
            .insert("grp-0".to_owned());
        ts.walkthrough
            .expanded_files
            .insert("wt-block-0-0:p0:src/lib.rs".to_owned());
        ts.walkthrough.file_diff_modes.insert(
            "wt-block-0-0:p0:src/lib.rs".to_owned(),
            crate::state::WalkthroughDiffMode::Split,
        );
        ts.walkthrough
            .code_views
            .insert("wt-block-0-1".to_owned(), CodeView::Diff);
        ts.walkthrough
            .code_collapsed
            .insert("wt-block-0-1".to_owned(), true);
        ts.walkthrough
            .diagram_hover
            .for_diagram("wt-block-0-2")
            .set_hovered_for("n1", true);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click_key(&mut rt, "task-walkthrough-picker-btn");
    click_key(&mut rt, "walkthrough-pick-att-1/walkthrough");

    let wt = &rt.state.active_task.as_ref().unwrap().walkthrough;
    assert!(wt.active_section.is_none());
    assert!(wt.revealed_sections.is_empty());
    assert!(wt.expanded_file_groups.is_empty());
    assert!(wt.expanded_files.is_empty());
    assert!(wt.file_diff_modes.is_empty());
    assert!(wt.file_gap_expansions.is_empty());
    assert!(wt.file_diff_cache.is_empty());
    assert!(wt.code_views.is_empty());
    assert!(wt.code_collapsed.is_empty());
    assert!(!wt.diagram_hover.has_any_hover());
    assert!(
        wt.hide_reviewed,
        "hide_reviewed preference must be preserved"
    );
}

#[test]
fn blob_failure_retry_via_button_and_reopen_redispatches_load_project_blob() {
    let sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Blob Retry Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [{
            "path": "src/retry.rs",
            "status": "M",
            "additions": 1,
            "deletions": 1,
            "hash": "fh-retry",
            "lang": "rust",
            "diff": {
                "unified": "@@ -10,3 +10,3 @@\n line_10();\n-old();\n+new();\n line_12();",
                "contentOmitted": "referenced",
                "newBlob": sha
            }
        }],
        "nav": [{ "kind": "section", "label": "Retry", "ref": "sec-retry" }],
        "sections": [{
            "id": "sec-retry",
            "title": "Retry",
            "hash": "sh-retry",
            "blocks": [{ "b": "files", "paths": ["src/retry.rs"] }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/retry.md"
    });

    let (mut rt, mut rx) = build_with_payload(payload, true);
    let file_key = "wt-block-0-0:p0:src/retry.rs";

    // Open file -> dispatches first LoadProjectBlob.
    click_key(&mut rt, &format!("{file_key}-toggle"));
    let first = drain_commands(&mut rx);
    assert!(first.iter().any(|c| matches!(
        c,
        AppCommand::LoadProjectBlob { sha: s, .. } if s == sha
    )));

    // Fail the blob fetch -> Retry button mounts beside the unavailable notice.
    apply_event(
        &mut rt,
        BackendEvent::ProjectBlobLoaded {
            task: page_key(),
            sha: sha.to_owned(),
            result: Err("503 temporary error".to_owned()),
        },
    );
    let retry_key = format!("{file_key}-blob-retry");
    assert!(
        rt.find(&retry_key).is_some(),
        "failed blob load must mount inline Retry button"
    );

    // Click Retry -> clears failed flag and re-dispatches LoadProjectBlob.
    click_key(&mut rt, &retry_key);
    let second = drain_commands(&mut rx);
    assert!(second.iter().any(|c| matches!(
        c,
        AppCommand::LoadProjectBlob { sha: s, .. } if s == sha
    )));

    // Fail again, collapse file, then reopen -> reopening clears failed and re-dispatches!
    apply_event(
        &mut rt,
        BackendEvent::ProjectBlobLoaded {
            task: page_key(),
            sha: sha.to_owned(),
            result: Err("503 again".to_owned()),
        },
    );
    click_key(&mut rt, &format!("{file_key}-toggle")); // collapse
    assert!(drain_commands(&mut rx).is_empty());
    click_key(&mut rt, &format!("{file_key}-toggle")); // reopen
    let third = drain_commands(&mut rx);
    assert!(
        third.iter().any(|c| matches!(
            c,
            AppCommand::LoadProjectBlob { sha: s, .. } if s == sha
        )),
        "reopening a previously failed blob row must retry LoadProjectBlob, got: {third:?}"
    );
}

#[test]
fn section_dom_key_escapes_slashes_and_jump_reveals_hidden_reviewed_section() {
    use crate::ui::task_detail::walkthrough::section_dom_key;

    let key_slash = section_dom_key("src/auth");
    assert!(
        !key_slash.contains('/'),
        "section_dom_key must never contain '/'"
    );
    assert_eq!(key_slash, "walkthrough-section-src~2Fauth");
    assert_eq!(section_dom_key("a~b/c"), "walkthrough-section-a~7Eb~2Fc");

    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Slash & Reveal Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [
            { "kind": "section", "label": "Auth Module", "ref": "src/auth" },
            { "kind": "section", "label": "Next", "ref": "next" }
        ],
        "sections": [
            {
                "id": "src/auth",
                "title": "Auth Module",
                "hash": "sh-auth",
                "blocks": [{ "b": "md", "nodes": [{ "p": ["Auth implementation details."] }] }]
            },
            {
                "id": "next",
                "title": "Next",
                "hash": "sh-next",
                "related": ["src/auth"],
                "blocks": [{ "b": "md", "nodes": [{ "p": ["Follow-up section."] }] }]
            }
        ],
        "errors": [],
        "sourcePath": "walkthroughs/auth.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    // Mark `src/auth` reviewed and enable Hide reviewed.
    click_key(&mut rt, "walkthrough-mark-reviewed-src~2Fauth");
    click_key(&mut rt, "walkthrough-nav-hide-reviewed");
    assert!(rt.find("walkthrough-section-body-src~2Fauth").is_none());
    assert!(
        rt.find("walkthrough-section-collapsed-src~2Fauth")
            .is_some()
    );

    // Jump to `src/auth` via Nav -> reveals `src/auth` without disabling `hide_reviewed` globally!
    click_key(&mut rt, "walkthrough-nav-item-src~2Fauth-0");
    assert!(
        rt.find("walkthrough-section-body-src~2Fauth").is_some(),
        "jumping to a hidden reviewed section must reveal its body"
    );
    let wt = &rt.state.active_task.as_ref().unwrap().walkthrough;
    assert!(
        wt.hide_reviewed,
        "revealing one hidden section must keep hide_reviewed enabled globally"
    );
    assert!(wt.revealed_sections.contains("src/auth"));

    // Toggling Hide reviewed off clears revealed_sections.
    click_key(&mut rt, "walkthrough-nav-hide-reviewed");
    assert!(
        rt.state
            .active_task
            .as_ref()
            .unwrap()
            .walkthrough
            .revealed_sections
            .is_empty()
    );
}

#[test]
fn hunk_gap_buttons_respect_leading_between_and_trailing_positions() {
    // 80-line file with hunks at lines 26..28 and 55..57:
    // - gap 0 (Leading): lines 1..25 (25 hidden > 20) -> Expand up + Expand all (NO Expand down)
    // - gap 1 (Between): lines 29..54 (26 hidden > 20) -> Expand up + Expand down + Expand all
    // - gap 2 (Trailing): lines 58..80 (23 hidden > 20) -> Expand down + Expand all (NO Expand up)
    let mut lines = Vec::new();
    for i in 1..=80 {
        if i == 27 {
            lines.push("changed_27_new();".to_owned());
        } else if i == 56 {
            lines.push("changed_56_new();".to_owned());
        } else {
            lines.push(format!("line_{i}();"));
        }
    }
    let full = format!("{}\n", lines.join("\n"));
    let unified = "@@ -26,3 +26,3 @@\n line_26();\n-changed_27_old();\n+changed_27_new();\n line_28();\n@@ -55,3 +55,3 @@\n line_55();\n-changed_56_old();\n+changed_56_new();\n line_57();";

    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Gap Positions Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [{
            "path": "src/gaps.rs",
            "status": "M",
            "additions": 2,
            "deletions": 2,
            "hash": "fh-gaps",
            "lang": "rust",
            "diff": {
                "unified": unified,
                "newContent": full
            }
        }],
        "nav": [{ "kind": "section", "label": "Gaps", "ref": "sec-gaps" }],
        "sections": [{
            "id": "sec-gaps",
            "title": "Gaps",
            "hash": "sh-gaps",
            "blocks": [{ "b": "files", "paths": ["src/gaps.rs"] }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/gaps.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    let fk = "wt-block-0-0:p0:src/gaps.rs";
    click_key(&mut rt, &format!("{fk}-toggle"));

    // Leading gap (gap 0): Expand up + Expand all, NO Expand down.
    assert!(rt.find(&format!("{fk}-gap-0-up")).is_some());
    assert!(rt.find(&format!("{fk}-gap-0-down")).is_none());
    assert!(rt.find(&format!("{fk}-gap-0-all")).is_some());

    // Between gap (gap 1): Expand up + Expand down + Expand all.
    assert!(rt.find(&format!("{fk}-gap-1-up")).is_some());
    assert!(rt.find(&format!("{fk}-gap-1-down")).is_some());
    assert!(rt.find(&format!("{fk}-gap-1-all")).is_some());

    // Trailing gap (gap 2): Expand down + Expand all, NO Expand up.
    assert!(rt.find(&format!("{fk}-gap-2-up")).is_none());
    assert!(rt.find(&format!("{fk}-gap-2-down")).is_some());
    assert!(rt.find(&format!("{fk}-gap-2-all")).is_some());
}

#[test]
fn live_head_distance_triggers_stale_banner_and_complete_banner_renders_when_all_reviewed() {
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Distance & Complete Test",
        "commit": "1111111111111111",
        "headDistance": 3,
        "lang": "en",
        "meta": {},
        "pr": {
            "number": 188,
            "url": "https://github.com/acme/core/pull/188",
            "author": "operator",
            "state": "open",
            "base": "main",
            "head": "feat/sse-tail",
            "commits": 4,
            "stats": { "files": 1, "additions": 1, "deletions": 0 }
        },
        "files": [],
        "nav": [{ "kind": "section", "label": "Only Section", "ref": "sec-only" }],
        "sections": [{
            "id": "sec-only",
            "title": "Only Section",
            "hash": "sh-only",
            "blocks": [{ "b": "md", "nodes": [{ "p": ["Body."] }] }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/complete.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    // `selected.stale` is false in build_with_payload, yet `live_head_distance` == 3 -> stale banner shows!
    assert!(
        rt.find("task-walkthrough-stale").is_some(),
        "live_head_distance > 0 must display stale warning banner"
    );
    let texts = collect_text(&rt);
    assert!(
        texts
            .iter()
            .any(|t| t.contains("3 commits behind the pull request head")),
        "stale banner must report commit distance, got: {texts:?}"
    );
    assert!(rt.find("walkthrough-complete-banner").is_none());

    // Mark the only section reviewed -> CompleteBanner renders!
    click_key(&mut rt, "walkthrough-mark-reviewed-sec-only");
    assert!(
        rt.find("walkthrough-complete-banner").is_some(),
        "CompleteBanner must appear once all sections are reviewed"
    );
    let after = collect_text(&rt);
    assert!(after.iter().any(|t| t == "All sections reviewed"));
}

#[test]
fn answers_for_the_page_of_another_task_are_ignored() {
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Guard Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "One", "ref": "s1" }],
        "sections": [{
            "id": "s1",
            "title": "One",
            "hash": "h1",
            "blocks": []
        }],
        "errors": [],
        "sourcePath": "walkthroughs/guard.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);

    // Answers for the page of another task must be ignored completely.
    let other_page = TaskKey {
        number: 148,
        ..page_key()
    };
    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            task: other_page.clone(),
            run_id: "other-task-run".to_owned(),
            name: "walkthrough".to_owned(),
            result: Ok(json!({ "unexpected": true })),
            pruned: false,
        },
    );
    apply_event(
        &mut rt,
        BackendEvent::WalkthroughReviewLoaded {
            run_id: "other-task-run".to_owned(),
            name: "walkthrough".to_owned(),
            read: 1,
            result: Ok(None),
        },
    );
    apply_event(
        &mut rt,
        BackendEvent::WalkthroughReviewSaved {
            run_id: "other-task-run".to_owned(),
            name: "walkthrough".to_owned(),
            seq: 1,
            error: Some("err".to_owned()),
        },
    );
    apply_event(
        &mut rt,
        BackendEvent::ProjectBlobLoaded {
            task: other_page.clone(),
            sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_owned(),
            result: Ok("foreign blob".to_owned()),
        },
    );
    let ts = rt.state.active_task.as_ref().unwrap();
    assert!(
        !ts.outputs_cache
            .contains_key(&("other-task-run".to_owned(), "walkthrough".to_owned()))
    );
    assert!(
        !rt.state
            .walkthrough_marks
            .contains_key(&("other-task-run".to_owned(), "walkthrough".to_owned()))
    );
    assert!(
        !ts.walkthrough
            .file_blobs
            .contains_key("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
    );
}

/// Catches marks that a read of them, sent again after a failure, takes back.
#[test]
fn marks_that_failed_to_load_are_locked_while_they_are_read_again() {
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Marks",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "One", "ref": "s1" }],
        "sections": [{ "id": "s1", "title": "One", "hash": "h1", "blocks": [] }],
        "errors": [],
        "sourcePath": "walkthroughs/marks.md"
    });
    let (mut rt, mut rx) = build_with_payload(payload, false);
    let read = |rt: &mut Runtime<AppState>| {
        let state = &mut rt.state;
        state.load_walkthrough_marks("run-142".to_owned(), "walkthrough".to_owned());
        rt.invalidate();
        rt.frame(1.0 / 60.0);
    };
    let answer = |read, result| BackendEvent::WalkthroughReviewLoaded {
        run_id: "run-142".to_owned(),
        name: "walkthrough".to_owned(),
        read,
        result,
    };
    read(&mut rt);
    let first = marks_read(&mut rx).expect("a read of the marks");
    apply_event(&mut rt, answer(first, Err("The server is busy".to_owned())));
    read(&mut rt);
    let second = marks_read(&mut rx).expect("a second read of the marks");
    click_key(&mut rt, "walkthrough-mark-reviewed-s1");
    assert!(drain_commands(&mut rx).is_empty());

    apply_event(&mut rt, answer(second, Ok(None)));
    click_key(&mut rt, "walkthrough-mark-reviewed-s1");
    read(&mut rt);
    let commands = drain_commands(&mut rx);
    assert!(
        matches!(&commands[..], [AppCommand::SaveWalkthroughReview { .. }]),
        "{commands:?}"
    );
}

#[test]
fn pinned_split_layout_timeline_rail_split_diff_columns_and_diagram_hardening() {
    // 1. Verify pinned split layout & timeline connecting rail at both 1440x920 and 1440x3600.
    for height in [920.0_f32, 3600.0_f32] {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-walkthrough-layout"), Some(tx));
        let (_, setup_fn) = scenes()
            .iter()
            .find(|(name, _)| *name == "task-walkthrough")
            .expect("task-walkthrough scene should exist");
        setup_fn(&mut state);

        let mut rt = Runtime::new(state, app_view, (1440.0, height), Env::new(true, 1.0));
        rt.on_key = Some(on_key);
        rt.frame(0.0);
        rt.settle_all();
        rt.frame(1.0 / 60.0);

        let sections_rect = rt
            .presented("walkthrough-sections-scroll")
            .expect("walkthrough-sections-scroll must be mounted")
            .0;
        let nav_rect = rt
            .presented("walkthrough-nav-scroll")
            .expect("walkthrough-nav-scroll must be mounted")
            .0;
        assert!(
            sections_rect[3] > 400.0,
            "sections scroll pane must have positive bounded height at {height}px, got {sections_rect:?}"
        );
        assert!(
            nav_rect[3] > 400.0 && (nav_rect[2] - 268.0).abs() < 2.0,
            "nav scroll pane must stay pinned at 268px wide at {height}px, got {nav_rect:?}"
        );
        // Walkthrough payload must be decoded once in StepOutputCache.
        let wt_cache = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .outputs_cache
            .get(&("run-142".to_owned(), "walkthrough".to_owned()))
            .unwrap();
        assert!(
            wt_cache
                .decoded_walkthrough
                .as_ref()
                .is_some_and(Result::is_ok),
            "walkthrough payload must be decoded in StepOutputCache"
        );
        // Timeline stem must stretch visibly across section 0.
        let stem0 = rt
            .presented("walkthrough-stem-bottom-0")
            .expect("section 0 bottom stem must be mounted")
            .0;
        assert!(
            stem0[3] > 60.0,
            "timeline rail stem must stretch across section height, got {stem0:?}"
        );
    }

    // 2. Verify Split diff keeps strictly 50/50 column widths even with a 200-char line on one side,
    //    and Diagram separates colliding (col, row) coordinates and handles self-loop edges.
    let long_left = format!("let very_long_identifier = \"{}\";", "x".repeat(180));
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Split & Diagram Layout Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [{
            "path": "src/wide.rs",
            "status": "M",
            "additions": 1,
            "deletions": 1,
            "hash": "fh-wide",
            "lang": "rust",
            "diff": {
                "unified": format!("@@ -1,2 +1,2 @@\n-{long_left}\n+short();\n keep();"),
                "newContent": "short();\nkeep();\n"
            }
        }],
        "nav": [{ "kind": "section", "label": "Layout", "ref": "sec-layout" }],
        "sections": [{
            "id": "sec-layout",
            "title": "Layout",
            "hash": "sh-layout",
            "blocks": [
                { "b": "files", "paths": ["src/wide.rs"] },
                {
                    "b": "diagram",
                    "nodes": [
                        {
                            "id": "n1",
                            "model": "First",
                            "change": "new",
                            "col": 0,
                            "row": 0,
                            "compartments": [{ "label": "Fields", "rows": [["very_long_compartment_field_name_that_wraps_across_multiple_lines: Vec<String>"]] }]
                        },
                        {
                            "id": "n2",
                            "model": "Colliding",
                            "change": "mod",
                            "col": 0,
                            "row": 0,
                            "compartments": []
                        }
                    ],
                    "edges": [
                        { "from": "n1", "to": "n1", "kind": "mod", "label": "retry", "thick": false }
                    ]
                }
            ]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/layout.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    let fk = "wt-block-0-0:p0:src/wide.rs";
    click_key(&mut rt, &format!("{fk}-toggle"));
    click_key(&mut rt, "wt-block-0-0_p0_src_wide.rs-mode/segment1");

    let left_rect = rt
        .presented("wt-block-0-0_p0_src_wide.rs-split-l-1")
        .expect("split left pane must be mounted")
        .0;
    let right_rect = rt
        .presented("wt-block-0-0_p0_src_wide.rs-split-r-1")
        .expect("split right pane must be mounted")
        .0;
    assert!(
        (left_rect[2] - right_rect[2]).abs() < 1.5,
        "split diff left/right columns must stay 50/50, got left={left_rect:?} right={right_rect:?}"
    );
    assert!(
        ((left_rect[0] + left_rect[2]) - right_rect[0]).abs() < 1.5,
        "split diff center divider must be flush, got left={left_rect:?} right={right_rect:?}"
    );

    // Colliding (0, 0) diagram nodes must be separated horizontally without overlapping.
    let n1_rect = rt
        .presented("wt-block-0-1-node-0-n1")
        .expect("diagram node 0 must be mounted")
        .0;
    let n2_rect = rt
        .presented("wt-block-0-1-node-1-n2")
        .expect("diagram node 1 must be mounted")
        .0;
    assert!(
        n2_rect[0] >= n1_rect[0] + n1_rect[2],
        "colliding diagram nodes must be shifted apart, got n1={n1_rect:?} n2={n2_rect:?}"
    );
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "retry"));
}

#[test]
fn walkthrough_diagram_hover_isolates_neighbourhood_with_zero_rebuilds_and_zero_live_only_warnings()
{
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Diagram Live Hover Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "Architecture", "ref": "sec-diag" }],
        "sections": [{
            "id": "sec-diag",
            "title": "Architecture",
            "hash": "sh-diag",
            "blocks": [{
                "b": "diagram",
                "nodes": [
                    { "id": "a", "model": "NodeA", "change": "new", "col": 0, "row": 0, "compartments": [] },
                    { "id": "b", "model": "NodeB", "change": "mod", "col": 1, "row": 0, "compartments": [] },
                    { "id": "c", "model": "NodeC", "change": "ctx", "col": 2, "row": 0, "compartments": [] }
                ],
                "edges": [
                    { "from": "a", "to": "b", "kind": "new", "label": "ab", "thick": false },
                    { "from": "b", "to": "c", "kind": "ctx", "label": "bc", "thick": false }
                ]
            }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/diagram-hover.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    let (ax, ay) = rt.find("wt-block-0-0-node-0-a").expect("node A mounted");
    let (cx, cy) = rt.find("wt-block-0-0-node-2-c").expect("node C mounted");

    // 1. Verify exact zero view rebuilds on hover/unhover and live neighbourhood dimming.
    rt.check_live_only(false);
    let baseline_rebuilds = rt.stats.rebuilds;

    rt.pointer_move(ax, ay);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.stats.rebuilds, baseline_rebuilds,
        "hovering a walkthrough diagram node must not rebuild the view"
    );
    {
        let hover = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .walkthrough
            .diagram_hover
            .for_diagram("wt-block-0-0");
        assert_eq!(hover.hovered().as_deref(), Some("a"));
        assert_eq!(hover.node_opacity_value("a"), Some(1.0));
        assert_eq!(hover.node_opacity_value("b"), Some(1.0));
        assert_eq!(hover.node_opacity_value("c"), Some(0.30));
        assert_eq!(hover.edge_label_opacity_value(0), Some(1.0));
        assert_eq!(hover.edge_label_opacity_value(1), Some(0.30));
    }

    // Move to node C -> A dims, B & C stay lit.
    rt.pointer_move(cx, cy);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, baseline_rebuilds);
    {
        let hover = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .walkthrough
            .diagram_hover
            .for_diagram("wt-block-0-0");
        assert_eq!(hover.hovered().as_deref(), Some("c"));
        assert_eq!(hover.node_opacity_value("a"), Some(0.30));
        assert_eq!(hover.node_opacity_value("b"), Some(1.0));
        assert_eq!(hover.node_opacity_value("c"), Some(1.0));
    }

    // Move off diagram -> everything restores to 1.0 with zero rebuilds.
    rt.pointer_move(5.0, 5.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.stats.rebuilds, baseline_rebuilds);
    {
        let hover = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .walkthrough
            .diagram_hover
            .for_diagram("wt-block-0-0");
        assert_eq!(hover.hovered(), None);
        assert_eq!(hover.node_opacity_value("a"), Some(1.0));
        assert_eq!(hover.node_opacity_value("b"), Some(1.0));
        assert_eq!(hover.node_opacity_value("c"), Some(1.0));
    }

    // 2. Re-enable debug live_only check across >250ms hovers -> zero warnings!
    rt.check_live_only(true);
    rt.pointer_move(ax, ay);
    rt.frame(0.4);
    rt.pointer_move(5.0, 5.0);
    rt.frame(0.4);
    assert!(
        rt.live_only_warnings().is_empty(),
        "Walkthrough diagram live hover must emit zero live_only warnings, got: {:?}",
        rt.live_only_warnings()
    );
}

#[test]
fn walkthrough_diagram_hover_clears_stale_hovered_node_on_refresh() {
    let initial_payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Diagram Refresh Test",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "Architecture", "ref": "sec-diag" }],
        "sections": [{
            "id": "sec-diag",
            "title": "Architecture",
            "hash": "sh-diag",
            "blocks": [{
                "b": "diagram",
                "nodes": [
                    { "id": "a", "model": "NodeA", "change": "new", "col": 0, "row": 0, "compartments": [] },
                    { "id": "b", "model": "NodeB", "change": "mod", "col": 1, "row": 0, "compartments": [] },
                    { "id": "c", "model": "NodeC", "change": "ctx", "col": 2, "row": 0, "compartments": [] }
                ],
                "edges": [
                    { "from": "a", "to": "b", "kind": "new", "label": "ab", "thick": false },
                    { "from": "b", "to": "c", "kind": "ctx", "label": "bc", "thick": false }
                ]
            }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/diagram-refresh.md"
    });

    let (mut rt, _rx) = build_with_payload(initial_payload, true);
    let (ax, ay) = rt.find("wt-block-0-0-node-0-a").expect("node A mounted");
    rt.pointer_move(ax, ay);
    rt.frame(1.0 / 60.0);

    {
        let hover = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .walkthrough
            .diagram_hover
            .for_diagram("wt-block-0-0");
        assert_eq!(hover.hovered().as_deref(), Some("a"));
        assert_eq!(hover.node_opacity_value("c"), Some(0.30));
    }

    // Refresh walkthrough so hovered node `a` disappears while `b` and `c` remain.
    let refreshed_payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Diagram Refresh Test",
        "commit": "b91f4c82d1b20e32",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "Architecture", "ref": "sec-diag" }],
        "sections": [{
            "id": "sec-diag",
            "title": "Architecture",
            "hash": "sh-diag",
            "blocks": [{
                "b": "diagram",
                "nodes": [
                    { "id": "b", "model": "NodeB", "change": "mod", "col": 0, "row": 0, "compartments": [] },
                    { "id": "c", "model": "NodeC", "change": "ctx", "col": 1, "row": 0, "compartments": [] }
                ],
                "edges": [
                    { "from": "b", "to": "c", "kind": "ctx", "label": "bc", "thick": false }
                ]
            }]
        }],
        "errors": [],
        "sourcePath": "walkthroughs/diagram-refresh.md"
    });

    if let Some(active) = rt.state.active_task.as_mut() {
        active.outputs_cache.insert(
            ("run-142".to_owned(), "walkthrough".to_owned()),
            crate::state::StepOutputCache::from_walkthrough_json(refreshed_payload),
        );
    }
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let hover = rt
        .state
        .active_task
        .as_ref()
        .unwrap()
        .walkthrough
        .diagram_hover
        .for_diagram("wt-block-0-0");
    assert_eq!(
        hover.hovered(),
        None,
        "stale hovered node ID must clear when removed on diagram refresh"
    );
    assert_eq!(hover.node_opacity_value("b"), Some(1.0));
    assert_eq!(hover.node_opacity_value("c"), Some(1.0));
    assert_eq!(hover.edge_label_opacity_value(0), Some(1.0));
}

#[test]
fn mermaid_renders_all_major_families_natively_and_falls_back_on_kanban() {
    let family_blocks = vec![
        json!({
            "b": "mermaid",
            "source": "flowchart LR\n  Ingest[SSE Stream] --> Reduce(Reducer)\n  Reduce --> Render([GPU Frame])"
        }),
        json!({
            "b": "mermaid",
            "source": "sequenceDiagram\n  participant Client\n  participant Server\n  Client->>Server: GET /api/tasks\n  Server-->>Client: 200 JSON"
        }),
        json!({
            "b": "mermaid",
            "source": "stateDiagram-v2\n  [*] --> Queued\n  Queued --> Running : claim\n  Running --> Succeeded : finish"
        }),
        json!({
            "b": "mermaid",
            "source": "classDiagram\n  class TaskState {\n    +DiffMode diff_mode\n    +sync_pr_diff_state()\n  }\n  class DiffState {\n    +set_files()\n  }\n  TaskState --> DiffState"
        }),
        json!({
            "b": "mermaid",
            "source": "erDiagram\n  PROJECT ||--o{ RUN : owns\n  RUN ||--|{ ATTEMPT : executes"
        }),
        json!({
            "b": "mermaid",
            "source": "pie showData\n  title Test Suite Split\n  \"Unit\" : 75\n  \"Browser\" : 25"
        }),
        json!({
            "b": "mermaid",
            "source": "gitGraph\n  commit id: \"init\"\n  branch feat\n  checkout feat\n  commit id: \"diff-view\"\n  checkout main\n  merge feat"
        }),
        json!({
            "b": "mermaid",
            "source": "kanban\n  todo[<script>alert(1)</script>]"
        }),
    ];
    let payload = json!({
        "format": 2,
        "walkthrough": 1,
        "title": "Native Mermaid Families",
        "commit": "a91f4c82d1b20e31",
        "headDistance": 0,
        "lang": "en",
        "meta": {},
        "files": [],
        "nav": [{ "kind": "section", "label": "Diagrams", "ref": "sec-mermaid" }],
        "sections": [{
            "id": "sec-mermaid",
            "title": "Diagrams",
            "hash": "sh-mermaid",
            "blocks": family_blocks
        }],
        "errors": [],
        "sourcePath": "walkthroughs/mermaid-families.md"
    });

    let (mut rt, _rx) = build_with_payload(payload, true);
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    let texts = collect_text(&rt);

    // All 7 native families render without falling back.
    for idx in 0..7 {
        assert!(
            rt.find(&format!("wt-block-0-{idx}-unsupported-header"))
                .is_none(),
            "native mermaid block {idx} must render natively, not fallback"
        );
    }

    assert!(
        texts.iter().any(|t| t == "SSE Stream"),
        "flowchart label missing"
    );
    assert!(
        texts.iter().any(|t| t == "GET /api/tasks"),
        "sequence label missing"
    );
    assert!(
        texts.iter().any(|t| t == "Queued"),
        "state diagram label missing"
    );
    assert!(
        texts.iter().any(|t| t == "TaskState"),
        "class diagram label missing"
    );
    assert!(
        texts.iter().any(|t| t == "PROJECT"),
        "ER diagram entity missing"
    );
    assert!(
        texts.iter().any(|t| t == "Test Suite Split"),
        "pie title missing"
    );
    assert!(
        texts.iter().any(|t| t == "diff-view"),
        "gitGraph commit missing"
    );

    // Unsupported `kanban` falls back cleanly with badge, copy button, and safe literal source.
    assert!(rt.find("wt-block-0-7-unsupported-header").is_some());
    assert!(rt.find("wt-block-0-7-fallback-badge").is_some());
    assert!(texts.iter().any(|t| t == "kanban"));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("<script>alert(1)</script>")),
        "hostile fallback source must render literally as safe text"
    );

    click_key(&mut rt, "wt-block-0-7-fallback-copy");
    assert_eq!(
        clipboard.text().as_deref().map(String::as_str),
        Some("kanban\n  todo[<script>alert(1)</script>]")
    );
}

#[test]
fn markdown_mermaid_fences_render_natively_in_plain_and_rich_markdown() {
    use rune::{Cx, El, col};
    use usine_rune_core::references::ReferenceScope;

    use crate::ui::markdown::{plain_markdown_el, usine_markdown_el};
    use crate::ui::scenes::seed_ready_base;

    let (tx, _rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-md-mermaid"), Some(tx));
    seed_ready_base(&mut state);

    fn view_md(s: &AppState, _cx: &mut Cx<AppState>) -> El {
        let scope = ReferenceScope {
            project: Some("core"),
            repository: Some("acme/core"),
            sources: &[],
        };
        let plain_src = concat!(
            "```mermaid\n",
            "flowchart LR\n",
            "  Alpha[Input] --> Beta[Output]\n",
            "```\n\n",
            "```mermaid\n",
            "kanban\n",
            "  col[Fallback]\n",
            "```\n"
        );
        let rich_src = concat!(
            "See #142 for details.\n\n",
            "```mermaid\n",
            "stateDiagram-v2\n",
            "  [*] --> Ready\n",
            "  Ready --> Done\n",
            "```\n"
        );
        col()
            .w(820.0)
            .h(960.0)
            .padding(16.0)
            .gap(16.0)
            .child(plain_markdown_el(
                plain_src,
                "plain-mermaid",
                false,
                false,
                &s.theme,
            ))
            .child(usine_markdown_el(
                rich_src,
                scope,
                s,
                "rich-mermaid",
                false,
                false,
                &s.theme,
            ))
    }

    let mut rt = Runtime::new(state, view_md, (820.0, 960.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let keys: Vec<String> = rt.elements().into_iter().filter_map(|e| e.key).collect();
    let texts = collect_text(&rt);

    // Valid mermaid fences mount `diagram` cards in BOTH plain and rich markdown.
    let diagram_count = keys.iter().filter(|k| k.as_str() == "diagram").count();
    assert!(
        diagram_count >= 2,
        "expected >=2 native mermaid diagrams across plain and rich markdown, got {diagram_count}; keys={keys:?}"
    );
    // Unsupported `kanban` fence in plain markdown falls back to a `source` block.
    assert!(
        keys.iter().any(|k| k == "source"),
        "unsupported mermaid fence must fall back to source code block"
    );
    // Rich markdown still resolves inline `#142` TaskChip alongside the native mermaid diagram.
    assert!(
        rt.find("ref-task-rich-mermaid-b0-142-0").is_some(),
        "rich markdown must preserve inline TaskChip next to mermaid fence"
    );
    assert!(texts.iter().any(|t| t == "Input"));
    assert!(texts.iter().any(|t| t == "Ready"));
}
