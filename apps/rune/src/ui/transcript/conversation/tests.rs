use std::collections::HashSet;
use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, col};
use serde_json::json;
use usine_rune_core::api::types::{
    AgentBrain, AttemptGitHubChangesView, AttemptView, BrainOptionView, GitHubChangeView,
    LabelView, RunCan, RunDetailView, RunDurationView, RunGitHubChangesView, RunStateView,
    RunUsageView, RunView, TranscriptEventView,
};
use usine_rune_core::commands::BackendEvent;
use usine_rune_core::transcript::{ChapterRow, build_chapters};

use super::{
    ConversationParams, chapter_row_memo_version, conversation_view, github_changes_version_hash,
};
use crate::state::{AppState, RunState};
use crate::ui::tests_layout::mount_scene;
use crate::ui::transcript::reader_document_for;

fn sample_detail() -> RunDetailView {
    let brain = AgentBrain {
        harness: "demo-harness".to_owned(),
        model: "model-alpha".to_owned(),
        options: vec![BrainOptionView::effort("medium", "Medium")],
    };
    RunDetailView {
        run: RunView {
            id: "run-eff-1".to_owned(),
            item_key: "acme/repo#7".to_owned(),
            item: None,
            issues: Vec::new(),
            loop_name: "core/ship".to_owned(),
            repository: "acme/repo".to_owned(),
            agent: "worker-agent".to_owned(),
            agent_brain: brain.clone(),
            state: RunStateView::from("Succeeded"),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            reconnection: None,
            provider_retry: None,
            machine_wait: None,
            reconnecting: None,
            loop_paused: false,
            opened_at: "2026-12-09T01:00:00Z".to_owned(),
            closed_at: Some("2026-12-09T01:01:00Z".to_owned()),
            task: "Ship release".to_owned(),
            attempts: vec![AttemptView {
                id: "att-1".to_owned(),
                number: 1,
                worker: "worker-1".to_owned(),
                worker_access: None,
                brain,
                task: "Ship release".to_owned(),
                agent: "worker-agent".to_owned(),
                operator_intervened: false,
                started_at: "2026-12-09T01:00:01Z".to_owned(),
                outcome: None,
                ended_at: Some("2026-12-09T01:00:55Z".to_owned()),
                salvage: None,
                start: None,
                reattached_at: None,
                reattached_line: None,
                out_of_memory: None,
            }],
            approval: None,
            approval_decision: None,
            run_again: None,
            result_message: None,
            pull_request_url: None,
            failure_unresolved: false,
            can: RunCan::default(),
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        },
        agent_definition_changed: false,
        personal_token: None,
        event_dedup_key: "dedup-eff-1".to_owned(),
        event_payload: serde_json::Value::Null,
        transcript: vec![TranscriptEventView {
            sequence: 1,
            attempt_id: "att-1".to_owned(),
            received_at: "2026-12-09T01:00:02Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({ "_tag": "Started" }),
        }],
        session_state: Vec::new(),
        earlier_transcript: Vec::new(),
        worker: Some("worker-1".to_owned()),
        settled_item_state: None,
        duration: RunDurationView::default(),
        usage: RunUsageView::default(),
        unconfirmed_stop: None,
        machine: None,
    }
}

#[test]
fn hash_and_row_fingerprint_invalidate_on_live_effect_and_tool_state_transitions() {
    let wrap = |change: GitHubChangeView| RunGitHubChangesView {
        attempts: vec![AttemptGitHubChangesView {
            attempt_id: "att-1".to_owned(),
            changes: vec![change],
        }],
    };

    let pending = wrap(GitHubChangeView::EffectApplied {
        at: "2026-12-09T01:00:05Z".to_owned(),
        application_id: Some(42),
        effect: "notify.webhook".to_owned(),
        moment: "ci_green".to_owned(),
        target: Some("acme/repo#2".to_owned()),
        origin: "ci".to_owned(),
        state: "pending".to_owned(),
        failure: None,
    });
    let applying = wrap(GitHubChangeView::EffectApplied {
        at: "2026-12-09T01:00:05Z".to_owned(),
        application_id: Some(42),
        effect: "notify.webhook".to_owned(),
        moment: "ci_green".to_owned(),
        target: Some("acme/repo#2".to_owned()),
        origin: "ci".to_owned(),
        state: "applying".to_owned(),
        failure: None,
    });
    let failed = wrap(GitHubChangeView::EffectApplied {
        at: "2026-12-09T01:00:05Z".to_owned(),
        application_id: Some(42),
        effect: "notify.webhook".to_owned(),
        moment: "ci_green".to_owned(),
        target: Some("acme/repo#2".to_owned()),
        origin: "ci".to_owned(),
        state: "failed".to_owned(),
        failure: Some("HTTP 500".to_owned()),
    });

    let h_pending = github_changes_version_hash(Some(&pending));
    let h_applying = github_changes_version_hash(Some(&applying));
    let h_failed = github_changes_version_hash(Some(&failed));
    assert_ne!(h_pending, h_applying);
    assert_ne!(h_applying, h_failed);

    let tool_a = wrap(GitHubChangeView::ToolAction {
        application_id: Some(50),
        tool: "alerts.post".to_owned(),
        args: json!({ "channel": "#ops", "count": 1 }),
        at: "2026-12-09T01:00:06Z".to_owned(),
        state: "pending".to_owned(),
        failure: None,
    });
    let tool_b = wrap(GitHubChangeView::ToolAction {
        application_id: Some(50),
        tool: "alerts.post".to_owned(),
        args: json!({ "channel": "#ops", "count": 2 }),
        at: "2026-12-09T01:00:06Z".to_owned(),
        state: "pending".to_owned(),
        failure: None,
    });
    let tool_c = wrap(GitHubChangeView::ToolAction {
        application_id: Some(50),
        tool: "alerts.post".to_owned(),
        args: json!({ "channel": "#ops", "count": 2 }),
        at: "2026-12-09T01:00:06Z".to_owned(),
        state: "applied".to_owned(),
        failure: None,
    });
    assert_ne!(
        github_changes_version_hash(Some(&tool_a)),
        github_changes_version_hash(Some(&tool_b))
    );
    assert_ne!(
        github_changes_version_hash(Some(&tool_b)),
        github_changes_version_hash(Some(&tool_c))
    );

    let labels_a = wrap(GitHubChangeView::LoopLabelsChanged {
        at: "2026-12-09T01:00:07Z".to_owned(),
        moment: "succeeded".to_owned(),
        application_id: Some(60),
        target: Some("acme/repo#7".to_owned()),
        added: vec![LabelView {
            name: "done".to_owned(),
            color: None,
            description: None,
        }],
        removed: Vec::new(),
    });
    let labels_b = wrap(GitHubChangeView::LoopLabelsChanged {
        at: "2026-12-09T01:00:07Z".to_owned(),
        moment: "succeeded".to_owned(),
        application_id: Some(61),
        target: Some("acme/repo#8".to_owned()),
        added: vec![LabelView {
            name: "done".to_owned(),
            color: None,
            description: None,
        }],
        removed: Vec::new(),
    });
    assert_ne!(
        github_changes_version_hash(Some(&labels_a)),
        github_changes_version_hash(Some(&labels_b))
    );

    let state = AppState::new(PathBuf::from("/tmp/usine-conv-hash-test"), None);
    let detail = sample_detail();
    let run_state = RunState::from_detail(detail.clone());
    let doc = build_chapters(
        &detail.transcript,
        &detail.session_state,
        &detail.run.attempts,
        &HashSet::new(),
        &|h| h.to_owned(),
    );
    let chapter = &doc.chapters[0];

    let row_pending = ChapterRow::EffectApplied {
        key: "effect-applied:att-1:42".to_owned(),
        at: "2026-12-09T01:00:05Z".to_owned(),
        application_id: Some(42),
        effect: "notify.webhook".to_owned(),
        moment: "ci_green".to_owned(),
        target: Some("acme/repo#2".to_owned()),
        origin: "ci".to_owned(),
        state: "pending".to_owned(),
        failure: None,
    };
    let row_applied = ChapterRow::EffectApplied {
        key: "effect-applied:att-1:42".to_owned(),
        at: "2026-12-09T01:00:05Z".to_owned(),
        application_id: Some(42),
        effect: "notify.webhook".to_owned(),
        moment: "ci_green".to_owned(),
        target: Some("acme/repo#2".to_owned()),
        origin: "ci".to_owned(),
        state: "applied".to_owned(),
        failure: None,
    };
    assert_ne!(
        chapter_row_memo_version(
            &state,
            &detail,
            &run_state,
            chapter,
            &row_pending,
            None,
            true,
            false,
            false,
            false,
        ),
        chapter_row_memo_version(
            &state,
            &detail,
            &run_state,
            chapter,
            &row_applied,
            None,
            true,
            false,
            false,
            false,
        ),
    );

    let tool_row_applying = ChapterRow::ToolAction {
        key: "tool-action:att-1:50".to_owned(),
        at: "2026-12-09T01:00:06Z".to_owned(),
        application_id: Some(50),
        tool: "alerts.post".to_owned(),
        args: json!({ "channel": "#ops" }),
        state: "applying".to_owned(),
        failure: None,
    };
    let tool_row_failed = ChapterRow::ToolAction {
        key: "tool-action:att-1:50".to_owned(),
        at: "2026-12-09T01:00:06Z".to_owned(),
        application_id: Some(50),
        tool: "alerts.post".to_owned(),
        args: json!({ "channel": "#ops" }),
        state: "failed".to_owned(),
        failure: Some("HTTP 403".to_owned()),
    };
    assert_ne!(
        chapter_row_memo_version(
            &state,
            &detail,
            &run_state,
            chapter,
            &tool_row_applying,
            None,
            true,
            false,
            false,
            false,
        ),
        chapter_row_memo_version(
            &state,
            &detail,
            &run_state,
            chapter,
            &tool_row_failed,
            None,
            true,
            false,
            false,
            false,
        ),
    );
}

#[test]
fn conversation_view_renders_effect_applied_tool_action_and_closing_loop_labels() {
    let detail = sample_detail();
    let outcome_labels = |id: i64, target: &str| GitHubChangeView::LoopLabelsChanged {
        at: format!("2026-12-09T01:00:{id}Z"),
        moment: "outcome".to_owned(),
        application_id: Some(id),
        target: Some(target.to_owned()),
        added: vec![LabelView {
            name: "ready".to_owned(),
            color: None,
            description: None,
        }],
        removed: Vec::new(),
    };
    let changes = RunGitHubChangesView {
        attempts: vec![AttemptGitHubChangesView {
            attempt_id: "att-1".to_owned(),
            changes: vec![
                GitHubChangeView::EffectApplied {
                    at: "2026-12-09T01:00:05Z".to_owned(),
                    application_id: Some(42),
                    effect: "notify.webhook".to_owned(),
                    moment: "ci_green".to_owned(),
                    target: Some("acme/repo#2".to_owned()),
                    origin: "ci".to_owned(),
                    state: "applied".to_owned(),
                    failure: None,
                },
                GitHubChangeView::ToolAction {
                    application_id: Some(43),
                    tool: "alerts.post".to_owned(),
                    args: json!({ "channel": "#eng", "text": "Ready" }),
                    at: "2026-12-09T01:00:06Z".to_owned(),
                    state: "failed".to_owned(),
                    failure: Some("HTTP 403".to_owned()),
                },
                GitHubChangeView::LoopLabelsChanged {
                    at: "2026-12-09T01:00:07Z".to_owned(),
                    moment: "handed_off".to_owned(),
                    application_id: Some(44),
                    target: Some("acme/repo#7".to_owned()),
                    added: vec![LabelView {
                        name: "fix-queued".to_owned(),
                        color: Some("d93f0b".to_owned()),
                        description: None,
                    }],
                    removed: Vec::new(),
                },
                // The server gives the number of an issue that the run opened.
                outcome_labels(45, "42"),
                outcome_labels(46, "acme/repo#7"),
            ],
        }],
    };

    let mut run_state = RunState::from_detail(detail);
    run_state.github_changes = Some(changes);

    let mut state = AppState::new(PathBuf::from("/tmp/usine-conv-render-test"), None);
    state.active_run = Some(run_state);

    fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
        let Some(rs) = s.active_run.as_ref() else {
            return col();
        };
        let Some(det) = rs.detail.as_ref() else {
            return col();
        };
        let doc = reader_document_for(det, rs, s);
        col()
            .w(900.0)
            .h(640.0)
            .padding(12.0)
            .child(conversation_view(ConversationParams {
                state: s,
                detail: det,
                run_state: rs,
                document: &doc,
                compact: false,
                filter_attempt_id: None,
                filter_session_key: None,
                theme: &s.theme,
            }))
    }

    let mut rt = Runtime::new(state, test_view, (920.0, 660.0), Env::new(true, 1.0));
    rt.set_paint_keep_strict(true);
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert_eq!(rt.paint_keep_mismatches(), 0);
    assert!(
        rt.find("row-effect-applied-effect-applied:att-1:42")
            .is_some()
    );
    assert!(rt.find("row-tool-action-tool-action:att-1:43").is_some());
    assert!(rt.find("row-loop-labels-loop-labels:att-1:44").is_some());

    let texts: Vec<String> = rt.elements().into_iter().filter_map(|e| e.text).collect();
    assert!(
        texts
            .iter()
            .any(|t| t == "Applied · notify.webhook · acme/repo#2 · when CI passed")
    );
    assert!(texts.iter().any(|t| t == "Failed · alerts.post"));
    assert!(texts.iter().any(|t| t == "when the fix run took over"));

    let mut issues = rt.elements();
    issues.retain(|e| {
        let number = e.text.as_deref().is_some_and(|text| text.starts_with('#'));
        number && e.path.contains("row-loop-labels-")
    });
    let shown: Vec<_> = issues.iter().filter_map(|e| e.text.as_deref()).collect();
    assert_eq!(shown, ["#42"], "only the opened issue has a number");
    let [left, top, width, height] = issues[0].rect;
    let (x, y) = (left + width / 2.0, top + height / 2.0);
    rt.pointer_move(x, y);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    let repository = &sample_detail().run.repository;
    assert_eq!(
        rt.take_url_requests(),
        [format!("https://github.com/{repository}/issues/42")]
    );
}

/// Catches the header of an attempt that stays as it was built first while the attempt goes on.
#[test]
fn a_kept_attempt_header_shows_that_an_operator_steps_in() {
    let (mut rt, _rx) = mount_scene("run", (1360.0, 860.0), |_| {});
    let mut load = |intervened| {
        rt.update(|state, tx| {
            let run = state.active_run.as_ref().and_then(|run| run.detail.clone());
            let mut detail = run.expect("run");
            let attempt = detail.run.attempts.last_mut().expect("attempt");
            attempt.operator_intervened = intervened;
            let event = BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: false,
                earlier_attempt_id: None,
            };
            state.apply_backend_event(event, tx);
        });
        rt.frame(1.0 / 60.0);
        // A label that goes fades first.
        let shown = rt.elements().into_iter().filter(|el| !el.exiting);
        let mut texts = shown.filter_map(|el| el.text);
        texts.any(|text| text == "Operator intervened")
    };
    assert!(!load(false));
    assert!(load(true));
}

/// Catches an attempt header that shows the brain of the attempt after a child session reports
/// another one, that loses an option or the label of its value, or that repeats an agent for each of
/// its sessions.
#[test]
fn an_attempt_header_shows_the_brains_that_its_child_sessions_report() {
    let options = json!([
        { "id": "effort", "label": "Effort", "value": "persistent", "valueLabel": "Persistent" },
        { "id": "fast", "label": "fast", "value": true, "valueLabel": "true" },
        { "id": "tier", "label": "tier", "value": "flex", "valueLabel": "flex" }
    ]);
    let (mut rt, _rx) = mount_scene("run", (1360.0, 860.0), |state| {
        let run = state.active_run.as_mut().expect("run");
        let detail = run.detail.as_mut().expect("detail");
        let attempt = detail.run.attempts.last_mut().expect("attempt");
        attempt.brain = AgentBrain {
            harness: "harness-a".to_owned(),
            model: "model-alpha".to_owned(),
            options: Vec::new(),
        };
    });
    let lines = |rt: &Runtime<AppState>| {
        // A line that goes fades first.
        let shown = rt.elements().into_iter().filter(|el| !el.exiting);
        let texts = shown.filter_map(|el| el.text);
        let lines = texts.filter(|text| text.contains(" on harness-a · "));
        lines.collect::<Vec<_>>()
    };
    assert_eq!(lines(&rt), ["coding-agent on harness-a · model-alpha"]);

    let children = [
        ("child-1", "coding-agent", &options),
        ("child-2", "coding-agent", &options),
        ("child-3", "reviewer", &json!([])),
    ];
    rt.update(|state, tx| {
        let run = state.active_run.as_ref().and_then(|run| run.detail.clone());
        let mut detail = run.expect("run");
        for (sequence, (id, agent, options)) in (7..).zip(children) {
            detail.transcript.push(TranscriptEventView {
                sequence,
                attempt_id: "att-142-2".to_owned(),
                received_at: "2026-12-08T21:36:25Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "SessionStarted",
                        "session": {
                            "_tag": "ChildSession",
                            "id": id,
                            "parentId": "sess-1",
                            "agent": agent,
                            "brain": {
                                "harness": "harness-a",
                                "model": "model-beta",
                                "options": options
                            }
                        }
                    }
                }),
            });
        }
        let event = BackendEvent::RunLoaded {
            detail,
            append_tail: false,
            prepend_earlier: false,
            earlier_attempt_id: None,
        };
        state.apply_backend_event(event, tx);
    });
    rt.frame(1.0 / 60.0);
    assert_eq!(
        lines(&rt),
        [
            "coding-agent on harness-a · model-beta (Persistent, true, flex)",
            "reviewer on harness-a · model-beta"
        ]
    );
}

/// Catches a kept row that still asks for earlier history after the page with the start of its
/// tool call loads.
#[test]
fn a_kept_tool_row_shows_the_input_that_an_earlier_page_brings() {
    let tools = [
        ("bash", json!({ "command": "pnpm gate" }), "pnpm gate"),
        (
            "agent",
            json!({ "prompt": "Read the docs" }),
            "Read the docs",
        ),
    ];
    for (tool, input, subject) in tools {
        let mut start = None;
        let (mut rt, _rx) = mount_scene("run-long-output", (1360.0, 860.0), |state| {
            let run = state.active_run.as_mut().expect("run");
            let detail = run.detail.as_mut().expect("detail");
            for event in &mut detail.transcript {
                event.payload["event"]["tool"] = tool.into();
            }
            let mut event = detail.transcript.remove(0);
            event.payload["event"]["input"] = input;
            start = Some(event);
        });
        let shows = |rt: &Runtime<AppState>, words: &str| {
            let mut texts = rt.elements().into_iter().filter_map(|el| el.text);
            texts.any(|text| text == words)
        };
        let missing = "Load earlier history to see this call's input.";
        assert!(shows(&rt, missing), "{tool}");
        assert!(!shows(&rt, subject), "{tool}");

        rt.update(|state, tx| {
            let run = state.active_run.as_ref().and_then(|run| run.detail.clone());
            let mut detail = run.expect("run");
            detail.transcript = start.into_iter().collect();
            detail.earlier_transcript.clear();
            let event = BackendEvent::RunLoaded {
                detail,
                append_tail: false,
                prepend_earlier: true,
                earlier_attempt_id: Some("att-142-2".to_owned()),
            };
            state.apply_backend_event(event, tx);
        });
        rt.frame(1.0 / 60.0);
        assert!(!shows(&rt, missing), "{tool}");
        assert!(shows(&rt, subject), "{tool}");
        assert!(shows(&rt, "2.0s"), "{tool} shows no duration");
    }
}
