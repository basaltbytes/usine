//! Unit and headless `rune::Runtime` tests for `TaskDetail`:
//! tab visibility, `Move to` popover, auto-checked `Merge` + confirmation modal,
//! `Files` tab compare picker + native GPU unified diff viewer, `TaskHistory` lane grouping +
//! lazy `Details` + `Load more runs`, and `Outputs` / `Walkthrough`.

use std::path::PathBuf;

use rune::{Env, Runtime, Tx};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    Can, ChangedFileView, FileChangesScope, FileChangesView, FilePatchView, ItemRef, MergeCan,
    Message, PullRequestMergeCheckView, TaskAttemptChangesView, TaskIssueLinkView, TaskMergeView,
    TaskOpenedByView, TaskOutputView, TaskRunLaneView, VerifiedIssueView,
};
use usine_rune_core::commands::{AppCommand, BackendEvent, ReadError};

use crate::state::{AppState, PrCompareChoice, TaskTab, scenes};
use crate::ui::scenes::sample_run_summary;
use crate::ui::task_detail::{available_tabs, history, resolve_active_tab};
use crate::ui::tests::open_page;
use crate::ui::tests_design::keyed;
use crate::ui::{on_key, view as app_view};

fn build_task_runtime() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-task-detail-test"), Some(tx));
    let (_, setup_fn) = scenes()
        .iter()
        .find(|(name, _)| *name == "task")
        .expect("task scene should exist");
    setup_fn(&mut state);

    let mut rt = Runtime::new(state, app_view, (1440.0, 1600.0), Env::new(true, 1.0));
    rt.on_key = Some(on_key);
    rt.frame(0.0);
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

fn apply_event(rt: &mut Runtime<AppState>, event: BackendEvent) {
    let mut dummy_tx = Tx::default();
    rt.state.apply_backend_event(event, &mut dummy_tx);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
}

#[test]
fn tab_visibility_and_default_selection_match_pr_and_walkthrough_presence() {
    let (mut rt, _rx) = build_task_runtime();

    // Scene has 1 PR and no walkthrough -> Result, Files, Issue tabs; defaults to Result.
    {
        let task = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .task
            .as_ref()
            .unwrap();
        assert_eq!(
            available_tabs(task),
            vec![TaskTab::Result, TaskTab::Files, TaskTab::Issue]
        );
        assert_eq!(resolve_active_tab(task, None), TaskTab::Result);
    }
    assert!(rt.find("task-detail-tabs").is_some());

    // Remove PR -> tabs hide completely.
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.items.retain(|i| !i.is_pull_request());
        assert!(available_tabs(task).is_empty());
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("task-detail-tabs").is_none());

    // Add fresh walkthrough with 1 PR -> Files tab hides (walkthrough covers single PR's diff).
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.items.push(usine_rune_core::api::types::TaskItemView {
            item_key: "acme/core#188".to_owned(),
            kind: "pr".to_owned(),
            number: 188,
            title: "PR #188".to_owned(),
            url: "https://github.com/acme/core/pull/188".to_owned(),
            state: "pr-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
            pull_request: None,
        });
        task.outputs.clear();
        task.outputs.push(TaskOutputView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-1".to_owned(),
            name: "walkthrough".to_owned(),
            output_type: "balade.walkthrough".to_owned(),
            commit: Some("a91f4c82d1b20e31".to_owned()),
            size: 2048,
            created_at: "2026-12-08T21:24:00Z".to_owned(),
            pruned_at: None,
            item: 142,
            pull_request: Some(188),
            stale: false,
        });
        assert_eq!(
            available_tabs(task),
            vec![TaskTab::Walkthrough, TaskTab::Result, TaskTab::Issue]
        );
        assert_eq!(resolve_active_tab(task, None), TaskTab::Walkthrough);

        // Stale walkthrough on 1 PR -> Files tab reappears.
        task.outputs[0].stale = true;
        assert_eq!(
            available_tabs(task),
            vec![
                TaskTab::Walkthrough,
                TaskTab::Result,
                TaskTab::Files,
                TaskTab::Issue
            ]
        );

        // Pruned walkthrough on 1 PR -> Files tab reappears.
        task.outputs[0].stale = false;
        task.outputs[0].pruned_at = Some("2026-12-09T00:00:00Z".to_owned());
        assert_eq!(
            available_tabs(task),
            vec![
                TaskTab::Walkthrough,
                TaskTab::Result,
                TaskTab::Files,
                TaskTab::Issue
            ]
        );

        // Multi-PR task with fresh walkthrough -> Files tab stays visible.
        task.outputs[0].pruned_at = None;
        task.items.push(usine_rune_core::api::types::TaskItemView {
            item_key: "acme/core#189".to_owned(),
            kind: "pr".to_owned(),
            number: 189,
            title: "PR #189".to_owned(),
            url: "https://github.com/acme/core/pull/189".to_owned(),
            state: "pr-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
            pull_request: None,
        });
        assert_eq!(
            available_tabs(task),
            vec![
                TaskTab::Walkthrough,
                TaskTab::Result,
                TaskTab::Files,
                TaskTab::Issue
            ]
        );
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("task-tab-walkthrough").is_some());
    assert!(rt.find("task-walkthrough-tab").is_some());

    // PR-only task must omit Issue tab.
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.outputs.clear();
        task.items.clear();
        task.items.push(usine_rune_core::api::types::TaskItemView {
            item_key: "acme/core#188".to_owned(),
            kind: "pr".to_owned(),
            number: 188,
            title: "PR only".to_owned(),
            url: "https://github.com/acme/core/pull/188".to_owned(),
            state: "pr-open".to_owned(),
            labels: Vec::new(),
            conflicting: false,
            pull_request: None,
        });
        assert_eq!(available_tabs(task), vec![TaskTab::Result, TaskTab::Files]);
    }
}

#[test]
fn move_to_popover_dispatches_move_on_current_item() {
    let (mut rt, mut rx) = build_task_runtime();

    // Point `task.current` to the linked PR #188 so MoveItemLane must target #188.
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.current = "acme/core#188".to_owned();
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click_key(&mut rt, "task-move-to-btn");
    assert!(rt.find("task-move-to-menu").is_some());
    // Current lane ("reviewing") must not appear in targets; "working" must appear.
    assert!(rt.find("task-move-lane-reviewing").is_none());
    assert!(rt.find("task-move-lane-working").is_some());

    click_key(&mut rt, "task-move-lane-working");
    assert!(rt.find("task-move-to-menu").is_none());

    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::MoveItemLane {
                project,
                repository,
                number: 188,
                item_key,
                to_lane,
            } if project == "core" && repository == "acme/core" && item_key == "acme/core#188" && to_lane == "working"
        )),
        "Move to must dispatch MoveItemLane targeting current item #188, got: {cmds:?}"
    );
}

#[test]
fn auto_checked_merge_modal_and_refusal_state() {
    let (mut rt, mut rx) = build_task_runtime();

    // Seeded merge check is eligible (squash, a91f4c82d1b20e31).
    click_key(&mut rt, "task-merge-btn-188");
    assert!(rt.find("task-merge-confirm-body").is_some());
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "a91f4c8"));
    assert!(texts.iter().any(|t| t == "squash"));

    // Cancel closes dialog without dispatching MergePull.
    click_key(&mut rt, "task-merge-cancel-btn");
    assert!(rt.find("task-merge-confirm-body").is_none());
    assert!(drain_commands(&mut rx).is_empty());

    // Confirm merge dispatches MergePull with pinned head SHA.
    click_key(&mut rt, "task-merge-btn-188");
    click_key(&mut rt, "task-merge-confirm-btn");
    assert!(rt.find("task-merge-confirm-body").is_none());
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::MergePull {
                repository,
                pull_number: 188,
                head,
            } if repository == "acme/core" && head == "a91f4c82d1b20e31"
        )),
        "Confirm merge must dispatch MergePull, got: {cmds:?}"
    );

    // Refused merge check shows refusal label and disables merge confirmation.
    if let Some(active) = rt.state.active_task.as_mut() {
        active.merging_pr = None;
    }
    apply_event(
        &mut rt,
        BackendEvent::MergeCheckLoaded {
            repository: "acme/core".to_owned(),
            pull_number: 188,
            merge: PullRequestMergeCheckView {
                pull_request: 188,
                head: Some("a91f4c82d1b20e31".to_owned()),
                method: Some("squash".to_owned()),
                can: MergeCan {
                    merge: Can::refused(Message {
                        code: "merge.checks_failed".to_owned(),
                        data: json!({}),
                        message: "A check on the head failed.".to_owned(),
                    }),
                },
            },
        },
    );
    let refused_texts = collect_text(&rt);
    assert!(
        refused_texts
            .iter()
            .any(|t| t == "A check on the head failed.")
    );
    click_key(&mut rt, "task-merge-btn-188");
    assert!(
        rt.find("task-merge-confirm-body").is_none(),
        "disabled refused Merge button must not open confirmation modal"
    );
}

#[test]
fn merge_check_closes_confirmation_and_reports_a_changed_or_missing_head() {
    let (mut rt, _) = build_task_runtime();
    for (head, message) in [
        (
            Some("c0ffee1234567890"),
            "Head moved to c0ffee1 while you confirmed",
        ),
        (None, "Head not recorded yet"),
    ] {
        click_key(&mut rt, "task-merge-btn-188");
        assert!(rt.find("task-merge-confirm-body").is_some());
        apply_event(
            &mut rt,
            BackendEvent::MergeCheckLoaded {
                repository: "acme/core".to_owned(),
                pull_number: 188,
                merge: PullRequestMergeCheckView {
                    pull_request: 188,
                    head: head.map(str::to_owned),
                    method: Some("squash".to_owned()),
                    can: MergeCan {
                        merge: Can::allowed(),
                    },
                },
            },
        );
        assert!(rt.find("task-merge-confirm-body").is_none());
        assert!(rt.find("task-merge-error-banner").is_some());
        assert!(collect_text(&rt).iter().any(|text| text == message));
    }

    click_key(&mut rt, "task-merge-btn-188");
    assert!(
        rt.find("task-merge-confirm-body").is_none(),
        "merge without a checked head SHA must stay disabled"
    );
}

#[test]
fn task_reload_keeps_the_confirmed_head_open_and_reports_a_new_head() {
    let (mut rt, _) = build_task_runtime();
    click_key(&mut rt, "task-merge-btn-188");
    let active = rt.state.active_task.as_ref().unwrap();
    let key = active.key.clone();
    let mut task = active.task.clone().unwrap();
    for head in ["a91f4c82d1b20e31", "c0ffee1234567890"] {
        task.items
            .iter_mut()
            .find_map(|i| i.pull_request.as_mut())
            .unwrap()
            .head = head.into();
        apply_event(
            &mut rt,
            BackendEvent::TaskLoaded {
                etag: None,
                key: key.clone(),
                task: task.clone(),
                item: None,
                merge: None,
            },
        );
        assert_eq!(
            rt.find("task-merge-confirm-body").is_some(),
            head == "a91f4c82d1b20e31"
        );
    }
    assert!(
        collect_text(&rt)
            .iter()
            .any(|t| t == "Head moved to c0ffee1 while you confirmed")
    );
}

#[test]
fn files_tab_compare_picker_and_unified_diff_viewer() {
    let (mut rt, mut rx) = build_task_runtime();

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.attempt_changes.push(TaskAttemptChangesView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-142-1".to_owned(),
            number: 1,
            loop_name: "core/implement".to_owned(),
            pull_request: 188,
            base: "1111111aaaaaaa".to_owned(),
            head: "2222222bbbbbbb".to_owned(),
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Click Files tab -> auto-dispatches LoadPullRequestFiles for WholePullRequest.
    click_key(&mut rt, "task-tab-files");
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadPullRequestFiles {
                project,
                repository,
                pull_number: 188,
                scope: FileChangesScope::PullRequestFiles,
                base,
                head,
            } if project == "core" && repository == "acme/core" && base == "main" && head == "feat/sse-tail"
        )),
        "opening Files tab must dispatch PullRequestFiles load, got: {cmds:?}"
    );

    // Deliver rich FileChangesView with A/M/D/R statuses, omitted patch, and generated file.
    apply_event(
        &mut rt,
        BackendEvent::PullRequestFilesLoaded {
            repository: "acme/core".to_owned(),
            pull_number: 188,
            scope: FileChangesScope::PullRequestFiles,
            base: "main".to_owned(),
            head: "feat/sse-tail".to_owned(),
            stale_head: false,
            result: Ok(FileChangesView {
                base: "main".to_owned(),
                head: "feat/sse-tail".to_owned(),
                files_truncated: false,
                total: Some(5),
                next_offset: None,
                files: vec![
                    ChangedFileView {
                        path: "src/stream.rs".to_owned(),
                        old_path: None,
                        status: "modified".to_owned(),
                        additions: 2,
                        deletions: 1,
                        patch: FilePatchView::Text {
                            text: "@@ -10,3 +10,4 @@\n context_line();\n-old_call();\n+new_call();\n+extra_guard();".to_owned(),
                            truncated: false,
                        },
                        test: false,
                        generated: false,
                    },
                    ChangedFileView {
                        path: "src/new_file.rs".to_owned(),
                        old_path: None,
                        status: "added".to_owned(),
                        additions: 1,
                        deletions: 0,
                        patch: FilePatchView::Text {
                            text: "@@ -0,0 +1,1 @@\n+pub fn fresh() {}".to_owned(),
                            truncated: false,
                        },
                        test: true,
                        generated: false,
                    },
                    ChangedFileView {
                        path: "src/legacy.rs".to_owned(),
                        old_path: None,
                        status: "removed".to_owned(),
                        additions: 0,
                        deletions: 1,
                        patch: FilePatchView::Omitted,
                        test: false,
                        generated: false,
                    },
                    ChangedFileView {
                        path: "src/moved.rs".to_owned(),
                        old_path: Some("src/old_name.rs".to_owned()),
                        status: "renamed".to_owned(),
                        additions: 0,
                        deletions: 0,
                        patch: FilePatchView::Omitted,
                        test: false,
                        generated: false,
                    },
                    ChangedFileView {
                        path: "Cargo.lock".to_owned(),
                        old_path: None,
                        status: "modified".to_owned(),
                        additions: 120,
                        deletions: 40,
                        patch: FilePatchView::Text {
                            text: "@@ -1,1 +1,1 @@\n-v1\n+v2".to_owned(),
                            truncated: false,
                        },
                        test: false,
                        generated: true,
                    },
                ],
            }),
        },
    );

    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "5 files changed"));
    for hint in [
        "No attempt commits recorded for this pull request",
        "Attempts on this pull request pushed no new commits",
    ] {
        assert!(!texts.iter().any(|t| t == hint), "unexpected hint: {hint}");
    }
    assert!(texts.iter().any(|t| t == "A"));
    assert!(texts.iter().any(|t| t == "M"));
    assert!(texts.iter().any(|t| t == "D"));
    assert!(texts.iter().any(|t| t == "R"));
    assert!(texts.iter().any(|t| t == "src/old_name.rs → src/moved.rs"));
    assert!(texts.iter().any(|t| t == "new_call();"));
    assert!(
        texts
            .iter()
            .any(|t| t == "Patch omitted (binary or too large).")
    );
    // Generated file starts collapsed; clicking its header expands it.
    assert!(rt.find("diff-patch-188-4").is_none());
    click_key(&mut rt, "diff-file-header-188-4");
    assert!(rt.find("diff-patch-188-4").is_some());

    // Switch compare picker to Attempt #1 -> dispatches CommitRangeFiles.
    click_key(&mut rt, "pr-compare-attempt-att-142-1");
    let att_cmds = drain_commands(&mut rx);
    assert!(
        att_cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadPullRequestFiles {
                pull_number: 188,
                scope: FileChangesScope::CommitRangeFiles,
                base,
                head,
                ..
            } if base == "1111111aaaaaaa" && head == "2222222bbbbbbb"
        )),
        "attempt compare pill must dispatch CommitRangeFiles, got: {att_cmds:?}"
    );
}

#[test]
fn history_lane_grouping_load_more_runs_details_and_push_jump() {
    let (mut rt, mut rx) = build_task_runtime();

    let r1 = sample_run_summary("run-3", "core/implement", "Succeeded");
    let r2 = sample_run_summary("run-2", "core/review", "Succeeded");
    let r3 = sample_run_summary("run-1", "core/implement", "Succeeded");

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.runs = vec![r1, r2, r3];
        task.runs_total = Some(5);
        task.run_lanes = vec![
            TaskRunLaneView {
                run_id: "run-3".to_owned(),
                lane: Some("working".to_owned()),
            },
            TaskRunLaneView {
                run_id: "run-2".to_owned(),
                lane: Some("reviewing".to_owned()),
            },
            TaskRunLaneView {
                run_id: "run-1".to_owned(),
                lane: Some("working".to_owned()),
            },
        ];
        task.merges.push(TaskMergeView {
            pull_request: 188,
            method: "squash".to_owned(),
            head: "a91f4c82d1b20e31".to_owned(),
            commit: "ff00112233445566".to_owned(),
            merged_by: "operator".to_owned(),
            merged_at: "2026-12-08T21:55:00Z".to_owned(),
        });
        task.attempt_changes.push(TaskAttemptChangesView {
            run_id: "run-3".to_owned(),
            attempt_id: "att-jump-1".to_owned(),
            number: 1,
            loop_name: "core/implement".to_owned(),
            pull_request: 188,
            base: "aaaa1111".to_owned(),
            head: "bbbb2222".to_owned(),
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Pure stage grouping checks pass ordinals (run-1 oldest Working 1st pass -> Reviewing -> Working 2nd pass).
    {
        let task = rt
            .state
            .active_task
            .as_ref()
            .unwrap()
            .task
            .as_ref()
            .unwrap();
        let proj = rt.state.project_by_id("core");
        let stages = history::history_stages(&task.runs, &task.run_lanes, proj);
        assert_eq!(stages.len(), 3);
        assert_eq!(
            history::stage_heading(&stages[0].name, stages[0].pass),
            "Working · 2nd pass"
        );
        assert_eq!(
            history::stage_heading(&stages[1].name, stages[1].pass),
            "Reviewing"
        );
        assert_eq!(
            history::stage_heading(&stages[2].name, stages[2].pass),
            "Working"
        );
    }

    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Working · 2nd pass"));
    assert!(texts.iter().any(|t| t == "ff00112"));
    assert!(rt.find("task-merge-banner-188").is_some());

    // Click "Load more runs" -> dispatches LoadMoreTaskRuns { offset: 3 }.
    click_key(&mut rt, "task-load-more-runs");
    let more_cmds = drain_commands(&mut rx);
    assert!(
        more_cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadMoreTaskRuns {
                repository,
                number: 142,
                offset: 3,
            } if repository == "acme/core"
        )),
        "Load more runs must dispatch LoadMoreTaskRuns, got: {more_cmds:?}"
    );

    // Expand "Details" on run-3 -> dispatches LoadRunText { part: "result" }.
    click_key(&mut rt, "task-step-details-btn-run-3");
    let text_cmds = drain_commands(&mut rx);
    assert!(
        text_cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadRunText { run_id, part } if run_id == "run-3" && part == "result"
        )),
        "expanding Details must dispatch LoadRunText, got: {text_cmds:?}"
    );

    apply_event(
        &mut rt,
        BackendEvent::RunTextLoaded {
            run_id: "run-3".to_owned(),
            part: "result".to_owned(),
            result: Ok(
                "[usine:outcome ready-to-merge]\nImplemented delta tailing.\n\nAll tests verified."
                    .to_owned(),
            ),
        },
    );
    let after_texts = collect_text(&rt);
    assert!(
        after_texts
            .iter()
            .any(|t| t.contains("Implemented delta tailing."))
    );
    assert!(
        after_texts
            .iter()
            .any(|t| t.contains("All tests verified."))
    );

    // Clicking attempt push pill jumps directly to Files tab with attempt selected.
    click_key(&mut rt, "task-step-push-att-jump-1");
    let active = rt.state.active_task.as_ref().unwrap();
    assert_eq!(active.active_tab, Some(TaskTab::Files));
    assert_eq!(
        active.pr_compare.get(&188),
        Some(&PrCompareChoice::Attempt {
            attempt_id: "att-jump-1".to_owned(),
            base: "aaaa1111".to_owned(),
            head: "bbbb2222".to_owned(),
        })
    );
}

#[test]
fn output_download_waits_for_a_destination_and_respects_cancellation() {
    let (mut rt, mut rx) = build_task_runtime();
    click_key(&mut rt, "task-output-download-0");
    let (kind, options) = rt.file_dialog().unwrap();
    assert_eq!(kind, rune::FileDialogKind::Save);
    assert_eq!(
        options.file_name.as_deref(),
        Some("verification-report.json")
    );
    rt.resolve_file_dialog(None).unwrap();
    rt.frame(1.0 / 60.0);
    assert!(drain_commands(&mut rx).is_empty());

    click_key(&mut rt, "task-output-download-0");
    let path = PathBuf::from("chosen.json");
    rt.resolve_file_dialog(Some(path.clone())).unwrap();
    rt.frame(1.0 / 60.0);
    assert!(matches!(rx.try_recv(), Ok(AppCommand::DownloadStepOutput {
        run_id, name, destination
    }) if run_id == "run-142" && name == "verification-report" && destination == path));
}

#[test]
fn outputs_preview_and_walkthrough_render_loaded_payloads() {
    let (mut rt, mut rx) = build_task_runtime();

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.outputs.clear();
        task.outputs.push(TaskOutputView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-1".to_owned(),
            name: "summary-report".to_owned(),
            output_type: "json".to_owned(),
            commit: Some("abc1234567".to_owned()),
            size: 512,
            created_at: "2026-12-08T21:24:00Z".to_owned(),
            pruned_at: None,
            item: 142,
            pull_request: Some(188),
            stale: false,
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click_key(&mut rt, "task-output-preview-0");
    let cmds = drain_commands(&mut rx);
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadStepOutput { run_id, name }
            if run_id == "run-142" && name == "summary-report"
    )));

    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            run_id: "run-142".to_owned(),
            name: "summary-report".to_owned(),
            result: Ok(json!({ "status": "verified", "passed": 12 })),
            pruned: false,
        },
    );
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t.contains("\"verified\"")));

    // Add walkthrough output, click Load walkthrough, and verify structured sections + diff render.
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.outputs.clear();
        task.outputs.push(TaskOutputView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-1".to_owned(),
            name: "walkthrough".to_owned(),
            output_type: "balade.walkthrough".to_owned(),
            commit: Some("a91f4c82d1b20e31".to_owned()),
            size: 1024,
            created_at: "2026-12-08T21:24:00Z".to_owned(),
            pruned_at: None,
            item: 142,
            pull_request: Some(188),
            stale: false,
        });
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click_key(&mut rt, "task-walkthrough-load-btn");
    let wt_cmds = drain_commands(&mut rx);
    assert!(wt_cmds.iter().any(|c| matches!(
        c,
        AppCommand::LoadStepOutput { run_id, name }
            if run_id == "run-142" && name == "walkthrough"
    )));

    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            run_id: "run-142".to_owned(),
            name: "walkthrough".to_owned(),
            pruned: false,
            result: Ok(json!({
                "payload": {
                    "format": 2,
                    "walkthrough": 1,
                    "title": "SSE Delta Tailing",
                    "commit": "a91f4c82d1b20e31",
                    "headDistance": 0,
                    "lang": "en",
                    "meta": {},
                    "pr": {
                        "number": 188,
                        "url": "https://github.com/acme/core/pull/188",
                        "author": "operator",
                        "state": "open",
                        "base": "main",
                        "head": "a91f4c82d1b20e31",
                        "commits": 1,
                        "stats": { "files": 1, "additions": 2, "deletions": 1 }
                    },
                    "files": [{
                        "path": "src/stream.rs",
                        "status": "M",
                        "additions": 2,
                        "deletions": 1,
                        "hash": "fh-1",
                        "lang": "rust",
                        "diff": {
                            "unified": "@@ -1,2 +1,3 @@\n keep();\n-old();\n+new();\n+extra();",
                            "newContent": "keep();\nnew();\nextra();\n"
                        }
                    }],
                    "nav": [{ "kind": "section", "label": "SSE Delta Tailing", "ref": "overview" }],
                    "sections": [{
                        "id": "overview",
                        "title": "SSE Delta Tailing",
                        "hash": "sh-1",
                        "blocks": [
                            { "b": "md", "nodes": [{ "p": ["Streams incremental events without full reloads."] }] },
                            { "b": "files", "paths": ["src/stream.rs"] }
                        ]
                    }],
                    "errors": [],
                    "sourcePath": "walkthroughs/pr-188.md"
                }
            })),
        },
    );
    // Expand the file row to inspect its unified diff lines.
    click_key(&mut rt, "wt-block-0-1:p0:src/stream.rs-toggle");
    let wt_texts = collect_text(&rt);
    assert!(wt_texts.iter().any(|t| t == "SSE Delta Tailing"));
    assert!(wt_texts.iter().any(|t| t == "1 file changed"));
    assert!(wt_texts.iter().any(|t| t == "new();"));
}

#[test]
fn non_balade_output_named_walkthrough_stays_in_outputs_and_does_not_open_walkthrough_tab() {
    let (mut rt, _rx) = build_task_runtime();

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.outputs.clear();
        task.outputs.push(TaskOutputView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-1".to_owned(),
            name: "walkthrough-notes".to_owned(),
            output_type: "markdown".to_owned(),
            commit: Some("abc1234567".to_owned()),
            size: 256,
            created_at: "2026-12-08T21:24:00Z".to_owned(),
            pruned_at: None,
            item: 142,
            pull_request: Some(188),
            stale: false,
        });
        task.outputs.push(TaskOutputView {
            run_id: "run-142".to_owned(),
            attempt_id: "att-1".to_owned(),
            name: "legacy-wt".to_owned(),
            output_type: "walkthrough".to_owned(),
            commit: Some("abc1234567".to_owned()),
            size: 256,
            created_at: "2026-12-08T21:24:00Z".to_owned(),
            pruned_at: None,
            item: 142,
            pull_request: Some(188),
            stale: false,
        });
        assert!(!available_tabs(task).contains(&TaskTab::Walkthrough));
        assert_eq!(resolve_active_tab(task, None), TaskTab::Result);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    assert!(rt.find("task-tab-walkthrough").is_none());
    assert!(rt.find("task-outputs-section").is_some());
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "walkthrough-notes"));
    assert!(texts.iter().any(|t| t == "legacy-wt"));

    // Loading a non-Balade output named "walkthrough-notes" must NOT decode it as a walkthrough.
    apply_event(
        &mut rt,
        BackendEvent::StepOutputLoaded {
            run_id: "run-142".to_owned(),
            name: "walkthrough-notes".to_owned(),
            result: Ok(json!("# Plain markdown notes")),
            pruned: false,
        },
    );
    let cache = rt
        .state
        .active_task
        .as_ref()
        .unwrap()
        .outputs_cache
        .get(&("run-142".to_owned(), "walkthrough-notes".to_owned()))
        .unwrap();
    assert!(
        cache.decoded_walkthrough.is_none(),
        "non-balade.walkthrough output must not be decoded as a walkthrough payload"
    );
}

#[test]
fn task_load_failed_renders_error_panel_with_retry_and_preserves_already_loaded_task() {
    let (mut rt, mut rx) = build_task_runtime();
    let key = usine_rune_core::commands::TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };

    // Put task in initial loading state (no task loaded yet) and emit TaskLoadFailed.
    rt.state.active_task = Some(crate::state::TaskState::loading(key.clone()));
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    apply_event(
        &mut rt,
        BackendEvent::TaskLoadFailed {
            key: key.clone(),
            error: ReadError::Failed("HTTP 503: upstream unavailable".to_owned()),
        },
    );

    assert!(rt.find("task-load-error-panel").is_some());
    assert!(rt.find("task-load-retry-btn").is_some());
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Could not load task"));
    assert!(
        texts
            .iter()
            .any(|t| t.contains("HTTP 503: upstream unavailable"))
    );

    // Clicking Retry clears load_error and dispatches AppCommand::OpenTask.
    click_key(&mut rt, "task-load-retry-btn");
    assert!(
        rt.state
            .active_task
            .as_ref()
            .is_some_and(|a| a.load_error.is_none() && a.loading)
    );
    assert!(rt.find("task-load-error-panel").is_none());
    let cmds = drain_commands(&mut rx);
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            AppCommand::OpenTask { repository, number: 142, .. } if repository == "acme/core"
        )),
        "Retry must dispatch OpenTask, got: {cmds:?}"
    );

    // When a task IS already loaded, TaskLoadFailed must keep rendering it (not blank screen).
    let (mut loaded_rt, _rx2) = build_task_runtime();
    apply_event(
        &mut loaded_rt,
        BackendEvent::TaskLoadFailed {
            key,
            error: ReadError::Failed("transient refresh error".to_owned()),
        },
    );
    assert!(loaded_rt.find("task-load-error-panel").is_none());
    assert!(loaded_rt.find("task-detail-content").is_some());
    let texts = collect_text(&loaded_rt);
    assert!(
        texts
            .iter()
            .any(|text| text == "Could not refresh the task")
    );
    assert!(texts.iter().any(|text| text == "transient refresh error"));
}

#[test]
fn task_item_loaded_populates_body_async_and_survives_subsequent_task_refresh() {
    let (mut rt, _rx) = build_task_runtime();
    let key = usine_rune_core::commands::TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };
    let task = rt
        .state
        .active_task
        .as_ref()
        .and_then(|a| a.task.clone())
        .expect("scene task");

    // Simulate non-blocking TaskLoaded arriving with item=None, merge=None.
    rt.state.active_task = Some(crate::state::TaskState::loading(key.clone()));
    apply_event(
        &mut rt,
        BackendEvent::TaskLoaded {
            etag: None,
            key: key.clone(),
            task: task.clone(),
            item: None,
            merge: None,
        },
    );

    // Switch to Issue tab -> initially shows placeholder until TaskItemLoaded arrives.
    click_key(&mut rt, "task-tab-issue");
    let before_texts = collect_text(&rt);
    assert!(before_texts.iter().any(|t| t == "No GitHub thread loaded"));

    // Async TaskItemLoaded arrives and populates the Issue thread.
    apply_event(
        &mut rt,
        BackendEvent::TaskItemLoaded {
            key: key.clone(),
            item: usine_rune_core::api::types::ItemView {
                item_key: "acme/core#142".to_owned(),
                repository: "acme/core".to_owned(),
                kind: "issue".to_owned(),
                number: 142,
                title: "Issue #142".to_owned(),
                url: "https://github.com/acme/core/issues/142".to_owned(),
                state: "open".to_owned(),
                labels: Vec::new(),
                author: Some("alice".to_owned()),
                entries: vec![usine_rune_core::api::types::ItemEntryView {
                    entry: 1,
                    kind: "body".to_owned(),
                    author: Some("alice".to_owned()),
                    at: Some("2026-12-08T20:00:00Z".to_owned()),
                    text: "Async issue description loaded after TaskLoaded.".to_owned(),
                    state: None,
                    path: None,
                    offset: 0,
                    length: 48,
                }],
                entries_total: 1,
                omitted: 0,
                next: None,
            },
        },
    );

    let after_texts = collect_text(&rt);
    assert!(
        after_texts
            .iter()
            .any(|t| t.contains("Async issue description loaded after TaskLoaded.")),
        "TaskItemLoaded must render issue body asynchronously"
    );

    // Subsequent SSE TaskLoaded with item=None must preserve the already-loaded item (no flicker).
    apply_event(
        &mut rt,
        BackendEvent::TaskLoaded {
            etag: None,
            key,
            task,
            item: None,
            merge: None,
        },
    );
    let preserved_texts = collect_text(&rt);
    assert!(
        preserved_texts
            .iter()
            .any(|t| t.contains("Async issue description loaded after TaskLoaded.")),
        "SSE TaskLoaded(item=None) must preserve existing item body"
    );
}

#[test]
fn navigation_avoids_select_project_full_on_task_detail_and_uses_enter_overview() {
    let (mut rt, mut rx) = build_task_runtime();
    let _ = drain_commands(&mut rx);

    // Project "core" is already cached in the scene -> TaskDetail dispatches ONLY OpenTask.
    assert!(rt.state.project_by_id("core").is_some());
    open_page(
        &mut rt.state,
        crate::state::Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 200,
        },
    );
    let cached_cmds = drain_commands(&mut rx);
    assert!(
        !cached_cmds.iter().any(|c| matches!(
            c,
            AppCommand::SelectProjectFull(_) | AppCommand::SelectProject(_)
        )),
        "cached project must not trigger SelectProject or SelectProjectFull, got: {cached_cmds:?}"
    );
    assert!(cached_cmds.iter().any(|c| matches!(
        c,
        AppCommand::OpenTask { repository, number: 200, .. } if repository == "acme/core"
    )));

    // Uncached project -> dispatches lightweight SelectProject + OpenTask (NEVER SelectProjectFull).
    open_page(
        &mut rt.state,
        crate::state::Route::TaskDetail {
            project: "unknown-proj".to_owned(),
            repository: "acme/unknown".to_owned(),
            number: 5,
        },
    );
    let uncached_cmds = drain_commands(&mut rx);
    assert!(
        !uncached_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::SelectProjectFull(_))),
        "TaskDetail must never dispatch SelectProjectFull, got: {uncached_cmds:?}"
    );
    assert!(uncached_cmds.iter().any(|c| matches!(
        c,
        AppCommand::SelectProject(p) if p == "unknown-proj"
    )));
    assert!(uncached_cmds.iter().any(|c| matches!(
        c,
        AppCommand::OpenTask { repository, number: 5, .. } if repository == "acme/unknown"
    )));

    // Navigating to Overview dispatches lightweight EnterOverview (NOT RefreshAll).
    open_page(&mut rt.state, crate::state::Route::Overview);
    let overview_cmds = drain_commands(&mut rx);
    assert!(
        overview_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::EnterOverview)),
        "Route::Overview must dispatch EnterOverview, got: {overview_cmds:?}"
    );
    assert!(
        !overview_cmds
            .iter()
            .any(|c| matches!(c, AppCommand::RefreshAll)),
        "Route::Overview must not dispatch heavy RefreshAll, got: {overview_cmds:?}"
    );

    // AttentionLoaded updates needs_you & dismissed_needs in place without wiping overview projects.
    let project_count_before = rt.state.overview.as_ref().map_or(0, |o| o.projects().len());
    assert!(project_count_before > 0);
    let need = usine_rune_core::api::types::NeedView::from_raw(json!({
        "_tag": "GitHubTokenNeed",
        "id": "token-1",
    }));
    apply_event(
        &mut rt,
        BackendEvent::AttentionLoaded {
            needs_you: vec![need.clone()],
            dismissed_needs: vec![need],
        },
    );
    let ov = rt.state.overview.as_ref().expect("overview preserved");
    assert_eq!(ov.projects().len(), project_count_before);
    assert_eq!(ov.needs_you().len(), 1);
    assert_eq!(ov.dismissed_needs().len(), 1);
}

#[test]
fn multi_pr_files_selection_survives_background_sse_refresh_and_tab_reclick() {
    use usine_rune_core::api::types::{TaskItemView, TaskPullRequestMeta};

    let (mut rt, mut rx) = build_task_runtime();
    let key = usine_rune_core::commands::TaskKey {
        repository: "acme/core".to_owned(),
        number: 142,
    };

    // Configure a task with two PRs (#10 and #20).
    let make_pr = |number: u64, head: &str| TaskItemView {
        item_key: format!("acme/core#{number}"),
        kind: "pr".to_owned(),
        number,
        title: format!("Pull request #{number}"),
        url: format!("https://github.com/acme/core/pull/{number}"),
        state: "pr-open".to_owned(),
        labels: Vec::new(),
        conflicting: false,
        pull_request: Some(TaskPullRequestMeta {
            base: "base000".to_owned(),
            head: head.to_owned(),
            checks: Some("SUCCESS".to_owned()),
            review: Some("APPROVED".to_owned()),
        }),
    };
    if let Some(active) = rt.state.active_task.as_mut() {
        active.selected_pr_files = None;
        active.expanded_pr_changes.clear();
        active.pr_files.clear();
        if let Some(task) = active.task.as_mut() {
            task.items.retain(|i| !i.is_pull_request());
            task.items.push(make_pr(10, "aaa1111"));
            task.items.push(make_pr(20, "bbb1111"));
        }
    }
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    let _ = drain_commands(&mut rx);

    // Clicking Files defaults to newest PR (#20) and marks it expanded.
    click_key(&mut rt, "task-tab-files");
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().selected_pr_files,
        Some(20)
    );
    assert!(rt.find("pr-files-card-20").is_some());
    let _ = drain_commands(&mut rx);

    // Operator explicitly switches to PR #10.
    click_key(&mut rt, "pr-files-switch-10");
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().selected_pr_files,
        Some(10)
    );
    assert!(rt.find("pr-files-card-10").is_some());
    let _ = drain_commands(&mut rx);

    // Background SSE TaskLoaded refreshes PR #20 with a new head SHA (causing
    // `ensure_active_task_tab_loaded` to call `dispatch_pr_files` for #20).
    let mut refreshed_task = rt.state.active_task.as_ref().unwrap().task.clone().unwrap();
    for item in &mut refreshed_task.items {
        if item.number == 20
            && let Some(meta) = item.pull_request.as_mut()
        {
            meta.head = "bbb2222".to_owned();
        }
    }
    apply_event(
        &mut rt,
        BackendEvent::TaskLoaded {
            etag: None,
            key: key.clone(),
            task: refreshed_task,
            item: None,
            merge: None,
        },
    );

    let bg_cmds = drain_commands(&mut rx);
    assert!(
        bg_cmds.iter().any(|c| matches!(
            c,
            AppCommand::LoadPullRequestFiles { pull_number: 20, head, .. } if head == "bbb2222"
        )),
        "SSE refresh should still prefetch updated PR #20 head in the background, got: {bg_cmds:?}"
    );
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().selected_pr_files,
        Some(10),
        "background SSE refresh for PR #20 must NOT hijack selected_pr_files away from PR #10"
    );
    assert!(rt.find("pr-files-card-10").is_some());

    // Switching away and re-clicking Files tab must also preserve selected_pr_files == Some(10).
    click_key(&mut rt, "task-tab-result");
    click_key(&mut rt, "task-tab-files");
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().selected_pr_files,
        Some(10),
        "re-clicking Files tab must keep operator's selected PR #10"
    );
    assert!(rt.find("pr-files-card-10").is_some());

    // If PR #10 is removed from `task.items`, clicking Files falls back cleanly to #20.
    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.items.retain(|i| i.number != 10);
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    click_key(&mut rt, "task-tab-files");
    assert_eq!(
        rt.state.active_task.as_ref().unwrap().selected_pr_files,
        Some(20),
        "clicking Files when previously selected PR vanished must fall back to remaining PR #20"
    );
}

#[test]
fn task_detail_renders_opened_by_and_verified_opened_issues() {
    let (mut rt, mut rx) = build_task_runtime();

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.opened_by = Some(TaskOpenedByView {
            run_id: "run-origin-9911".to_owned(),
            item: ItemRef {
                key: "linear:ENG-42".to_owned(),
                source: "linear".to_owned(),
                stream: "issues".to_owned(),
                label: "ENG-42 · Audit queue timeouts".to_owned(),
                url: Some("https://tracker.example/ENG-42".to_owned()),
            },
        });
        task.issues = vec![TaskIssueLinkView {
            run_id: "run-follow-5511".to_owned(),
            issue: VerifiedIssueView {
                tag: "VerifiedIssue".to_owned(),
                number: 215,
                title: "Add retry jitter on webhook delivery".to_owned(),
                url: "https://github.com/acme/core/issues/215".to_owned(),
                at: "2026-12-08T21:25:00Z".to_owned(),
            },
        }];
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.settle_all();

    assert!(rt.find("task-header-opened-by").is_some());
    assert!(rt.find("task-opened-by-item-link").is_some());
    assert!(rt.find("task-opened-by-run-link").is_some());
    assert!(rt.find("task-opened-issues-section").is_some());
    assert!(rt.find("task-opened-issue-0").is_some());
    assert!(rt.find("task-opened-issue-run-0").is_some());

    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Opened by"));
    assert!(texts.iter().any(|t| t == "ENG-42 · Audit queue timeouts"));
    assert!(texts.iter().any(|t| t == "Opened issues"));
    assert!(texts.iter().any(|t| t == "#215"));
    assert!(
        texts
            .iter()
            .any(|t| t == "Add retry jitter on webhook delivery")
    );

    // Clicking the originating run link opens the RunDrawer for `run-origin-9911`.
    click_key(&mut rt, "task-opened-by-run-link");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-origin-9911")
    );
    let cmds = drain_commands(&mut rx);
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::OpenRun { run_id, .. } if run_id == "run-origin-9911"
    )));

    // Dismiss drawer and click the opened-issue run pill -> opens `run-follow-5511`.
    rt.state.run_drawer = None;
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    click_key(&mut rt, "task-opened-issue-run-0");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-follow-5511")
    );
    let cmds = drain_commands(&mut rx);
    assert!(cmds.iter().any(|c| matches!(
        c,
        AppCommand::OpenRun { run_id, .. } if run_id == "run-follow-5511"
    )));
}

#[test]
fn task_header_keeps_title_wide_and_aligns_mark_to_first_line() {
    let (mut rt, _rx) = build_task_runtime();

    if let Some(task) = rt.state.active_task.as_mut().and_then(|a| a.task.as_mut()) {
        task.title = "Effects port: one way for a loop to act on the outside world, with `github.labels` and `webhook.post`; closing moments and top-level outcomes".to_owned();
    }
    apply_event(
        &mut rt,
        BackendEvent::MergeCheckLoaded {
            repository: "acme/core".to_owned(),
            pull_number: 188,
            merge: PullRequestMergeCheckView {
                pull_request: 188,
                head: Some("a91f4c82d1b20e31".to_owned()),
                method: Some("squash".to_owned()),
                can: MergeCan {
                    merge: Can::refused(Message {
                        code: "merge.checks_failed".to_owned(),
                        data: json!({}),
                        message: "Required status checks on the pull request head have not all succeeded yet; wait for CI to complete before merging.".to_owned(),
                    }),
                },
            },
        },
    );

    let title_el = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("page-title"))
        .expect("page-title");
    let title_row = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("page-header"))
        .expect("page-header");
    let mark_el = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("task-header-mark"))
        .expect("task-header-mark");
    assert!(
        title_el.rect[2] >= 360.0,
        "long merge refusal must never crush task title width: got {:.1}pt",
        title_el.rect[2]
    );
    assert!(
        (title_el.rect[1] - title_row.rect[1]).abs() <= 4.0,
        "title should align with top of title row"
    );
    assert!(
        (mark_el.rect[1] - title_el.rect[1]).abs() <= 4.0,
        "issue mark should align with line 1 of wrapped title (mark y={:.1}, title y={:.1})",
        mark_el.rect[1],
        title_el.rect[1]
    );

    let mark_right = mark_el.rect[0] + mark_el.rect[2];
    let mark_center_y = mark_el.rect[1] + mark_el.rect[3] / 2.0;
    assert_eq!(
        rt.text_offset_at("page-title", mark_right + 4.0, mark_center_y),
        Some(0),
        "the gap after the issue mark must precede the first title character"
    );
}

fn refuses_merge(code: &str, message: &str) -> BackendEvent {
    BackendEvent::MergeCheckLoaded {
        repository: "acme/core".to_owned(),
        pull_number: 188,
        merge: PullRequestMergeCheckView {
            pull_request: 188,
            head: Some("a91f4c82d1b20e31".to_owned()),
            method: Some("squash".to_owned()),
            can: MergeCan {
                merge: Can::refused(Message {
                    code: code.to_owned(),
                    data: json!({}),
                    message: message.to_owned(),
                }),
            },
        },
    }
}

/// Catches a **Merge** button that disappears for a member who can't maintain the project, or that
/// gives no reason, and a header that offers this member a move.
#[test]
fn a_member_without_permission_sees_merge_disabled_with_the_reason() {
    let (mut rt, mut rx) = build_task_runtime();
    rt.state.session_loaded = true;
    rt.state.session_permissions = vec![usine_rune_core::api::types::PermissionGrant {
        permission: "read".to_owned(),
        scope: usine_rune_core::api::types::PermissionScope::Project {
            project: "core".to_owned(),
        },
    }];
    let reason = "You need the maintain permission on core to call operator.mergePullRequest.";
    apply_event(&mut rt, refuses_merge("access.denied", reason));

    let elements = rt.elements();
    let button = keyed(&elements, "task-merge-btn-188");
    assert_eq!(button.help.as_deref(), Some(reason));
    assert!(!button.focusable);
    assert!(rt.find("task-move-to-btn").is_none());

    click_key(&mut rt, "task-merge-btn-188");
    assert!(rt.find("task-merge-confirm-body").is_none());
    assert!(drain_commands(&mut rx).is_empty());
}

/// Catches a failed check that leaves the answer of an earlier one on the button, a retry that
/// sends nothing, and an error that stays after a check succeeds.
#[test]
fn a_failed_merge_check_shows_the_error_and_a_retry() {
    let (mut rt, mut rx) = build_task_runtime();
    let failed = || BackendEvent::MergeCheckFailed {
        repository: "acme/core".to_owned(),
        pull_number: 188,
        error: "HTTP 503: GitHub is unavailable".to_owned(),
    };
    let note = "Could not check the pull request";
    click_key(&mut rt, "task-merge-btn-188");
    assert!(rt.find("task-merge-confirm-body").is_some());
    apply_event(&mut rt, failed());
    assert!(rt.find("task-merge-confirm-body").is_none());

    let elements = rt.elements();
    let sentence = keyed(&elements, "task-merge-note-188");
    assert_eq!(sentence.text.as_deref(), Some(note));
    assert_eq!(
        sentence.help.as_deref(),
        Some("HTTP 503: GitHub is unavailable")
    );
    assert!(!keyed(&elements, "task-merge-btn-188").focusable);

    drain_commands(&mut rx);
    click_key(&mut rt, "task-recheck-merge-188");
    let sent = drain_commands(&mut rx);
    assert!(
        matches!(sent.as_slice(), [AppCommand::CheckMerge { repository, pull_number: 188, head: Some(_) }]
            if repository == "acme/core"),
        "{sent:?}"
    );

    let refusal = "A check on the head failed.";
    apply_event(&mut rt, refuses_merge("merge.checks_failed", refusal));
    let elements = rt.elements();
    let sentence = keyed(&elements, "task-merge-note-188");
    assert_eq!(sentence.text.as_deref(), Some(refusal));
}
