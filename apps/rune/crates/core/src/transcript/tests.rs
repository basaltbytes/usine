use std::collections::HashSet;

use serde_json::{Value, json};

use crate::api::types::{
    AgentBrain, AgentSessionView, AttemptGitHubChangesView, AttemptOutcomeView, AttemptView,
    BrainOptionView, EarlierTranscriptCursor, FailureView, GitHubChangeView, LabelView, RunCan,
    RunDetailView, RunDurationView, RunGitHubChangesView, RunStateView, RunUsageView, RunView,
    TranscriptEventView,
};
use crate::transcript::{
    AnswerMarker, AttemptEnd, ChapterParent, ChapterRow, CheckpointKind, ConnectivitySignal,
    DiffLine, GitHubChangeKind, MessageDelivery, MessageFrom, NoticeTone, OutlineEntry,
    SessionStatus, ToolCallEntry, ToolCategory, ToolSection, ToolStart, ToolState, answer_marker,
    build_reader_document, burst_span, burst_summary, checkpoint_label, checkpoint_text,
    comparable_text, error_tally, event_preview, index_sessions, parse_unified_diff, present_tool,
    preview_text, with_github_changes,
};

fn iso_at(sec: u32) -> String {
    let mins = sec / 60;
    let rem = sec % 60;
    format!("2026-10-15T19:{:02}:{:02}.000Z", 31 + mins, rem)
}

fn brain() -> Value {
    json!({
        "harness": "harness-a",
        "model": "model-1",
        "options": [{ "id": "effort", "label": "Effort", "value": "medium", "valueLabel": "Medium" }]
    })
}

fn parent_session_json() -> Value {
    json!({
        "_tag": "ParentSession",
        "id": "parent-1",
        "agent": "developer",
        "brain": brain()
    })
}

fn child_session_json(id: &str, agent: &str) -> Value {
    json!({
        "_tag": "ChildSession",
        "id": id,
        "parentId": "parent-1",
        "agent": agent,
        "brain": brain()
    })
}

fn ev(seq: u64, attempt_id: &str, payload: Value) -> TranscriptEventView {
    TranscriptEventView {
        sequence: seq,
        attempt_id: attempt_id.to_owned(),
        received_at: iso_at(seq as u32),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload,
    }
}

fn session_ev(seq: u64, attempt_id: &str, event: Value) -> TranscriptEventView {
    ev(
        seq,
        attempt_id,
        json!({ "_tag": "SessionEvent", "event": event }),
    )
}

fn sample_attempt(id: &str, number: u64, outcome: Option<AttemptOutcomeView>) -> AttemptView {
    AttemptView {
        id: id.to_owned(),
        number,
        worker: "worker-1".to_owned(),
        worker_access: None,
        brain: AgentBrain {
            harness: "harness-a".to_owned(),
            model: "model-1".to_owned(),
            options: vec![BrainOptionView::effort("medium", "Medium")],
        },
        task: "Fix #1".to_owned(),
        agent: "developer".to_owned(),
        operator_intervened: false,
        started_at: iso_at(0),
        outcome,
        ended_at: None,
        salvage: None,
        start: None,
        reattached_at: None,
        reattached_line: None,
        out_of_memory: None,
    }
}

fn sample_detail(
    attempts: Vec<AttemptView>,
    transcript: Vec<TranscriptEventView>,
    session_state: Vec<TranscriptEventView>,
    earlier_transcript: Vec<EarlierTranscriptCursor>,
) -> RunDetailView {
    RunDetailView {
        run: RunView {
            id: "run-1".to_owned(),
            item_key: "acme/repo#1".to_owned(),
            item: None,
            loop_name: "proj/work".to_owned(),
            repository: "acme/repo".to_owned(),
            agent: "developer".to_owned(),
            agent_brain: AgentBrain {
                harness: "harness-a".to_owned(),
                model: "model-1".to_owned(),
                options: vec![BrainOptionView::effort("medium", "Medium")],
            },
            state: RunStateView::from("Running"),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            reconnection: None,
            provider_retry: None,
            machine_wait: None,
            reconnecting: None,
            loop_paused: false,
            opened_at: iso_at(0),
            closed_at: None,
            task: "Fix #1".to_owned(),
            attempts,
            approval: None,
            approval_decision: None,
            run_again: None,
            result_message: None,
            pull_request_url: None,
            issues: Vec::new(),
            failure_unresolved: false,
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
            can: RunCan::default(),
        },
        agent_definition_changed: false,
        event_dedup_key: "ev-1".to_owned(),
        event_payload: Value::Null,
        transcript,
        session_state,
        earlier_transcript,
        worker: Some("worker-1".to_owned()),
        settled_item_state: None,
        duration: RunDurationView::default(),
        usage: RunUsageView::default(),
        unconfirmed_stop: None,
        machine: None,
        personal_token: None,
    }
}

fn label(name: &str) -> LabelView {
    LabelView {
        name: name.to_owned(),
        color: Some("0e8a16".to_owned()),
        description: None,
    }
}

fn harness_label(id: &str) -> String {
    match id {
        "harness-a" => "Harness A".to_owned(),
        other => other.to_owned(),
    }
}

#[test]
fn index_sessions_merges_session_state_tracks_controls_and_dedups_interventions() {
    let parent = parent_session_json();
    let child = child_session_json("child-1", "developer");

    let session_state = vec![
        session_ev(
            1,
            "att-1",
            json!({
                "_tag": "SessionStarted",
                "session": parent,
                "harnessSession": { "id": "hs-p", "cwd": "/work/repo" }
            }),
        ),
        session_ev(
            2,
            "att-1",
            json!({
                "_tag": "SessionStarted",
                "session": child,
                "prompt": "Implement feature X",
                "harnessSession": { "id": "hs-c", "cwd": "/work/repo", "home": "/home/h" }
            }),
        ),
    ];

    let transcript = vec![
        // Queued receipt first (seq 10) for inputSequence 7 targeting Parent, forwarded to child-1.
        ev(
            10,
            "att-1",
            json!({
                "_tag": "InterventionApplied",
                "inputSequence": 7,
                "intervention": {
                    "operator": "octocat",
                    "target": { "_tag": "Parent" },
                    "action": { "_tag": "Steer", "id": "m-1", "message": "Focus on tests" }
                },
                "state": { "held": false, "paused": false, "queued": true, "forwardedTo": "child-1" }
            }),
        ),
        // Delivery receipt later (seq 15) for the same inputSequence 7 (no longer queued, child held).
        ev(
            15,
            "att-1",
            json!({
                "_tag": "InterventionApplied",
                "inputSequence": 7,
                "intervention": {
                    "operator": "octocat",
                    "target": { "_tag": "Parent" },
                    "action": { "_tag": "Steer", "id": "m-1", "message": "Focus on tests" }
                },
                "state": { "held": true, "paused": false, "queued": false, "forwardedTo": "child-1" }
            }),
        ),
        session_ev(
            16,
            "att-1",
            json!({ "_tag": "SessionIdle", "session": child }),
        ),
    ];

    let terminal = HashSet::new();
    let unloaded = HashSet::from(["att-1".to_owned()]);
    let indexed = index_sessions(&transcript, &session_state, &terminal, &unloaded);

    assert_eq!(indexed.groups.len(), 2);
    let parent_group = indexed
        .groups
        .iter()
        .find(|g| matches!(g.session, AgentSessionView::ParentSession { .. }))
        .expect("parent group");
    assert_eq!(parent_group.status, SessionStatus::Live);
    assert!(!parent_group.held);
    // Deduplicated to 1 receipt at the first loaded sequence (10) with newest payload (queued=false).
    assert_eq!(parent_group.interventions.len(), 1);
    assert_eq!(parent_group.interventions[0].sequence, 10);
    assert_eq!(
        parent_group.interventions[0].payload["state"]["queued"],
        json!(false)
    );

    let child_group = indexed
        .groups
        .iter()
        .find(|g| matches!(g.session, AgentSessionView::ChildSession { .. }))
        .expect("child group");
    assert!(child_group.held);
    assert!(child_group.idle);
    assert!(!child_group.earlier_loaded);
    assert_eq!(child_group.prompt.as_deref(), Some("Implement feature X"));
    assert_eq!(
        child_group.harness_session.as_ref().map(|h| h.id.as_str()),
        Some("hs-c")
    );

    // Check rendered operator message delivery state in full document.
    let detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        transcript,
        session_state,
        vec![EarlierTranscriptCursor {
            attempt_id: "att-1".to_owned(),
            before: 10,
        }],
    );
    let doc = build_reader_document(&detail, None, &harness_label);
    let msg = doc.chapters[0]
        .rows
        .iter()
        .find_map(|r| match r {
            ChapterRow::Message {
                from: MessageFrom::Operator,
                delivery,
                queued,
                text,
                ..
            } => Some((text.as_str(), *delivery, *queued)),
            _ => None,
        })
        .expect("operator message");
    assert_eq!(
        msg,
        ("Focus on tests", Some(MessageDelivery::Forwarded), false)
    );
}

/// Catches an attempt that works without the repository's instructions and doesn't say so, one that
/// says so although its harness loaded them, and a line in the normal case.
#[test]
fn an_attempt_starts_with_a_line_when_its_checkout_is_not_trusted() {
    let conflict = json!({
        "ref": "usine/salvage/run/1",
        "commit": "0123456789abcdef0123456789abcdef01234567"
    });
    let locked = |reason: &str| json!({ "_tag": "Locked", "mode": "members", "reason": reason });
    let mut ignored = locked("fork");
    ignored["loadedBy"] = json!("harness-a");
    for (started, expected) in [
        (
            json!({ "repositoryTrust": locked("fork") }),
            vec!["Repository configuration not loaded: pull request from a fork"],
        ),
        (
            json!({ "repositoryTrust": locked("setting") }),
            vec!["Repository configuration not loaded: repository_trust is none"],
        ),
        (
            json!({ "repositoryTrust": locked("unknown") }),
            vec!["Repository configuration not loaded: origin of the pull request is unknown"],
        ),
        (
            json!({ "repositoryTrust": ignored }),
            vec![
                "Repository configuration loaded without trust: Harness A has no setting to turn it off",
            ],
        ),
        (
            json!({ "repositoryTrust": {
                "_tag": "Trusted", "mode": "members", "reason": "repository-branch"
            } }),
            vec![],
        ),
        (json!({}), vec![]),
        (
            json!({ "conflictingSalvage": conflict, "repositoryTrust": locked("fork") }),
            vec![
                "Not applied: the previous attempt's work on usine/salvage/run/1 at 0123456 conflicts with the current revision. It is still on usine/salvage/run/1",
                "Repository configuration not loaded: pull request from a fork",
            ],
        ),
    ] {
        let mut payload = started.clone();
        payload["_tag"] = json!("Started");
        let detail = sample_detail(
            vec![sample_attempt("att-1", 1, None)],
            vec![ev(1, "att-1", payload)],
            Vec::new(),
            Vec::new(),
        );
        let doc = build_reader_document(&detail, None, &harness_label);
        let (keys, texts): (HashSet<_>, Vec<_>) = doc.chapters[0]
            .rows
            .iter()
            .filter_map(|row| match row {
                ChapterRow::Note { key, text, .. } => Some((key.as_str(), text.as_str())),
                _ => None,
            })
            .unzip();
        assert_eq!(texts, expected, "{started}");
        assert_eq!(keys.len(), expected.len(), "{started}");
    }
}

#[test]
fn a_restarted_session_leaves_a_note_between_its_messages() {
    let child = child_session_json("child-1", "developer");
    let event = |sequence, event| session_ev(sequence, "att-1", event);
    let transcript = vec![
        event(1, json!({ "_tag": "SessionStarted", "session": child })),
        event(
            2,
            json!({ "_tag": "TextOutput", "session": child, "text": "Starting the gate." }),
        ),
        event(
            3,
            json!({ "_tag": "SessionStarted", "session": child, "serverRestarted": true }),
        ),
        event(
            4,
            json!({ "_tag": "TextOutput", "session": child, "text": "Continuing." }),
        ),
    ];
    let detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        transcript,
        Vec::new(),
        Vec::new(),
    );
    let doc = build_reader_document(&detail, None, &harness_label);
    let texts: Vec<_> = doc.chapters[0]
        .rows
        .iter()
        .map(|row| match row {
            ChapterRow::Message { text, .. } | ChapterRow::Note { text, .. } => text.as_str(),
            other => panic!("expected messages and a note, got {other:?}"),
        })
        .collect();
    assert_eq!(
        texts,
        ["Starting the gate.", "Server restarted", "Continuing."]
    );
}

#[test]
fn burst_grouping_splits_on_speaker_change_and_defers_background_work_updates() {
    let parent = parent_session_json();
    let child_a = child_session_json("child-a", "builder");
    let child_b = child_session_json("child-b", "reviewer");

    let transcript = vec![
        ev(
            1,
            "att-1",
            json!({ "_tag": "Started", "parentModel": "model-1" }),
        ),
        session_ev(
            2,
            "att-1",
            json!({
                "_tag": "ToolStarted",
                "session": parent,
                "callId": "del-1",
                "tool": "subagent",
                "input": { "task": "Run checks" }
            }),
        ),
        // Two consecutive tool calls by child-a with a BackgroundWorkUpdated in between.
        session_ev(
            3,
            "att-1",
            json!({
                "_tag": "ToolStarted",
                "session": child_a,
                "callId": "c1",
                "tool": "read",
                "input": { "path": "src/a.ts" }
            }),
        ),
        session_ev(
            4,
            "att-1",
            json!({
                "_tag": "ToolFinished",
                "session": child_a,
                "callId": "c1",
                "tool": "read",
                "output": "const a = 1;",
                "isError": false
            }),
        ),
        session_ev(
            5,
            "att-1",
            json!({
                "_tag": "BackgroundWorkUpdated",
                "session": child_a,
                "work": [{ "id": "bg-1", "kind": "command", "description": "Watch CI" }]
            }),
        ),
        session_ev(
            6,
            "att-1",
            json!({
                "_tag": "ToolStarted",
                "session": child_a,
                "callId": "c2",
                "tool": "bash",
                "input": { "command": "cargo test" }
            }),
        ),
        session_ev(
            7,
            "att-1",
            json!({
                "_tag": "ToolFinished",
                "session": child_a,
                "callId": "c2",
                "tool": "bash",
                "output": "ok",
                "isError": false
            }),
        ),
        // Another BackgroundWorkUpdated during same open burst merges into the deferred note.
        session_ev(
            8,
            "att-1",
            json!({
                "_tag": "BackgroundWorkUpdated",
                "session": child_a,
                "work": []
            }),
        ),
        // Speaker switches to child-b -> flushes child-a burst AND deferred background note!
        session_ev(
            9,
            "att-1",
            json!({
                "_tag": "ToolStarted",
                "session": child_b,
                "callId": "c3",
                "tool": "grep",
                "input": { "pattern": "TODO" }
            }),
        ),
    ];

    let detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        transcript,
        Vec::new(),
        Vec::new(),
    );
    let doc = build_reader_document(&detail, None, &harness_label);
    let ch = &doc.chapters[0];
    assert_eq!(ch.parent_info, ChapterParent::Model("model-1".to_owned()));
    assert_eq!(ch.rows.len(), 4);

    assert!(matches!(ch.rows[0], ChapterRow::Delegation { .. }));
    match &ch.rows[1] {
        ChapterRow::Burst { speaker, tools, .. } => {
            assert_eq!(speaker.name, "builder");
            assert_eq!(tools.len(), 2);
            assert_eq!(burst_summary(tools), "Read a.ts · ran tests");
        }
        other => panic!("expected builder Burst, got {other:?}"),
    }
    match &ch.rows[2] {
        ChapterRow::Note {
            text,
            sequence,
            latest_sequence,
            ..
        } => {
            assert_eq!(text, "No background work");
            assert_eq!(*sequence, 5);
            assert_eq!(*latest_sequence, 8);
        }
        other => panic!("expected deferred Note, got {other:?}"),
    }
    match &ch.rows[3] {
        ChapterRow::Burst { speaker, tools, .. } => {
            assert_eq!(speaker.name, "reviewer");
            assert_eq!(tools.len(), 1);
            assert_eq!(burst_summary(tools), "Searched");
        }
        other => panic!("expected reviewer Burst, got {other:?}"),
    }
}

#[test]
fn suppresses_parent_copy_of_child_text_and_dedups_ending_against_matching_output() {
    let parent = parent_session_json();
    let child = child_session_json("child-1", "developer");
    let report = "Baseline checks failed.\n\nDetails attached.";
    let failure = FailureView::AgentFailure {
        message: report.to_owned(),
    };

    let transcript = vec![
        session_ev(
            1,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child, "text": "Starting investigation." }),
        ),
        // Verbatim copy by parent (with different whitespace) should be suppressed.
        session_ev(
            2,
            "att-1",
            json!({ "_tag": "TextOutput", "session": parent, "text": "Starting   investigation." }),
        ),
        // Final message matching the terminal failure is replaced by Ending.
        session_ev(
            3,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child, "text": format!("[usine:blocked]\n\n{report}") }),
        ),
        session_ev(
            4,
            "att-1",
            json!({ "_tag": "TextOutput", "session": parent, "text": format!("[usine:blocked]\n{report}") }),
        ),
        ev(
            5,
            "att-1",
            json!({ "_tag": "Failed", "failure": { "_tag": "AgentFailure", "message": report } }),
        ),
    ];

    let attempt = sample_attempt(
        "att-1",
        1,
        Some(AttemptOutcomeView::Failed {
            failure,
            report: None,
            outcome: None,
        }),
    );
    let detail = sample_detail(vec![attempt], transcript, Vec::new(), Vec::new());
    let doc = build_reader_document(&detail, None, &harness_label);
    let rows = &doc.chapters[0].rows;
    assert_eq!(rows.len(), 2);
    assert!(matches!(
        &rows[0],
        ChapterRow::Message { speaker, text, .. } if speaker.name == "developer" && text == "Starting investigation."
    ));
    match &rows[1] {
        ChapterRow::Ending {
            key,
            received_at,
            speaker,
            end: AttemptEnd::Failed { .. },
            ..
        } => {
            assert_eq!(key, "event:5");
            assert_eq!(received_at.as_deref(), Some(iso_at(3).as_str()));
            assert_eq!(speaker.as_ref().map(|s| s.name.as_str()), Some("developer"));
        }
        other => panic!("expected Failed Ending, got {other:?}"),
    }
}

#[test]
fn consecutive_provider_retries_merge_and_recovery_clears_connectivity() {
    let child = child_session_json("child-1", "developer");
    let transcript = vec![
        session_ev(
            1,
            "att-1",
            json!({
                "_tag": "ProviderRetrying",
                "session": child,
                "retries": 1,
                "message": "rate limit"
            }),
        ),
        session_ev(
            2,
            "att-1",
            json!({
                "_tag": "ProviderRetrying",
                "session": child,
                "retries": 3,
                "message": "still limited"
            }),
        ),
    ];
    let live_detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        transcript.clone(),
        Vec::new(),
        Vec::new(),
    );
    let live_doc = build_reader_document(&live_detail, None, &harness_label);
    let ch = &live_doc.chapters[0];
    assert_eq!(ch.rows.len(), 1);
    match &ch.rows[0] {
        ChapterRow::Note {
            sequence,
            latest_sequence,
            text,
            tone,
            ..
        } => {
            assert_eq!(*sequence, 1);
            assert_eq!(*latest_sequence, 2);
            assert_eq!(
                text,
                "Provider unreachable, 3 retries so far. still limited"
            );
            assert_eq!(*tone, NoticeTone::Warning);
        }
        other => panic!("expected merged retry note, got {other:?}"),
    }
    assert_eq!(ch.connectivity.len(), 1);
    assert!(matches!(
        &ch.connectivity[0],
        ConnectivitySignal::ProviderRetrying { retries: 3, .. }
    ));

    // After recovery, connectivity signal clears.
    let mut recovered_transcript = transcript;
    recovered_transcript.push(session_ev(
        3,
        "att-1",
        json!({ "_tag": "ProviderRecovered", "session": child, "retries": 3 }),
    ));
    let rec_detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        recovered_transcript,
        Vec::new(),
        Vec::new(),
    );
    let rec_doc = build_reader_document(&rec_detail, None, &harness_label);
    assert!(rec_doc.chapters[0].connectivity.is_empty());
    assert_eq!(rec_doc.chapters[0].rows.len(), 2);
}

#[test]
fn present_tool_covers_command_read_edit_agent_mcp_wrapped_and_text_blocks() {
    // 1. Command with wrapped commandExecution output
    let cmd_in = json!({ "command": "cargo test", "cwd": "/repo" });
    let cmd_out = json!({
        "type": "commandExecution",
        "aggregatedOutput": "test result: ok",
        "exitCode": 0,
        "durationMs": 420
    });
    let cmd = present_tool("bash", Some(&cmd_in), Some(&cmd_out));
    assert_eq!(cmd.category, ToolCategory::Command);
    assert_eq!(cmd.title, "Command");
    assert_eq!(cmd.subject, "cargo test");
    assert!(!cmd.patch_first);
    assert!(matches!(
        &cmd.output_sections[0],
        ToolSection::Code { title, text, .. } if title == "Output" && text == "test result: ok"
    ));

    // 2. Read with offset/limit and content text blocks
    let read_in = json!({ "path": "src/count.ts", "offset": 48, "limit": 8 });
    let read_out = json!({ "content": [{ "type": "text", "text": "const count = 1;" }] });
    let read = present_tool("read", Some(&read_in), Some(&read_out));
    assert_eq!(read.category, ToolCategory::Read);
    assert_eq!(read.subject, "src/count.ts · From line 48 · up to 8 lines");
    assert!(read.input_sections.is_empty());
    assert!(matches!(
        &read.output_sections[0],
        ToolSection::Code { language, text, .. } if language == "typescript" && text == "const count = 1;"
    ));

    // 3. Edit with patch -> patch_first == true
    let edit_in = json!({
        "path": "src/count.ts",
        "edits": [{ "oldText": "const a = 1;", "newText": "const a = 2;" }]
    });
    let edit_out = json!({
        "content": [{ "type": "text", "text": "Updated file." }],
        "details": {
            "patch": "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n",
            "firstChangedLine": 1
        }
    });
    let edit_patched = present_tool("edit", Some(&edit_in), Some(&edit_out));
    assert_eq!(edit_patched.category, ToolCategory::Edit);
    assert!(edit_patched.patch_first);
    assert!(matches!(
        &edit_patched.output_sections[0],
        ToolSection::Diff { path: Some(path), .. } if path == "src/count.ts"
    ));

    // 4. Edit with old_string/new_string and no patch -> Before/After in input, patch_first == false
    let edit2_in = json!({
        "file_path": "/repo/src/count.ts",
        "old_string": "old",
        "new_string": "new"
    });
    let edit2_out = json!([{ "type": "text", "text": "Updated." }]);
    let edit_raw = present_tool("edit", Some(&edit2_in), Some(&edit2_out));
    assert!(!edit_raw.patch_first);
    assert_eq!(edit_raw.input_sections.len(), 2);
    assert!(matches!(
        &edit_raw.input_sections[0],
        ToolSection::Code { title, text, .. } if title == "Before" && text == "old"
    ));

    // A Codex edit needs the patch path for syntax highlighting before the output arrives.
    let change_in = json!({
        "type": "fileChange",
        "status": "inProgress",
        "changes": [{
            "path": "src/count.rs",
            "kind": { "type": "update" },
            "diff": "@@ -1 +1 @@\n-let count = 1;\n+let count = 2;"
        }]
    });
    let pending = present_tool("file_change", Some(&change_in), None);
    assert!(matches!(
        pending.input_sections.as_slice(),
        [ToolSection::Diff { path: Some(path), .. }] if path == "src/count.rs"
    ));

    // 5. Agent delegation
    let ag_in = json!({ "description": "Audit diff", "task": "Review every change" });
    let ag_out = json!("Looks solid.");
    let ag = present_tool("subagent", Some(&ag_in), Some(&ag_out));
    assert_eq!(ag.category, ToolCategory::Agent);
    assert_eq!(ag.title, "Delegated a task");
    assert_eq!(ag.subject, "Audit diff");
    assert!(matches!(
        &ag.output_sections[0],
        ToolSection::Text { title, text } if title == "Report" && text == "Looks solid."
    ));

    // 6. MCP tool name `mcp__server__op`
    let mcp_in = json!({ "view": "attention" });
    let mcp = present_tool("mcp__usine__overview", Some(&mcp_in), None);
    assert_eq!(mcp.category, ToolCategory::Tool);
    assert_eq!(mcp.title, "overview");
    assert_eq!(mcp.name, "mcp__usine__overview");
    assert_eq!(mcp.subject, "attention");

    // 7. Wrapped dynamicToolCall with inputText block
    let wrapped_in = json!({
        "type": "dynamicToolCall",
        "server": "tracker",
        "tool": "list_issues",
        "arguments": { "repo": "acme/repo", "state": "open" }
    });
    let wrapped_out = json!({
        "type": "dynamicToolCall",
        "contentItems": [{ "type": "inputText", "text": "3 issues" }]
    });
    let wrapped = present_tool("dynamic", Some(&wrapped_in), Some(&wrapped_out));
    assert_eq!(wrapped.title, "list_issues");
    assert_eq!(wrapped.name, "tracker · list_issues");
    assert_eq!(wrapped.subject, "2 parameters");
    assert!(matches!(
        &wrapped.output_sections[0],
        ToolSection::Code { text, .. } if text == "3 issues"
    ));
}

#[test]
fn burst_summary_and_burst_span_follow_web_bucket_and_threshold_rules() {
    let make_call = |seq: u64, name: &str, input: Value, end_sec: u32| ToolCallEntry {
        key: format!("k-{seq}"),
        attempt_id: "att-1".to_owned(),
        sequence: seq,
        latest_sequence: seq + 1,
        received_at: iso_at(seq as u32),
        name: name.to_owned(),
        start: Some(ToolStart {
            received_at: iso_at(seq as u32),
            input,
        }),
        state: ToolState::Finished {
            received_at: iso_at(end_sec),
            output: json!("ok"),
        },
    };

    let tools = vec![
        make_call(1, "read", json!({ "path": "packages/a/src/index.ts" }), 1),
        make_call(2, "read", json!({ "path": "packages/b/src/index.ts" }), 2),
        make_call(
            3,
            "bash",
            json!({ "command": "pnpm --filter @usine/web build" }),
            3,
        ),
        make_call(4, "grep", json!({ "pattern": "foo" }), 4),
        make_call(5, "bash", json!({ "command": "git status" }), 5),
    ];
    assert_eq!(
        burst_summary(&tools),
        "Read a/src/index.ts, b/src/index.ts · ran a build · 2 more calls"
    );
    assert_eq!(burst_span(&tools), Some(4_000));

    let task = make_call(
        1,
        "task",
        json!({"owner":"org","repository":"repo","item":22}),
        2,
    );
    assert_eq!(task.present().category, ToolCategory::Tool);
    let moved = make_call(
        2,
        "mcp__usine__moveProjectItem",
        json!({"project":"a","item":2,"body":{"toLane":"done"}}),
        3,
    );
    assert_eq!(
        burst_summary(&[task.clone(), task, moved]),
        "Task org/repo#22 (2 calls) · move project item a#2 → done"
    );
    assert_eq!(
        present_tool("Task", Some(&json!({"prompt":"Review"})), None).category,
        ToolCategory::Agent
    );
    assert_eq!(present_tool("dynamic", Some(&json!({"type":"dynamicToolCall","tool":"runText","namespace":"usine","arguments":{"runId":"r","part":"result"}})), None).subject, "r / result");

    // Under 1000ms returns None.
    let quick = vec![make_call(1, "read", json!({ "path": "README.md" }), 1)];
    assert_eq!(burst_span(&quick), None);
}

#[test]
fn with_github_changes_coalesces_labels_respects_boundary_and_dedups_outcome() {
    let child = child_session_json("child-1", "developer");
    let final_msg = "Done! Removed `wip` and left a note at https://github.com/acme/repo/issues/1#issuecomment-99.";
    let transcript = vec![
        session_ev(
            5,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child, "text": "Working on the issue." }),
        ),
        ev(
            20,
            "att-1",
            json!({ "_tag": "Final", "result": { "message": final_msg, "facts": [] } }),
        ),
    ];
    let detail = sample_detail(
        vec![sample_attempt(
            "att-1",
            1,
            Some(AttemptOutcomeView::Succeeded { outcome: None }),
        )],
        transcript,
        Vec::new(),
        vec![EarlierTranscriptCursor {
            attempt_id: "att-1".to_owned(),
            before: 5,
        }],
    );

    let gh = RunGitHubChangesView {
        attempts: vec![AttemptGitHubChangesView {
            attempt_id: "att-1".to_owned(),
            changes: vec![
                // Before first loaded row (seq 5 = 19:31:05) -> skipped due to earlier_unloaded!
                GitHubChangeView::Commented {
                    at: iso_at(2),
                    url: "https://github.com/acme/repo/issues/1#issuecomment-1".to_owned(),
                },
                // Two label writes within 10s -> coalesce into one row; `wip` stated in outcome so only `ready` survives!
                GitHubChangeView::LabelRemoved {
                    at: iso_at(10),
                    label: label("wip"),
                },
                GitHubChangeView::LabelAdded {
                    at: iso_at(14),
                    label: label("ready"),
                },
                // Comment linked by anchor in outcome -> dropped!
                GitHubChangeView::Commented {
                    at: iso_at(15),
                    url: "https://github.com/acme/repo/issues/1#issuecomment-99".to_owned(),
                },
                // BoardMove and LoopLabelsChanged are NEVER dropped by unstated dedup!
                GitHubChangeView::BoardMoved {
                    at: iso_at(16),
                    from_lane: "Todo".to_owned(),
                    to_lane: "Review".to_owned(),
                },
                GitHubChangeView::LoopLabelsChanged {
                    at: iso_at(17),
                    moment: "start".to_owned(),
                    application_id: None,
                    target: None,
                    added: vec![label("wip")],
                    removed: Vec::new(),
                },
            ],
        }],
    };

    let doc = build_reader_document(&detail, Some(&gh), &harness_label);
    let rows = &doc.chapters[0].rows;
    assert_eq!(rows.len(), 5);
    assert!(matches!(rows[0], ChapterRow::Message { .. }));
    match &rows[1] {
        ChapterRow::GitHubChange {
            change: GitHubChangeKind::Labels(labels),
            ..
        } => {
            assert!(labels.removed.is_empty());
            assert_eq!(labels.added.len(), 1);
            assert_eq!(labels.added[0].name, "ready");
        }
        other => panic!("expected coalesced GitHubChange::Labels, got {other:?}"),
    }
    assert!(matches!(
        &rows[2],
        ChapterRow::BoardMove { from_lane, to_lane, .. } if from_lane == "Todo" && to_lane == "Review"
    ));
    assert!(matches!(&rows[3], ChapterRow::LoopLabels { .. }));
    assert!(matches!(&rows[4], ChapterRow::Ending { .. }));

    // Also verify calling `with_github_changes` directly on an unloaded-free doc keeps seq 2 comment.
    let base_doc = build_reader_document(&detail, None, &harness_label);
    let full_doc = with_github_changes(base_doc, &gh, &HashSet::new());
    assert!(matches!(
        &full_doc.chapters[0].rows[0],
        ChapterRow::GitHubChange {
            change: GitHubChangeKind::Commented { url },
            ..
        } if url.ends_with("#issuecomment-1")
    ));
}

#[test]
fn with_github_changes_places_effects_and_tool_actions_with_deterministic_application_keys() {
    let child = child_session_json("child-1", "developer");
    let final_msg = "Added `shipped` and called slack.post.";
    let transcript = vec![
        session_ev(
            5,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child, "text": "Running checks." }),
        ),
        session_ev(
            15,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child, "text": "Wrapping up." }),
        ),
        ev(
            25,
            "att-1",
            json!({ "_tag": "Final", "result": { "message": final_msg, "facts": [] } }),
        ),
    ];
    let detail = sample_detail(
        vec![sample_attempt(
            "att-1",
            1,
            Some(AttemptOutcomeView::Succeeded {
                outcome: Some("shipped".to_owned()),
            }),
        )],
        transcript,
        Vec::new(),
        vec![EarlierTranscriptCursor {
            attempt_id: "att-1".to_owned(),
            before: 5,
        }],
    );

    let same_ts = iso_at(10);
    let gh: RunGitHubChangesView = serde_json::from_value(json!({
        "attempts": [{
            "attemptId": "att-1",
            "changes": [
                // Before loaded_from (seq 5) -> skipped when earlier_unloaded is set.
                {
                    "_tag": "EffectApplied",
                    "at": iso_at(2),
                    "applicationId": 100,
                    "effect": "slack.notify",
                    "moment": "start",
                    "target": null,
                    "origin": "driver",
                    "state": "applied",
                    "failure": null
                },
                // Same timestamp between seq 5 and seq 15 with distinct applicationIds.
                {
                    "_tag": "ToolAction",
                    "applicationId": 101,
                    "tool": "slack.post",
                    "args": { "channel": "#releases", "text": "Deploying" },
                    "at": same_ts,
                    "state": "applied",
                    "failure": null
                },
                {
                    "_tag": "EffectApplied",
                    "at": same_ts,
                    "applicationId": 102,
                    "effect": "webhook.dispatch",
                    "moment": "succeeded",
                    "target": "acme/repo#1",
                    "origin": "driver",
                    "state": "failed",
                    "failure": "HTTP 502"
                },
                {
                    "_tag": "LoopLabelsChanged",
                    "at": same_ts,
                    "applicationId": 103,
                    "moment": "outcome",
                    "target": "42",
                    "added": [{ "name": "shipped", "color": "0e8a16", "description": null }],
                    "removed": []
                },
                // After seq 15, before Ending -> placed after seq 15 message.
                {
                    "_tag": "LoopLabelsChanged",
                    "at": iso_at(20),
                    "applicationId": 104,
                    "moment": "ci_green",
                    "target": "acme/repo#2",
                    "added": [{ "name": "ready-for-review", "color": "0e8a16", "description": null }],
                    "removed": []
                }
            ]
        }]
    }))
    .expect("deserialize changes with effects and tool actions");

    let doc = build_reader_document(&detail, Some(&gh), &harness_label);
    let rows = &doc.chapters[0].rows;
    assert_eq!(rows.len(), 7);

    assert!(matches!(&rows[0], ChapterRow::Message { text, .. } if text == "Running checks."));
    assert_eq!(rows[1].key(), "tool-action:att-1:101");
    assert!(matches!(
        &rows[1],
        ChapterRow::ToolAction {
            application_id: Some(101),
            tool,
            args,
            state,
            failure: None,
            ..
        } if tool == "slack.post" && args["channel"] == "#releases" && state == "applied"
    ));
    assert_eq!(rows[2].key(), "effect-applied:att-1:102");
    assert!(matches!(
        &rows[2],
        ChapterRow::EffectApplied {
            application_id: Some(102),
            effect,
            moment,
            target: Some(target),
            origin,
            state,
            failure: Some(failure),
            ..
        } if effect == "webhook.dispatch"
            && moment == "succeeded"
            && target == "acme/repo#1"
            && origin == "driver"
            && state == "failed"
            && failure == "HTTP 502"
    ));
    assert_eq!(rows[3].key(), "loop-labels:att-1:103");
    assert!(matches!(
        &rows[3],
        ChapterRow::LoopLabels { moment, added, opened_issue: Some(42), .. }
            if moment == "outcome" && added.len() == 1 && added[0].name == "shipped"
    ));
    assert!(matches!(&rows[4], ChapterRow::Message { text, .. } if text == "Wrapping up."));
    assert_eq!(rows[5].key(), "loop-labels:att-1:104");
    assert!(matches!(
        &rows[5],
        ChapterRow::LoopLabels { moment, opened_issue: None, .. } if moment == "ci_green"
    ));
    assert!(matches!(&rows[6], ChapterRow::Ending { .. }));

    // Without earlier_unloaded, the seq 2 effect is kept at slot 0 before seq 5.
    let base_doc = build_reader_document(&detail, None, &harness_label);
    let full_doc = with_github_changes(base_doc, &gh, &HashSet::new());
    assert_eq!(
        full_doc.chapters[0].rows[0].key(),
        "effect-applied:att-1:100"
    );
}

#[test]
fn error_tally_and_outline_entries_classify_errors_recovered_and_folded_turns() {
    let child_a = child_session_json("child-a", "builder");
    let child_b = child_session_json("child-b", "reviewer");

    let transcript = vec![
        session_ev(
            1,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child_a, "text": "## Step 1\nChecking files." }),
        ),
        // Failed tool call followed by later activity -> recovered!
        session_ev(
            2,
            "att-1",
            json!({ "_tag": "ToolStarted", "session": child_a, "callId": "t1", "tool": "bash", "input": { "command": "cargo test" } }),
        ),
        session_ev(
            3,
            "att-1",
            json!({ "_tag": "ToolFinished", "session": child_a, "callId": "t1", "tool": "bash", "output": "fail", "isError": true }),
        ),
        // Second turn by same session -> folded with turn 1!
        session_ev(
            4,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child_a, "text": "Fixed the failing test." }),
        ),
        // Question marker -> standalone Mark AND counted as error!
        session_ev(
            5,
            "att-1",
            json!({ "_tag": "TextOutput", "session": child_b, "text": "[usine:question] Should we keep the legacy flag?" }),
        ),
        // Open worker connectivity warning on live attempt -> counted as error!
        ev(
            6,
            "att-1",
            json!({
                "_tag": "WorkerUnresponsive",
                "worker": "worker-1",
                "lastAnsweredAt": iso_at(1),
                "reason": "SSH timeout"
            }),
        ),
        // Final failed tool call with NO later activity -> NOT recovered!
        session_ev(
            7,
            "att-1",
            json!({ "_tag": "ToolStarted", "session": child_b, "callId": "t2", "tool": "bash", "input": { "command": "git push" } }),
        ),
        session_ev(
            8,
            "att-1",
            json!({ "_tag": "ToolFinished", "session": child_b, "callId": "t2", "tool": "bash", "output": "rejected", "isError": true }),
        ),
    ];

    let detail = sample_detail(
        vec![sample_attempt("att-1", 1, None)],
        transcript,
        Vec::new(),
        Vec::new(),
    );
    let doc = build_reader_document(&detail, None, &harness_label);

    let tally = error_tally(&doc);
    assert_eq!(tally.errors.len(), 2); // question + open worker silent note
    assert_eq!(tally.errors[0].key, "event:5");
    assert_eq!(tally.errors[1].key, "event:6");
    // Only t1 (seq 2 < went_on=7) is recovered; t2 (seq 7 == went_on=7) is not!
    assert_eq!(tally.recovered.len(), 1);
    assert!(tally.recovered[0].is_tool);
    assert!(tally.recovered[0].key.contains("t1"));

    let outline = &doc.chapters[0].outline_entries;
    assert_eq!(outline.len(), 3);
    match &outline[0] {
        OutlineEntry::Turns { speaker, turns, .. } => {
            assert_eq!(speaker, "builder");
            assert_eq!(turns.len(), 2);
            assert_eq!(turns[0].text, "Step 1");
            assert_eq!(turns[1].text, "Fixed the failing test.");
        }
        other => panic!("expected folded Turns, got {other:?}"),
    }
    assert!(matches!(
        &outline[1],
        OutlineEntry::Mark(cp) if cp.kind == CheckpointKind::Question
    ));
    assert!(matches!(
        &outline[2],
        OutlineEntry::Mark(cp) if cp.kind == CheckpointKind::Notice && cp.tone == NoticeTone::Warning
    ));
}

#[test]
fn text_helpers_and_unified_diff_parser_handle_edge_cases() {
    assert_eq!(
        answer_marker("  [usine:blocked]\nReason"),
        Some(AnswerMarker::Blocked)
    );
    assert_eq!(
        answer_marker("[usine:question] Why?"),
        Some(AnswerMarker::Question)
    );
    assert_eq!(answer_marker("[usine:failed] Err"), None);
    assert_eq!(comparable_text("[usine:blocked]\n  Foo\n\nbar "), "Foo bar");

    assert_eq!(
        preview_text(
            "# Heading\n```rs\nfn x() {}\n```\nSee [the doc](https://example.com) and `code`."
        ),
        "Heading See the doc and code."
    );
    assert_eq!(
        checkpoint_text("**Summary**: Checked `src/lib.rs`. Second sentence here."),
        "Summary: Checked src/lib.rs."
    );
    assert_eq!(checkpoint_label("Short sentence."), "Short sentence.");
    assert_eq!(
        checkpoint_label("Added tests for diff parsing, and updated all callers in the module."),
        "Added tests for diff parsing"
    );
    assert_eq!(
        checkpoint_label(
            "This is a very long sentence without any clause separator inside the window."
        ),
        "This is a very long sentence…"
    );

    assert_eq!(
        event_preview(
            "proj/review",
            &json!({
                "number": 42,
                "title": "Add diff viewer",
                "url": "https://github.com/acme/repo/pull/42",
                "state": "OPEN",
                "labels": { "nodes": [{ "name": "ready" }, { "name": "ui" }] }
            })
        ),
        "proj/review matched pull request #42: open, labeled ready, ui"
    );
    assert_eq!(
        event_preview("proj/nightly", &json!({ "tick": 1 })),
        "Opened by proj/nightly"
    );

    let patch = concat!(
        "--- a/src/lib.rs\r\n",
        "+++ b/src/lib.rs\r\n",
        "@@ -10,3 +10,4 @@ fn main() {\r\n",
        " let a = 1;\r\n",
        "-let b = 2;\r\n",
        "+let b = 3;\r\n",
        "+let c = 4;\r\n",
        "\\ No newline at end of file"
    );
    let parsed = parse_unified_diff(patch);
    assert_eq!(
        parsed,
        vec![
            DiffLine::Meta {
                text: "--- a/src/lib.rs".to_owned()
            },
            DiffLine::Meta {
                text: "+++ b/src/lib.rs".to_owned()
            },
            DiffLine::HunkHeader {
                text: "@@ -10,3 +10,4 @@ fn main() {".to_owned()
            },
            DiffLine::Context {
                old_line: 10,
                new_line: 10,
                text: "let a = 1;".to_owned()
            },
            DiffLine::Removed {
                old_line: 11,
                text: "let b = 2;".to_owned()
            },
            DiffLine::Added {
                new_line: 11,
                text: "let b = 3;".to_owned()
            },
            DiffLine::Added {
                new_line: 12,
                text: "let c = 4;".to_owned()
            },
            DiffLine::Meta {
                text: "\\ No newline at end of file".to_owned()
            },
        ]
    );
}
