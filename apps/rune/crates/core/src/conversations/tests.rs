use serde_json::{Value, json};

use crate::api::types::{
    AuthMember, ConversationMessageView, ConversationRecord, ConversationTurnEventView,
    ConversationView, PermissionRequestView, RequestActorView, RequestAllowanceView,
    RequestStateView, TurnFailureView, TurnSourceView, TurnStateView, TurnView,
};
use crate::conversations::{
    ActivityStep, PendingMessage, RequestTone, TurnPrompt, allowance_label, argument_rows,
    arguments_auto_open, build_conversation_timeline, denied_label, failure_reason,
    is_valid_json_text, outcome_label, request_tone,
};

fn base_conversation(
    messages: Vec<ConversationMessageView>,
    turns: Vec<TurnView>,
    requests: Vec<PermissionRequestView>,
) -> ConversationView {
    ConversationView {
        conversation: ConversationRecord {
            id: "c-1".to_owned(),
            title: "Why is run 7431 waiting?".to_owned(),
            scope: json!({ "_tag": "Project", "project": "basaltbytes-usine" }),
            anchor: None,
            created_by: "ada".to_owned(),
            created_at: "2026-12-10T09:00:00Z".to_owned(),
        },
        messages,
        turns,
        requests,
    }
}

fn member_msg(seq: u64, turn: &str, author: &str, body: &str) -> ConversationMessageView {
    ConversationMessageView {
        automatic: None,
        conversation: "c-1".to_owned(),
        sequence: seq,
        turn: turn.to_owned(),
        format: "markdown".to_owned(),
        body: json!(body),
        created_at: format!("2026-12-10T09:{seq:02}:00Z"),
        role: "member".to_owned(),
        author: Some(author.to_owned()),
        sources: Vec::new(),
        reports: None,
    }
}

fn supervisor_msg(
    seq: u64,
    turn: &str,
    body: &str,
    sources: Vec<TurnSourceView>,
) -> ConversationMessageView {
    ConversationMessageView {
        automatic: None,
        conversation: "c-1".to_owned(),
        sequence: seq,
        turn: turn.to_owned(),
        format: "markdown".to_owned(),
        body: json!(body),
        created_at: format!("2026-12-10T09:{seq:02}:30Z"),
        role: "supervisor".to_owned(),
        author: None,
        sources,
        reports: None,
    }
}

fn outcomes_msg(seq: u64, turn: &str, reports: &str, body: &str) -> ConversationMessageView {
    ConversationMessageView {
        automatic: None,
        conversation: "c-1".to_owned(),
        sequence: seq,
        turn: turn.to_owned(),
        format: "markdown".to_owned(),
        body: json!(body),
        created_at: format!("2026-12-10T09:{seq:02}:00Z"),
        role: "usine".to_owned(),
        author: None,
        sources: Vec::new(),
        reports: Some(reports.to_owned()),
    }
}

fn turn_view(id: &str, message: u64, member: &str, state: Value) -> TurnView {
    TurnView {
        id: id.to_owned(),
        conversation: "c-1".to_owned(),
        member: AuthMember {
            id: 7,
            login: member.to_owned(),
        },
        message,
        reply: "markdown".to_owned(),
        queued_at: format!("2026-12-10T09:{message:02}:00Z"),
        state,
        notice: None,
    }
}

fn perm_request(
    id: &str,
    turn: &str,
    tool_call: Option<&str>,
    requested_at: &str,
) -> PermissionRequestView {
    PermissionRequestView {
        id: id.to_owned(),
        conversation: "c-1".to_owned(),
        turn: turn.to_owned(),
        tool_call: tool_call.map(ToOwned::to_owned),
        operation: "retry".to_owned(),
        summary: "Retry a failed run".to_owned(),
        arguments: json!({ "runId": "run-7431" }),
        target: "run run-7431".to_owned(),
        project: Some("basaltbytes-usine".to_owned()),
        permission: "operate".to_owned(),
        grantable: true,
        requested_at: requested_at.to_owned(),
        state: json!({ "_tag": "Waiting" }),
        reported_in: None,
        answerable: true,
    }
}

fn turn_event(seq: u64, turn: &str, event: Value) -> ConversationTurnEventView {
    ConversationTurnEventView {
        conversation: "c-1".to_owned(),
        sequence: seq,
        turn: turn.to_owned(),
        event,
    }
}

#[test]
fn pairs_tool_calls_keeps_running_call_open_and_deduplicates_reply_text() {
    let live = base_conversation(
        vec![member_msg(1, "t-1", "ada", "Why?")],
        vec![turn_view(
            "t-1",
            1,
            "ada",
            json!({ "_tag": "Running", "startedAt": "2026-12-10T09:01:00Z" }),
        )],
        Vec::new(),
    );
    let live_events = vec![
        turn_event(
            1,
            "t-1",
            json!({ "_tag": "TextOutput", "text": "Checking overview." }),
        ),
        turn_event(
            2,
            "t-1",
            json!({ "_tag": "TextOutput", "text": "Found 3 issues." }),
        ),
        turn_event(
            3,
            "t-1",
            json!({
                "_tag": "ToolStarted",
                "callId": "call-1",
                "tool": "mcp__usine__overview",
                "input": { "view": "attention" }
            }),
        ),
    ];

    let started = build_conversation_timeline(&live, &live_events, Some("ada"), None);
    assert_eq!(started.len(), 1);
    assert!(matches!(
        &started[0].prompt,
        Some(TurnPrompt::Member { own: true, author, .. }) if author == "ada"
    ));
    // Consecutive TextOutput events stay distinct steps (never smashed together without separator).
    assert_eq!(started[0].activity.len(), 3);
    assert!(matches!(
        &started[0].activity[0],
        ActivityStep::Text { key, body } if key == "t-1:1" && body == "Checking overview."
    ));
    assert!(matches!(
        &started[0].activity[1],
        ActivityStep::Text { key, body } if key == "t-1:2" && body == "Found 3 issues."
    ));
    let ActivityStep::ToolGroup(group) = &started[0].activity[2] else {
        panic!("expected ToolGroup");
    };
    assert_eq!(group.calls.len(), 1);
    assert!(group.calls[0].state.is_running());
    assert_eq!(
        group.active_call.as_ref().map(|a| a.name.as_str()),
        Some("mcp__usine__overview")
    );

    // Once the turn finishes with a reply equal to a TextOutput step, the duplicate is dropped
    // while distinct earlier TextOutput steps remain intact.
    let done = base_conversation(
        vec![
            member_msg(1, "t-1", "ada", "Why?"),
            supervisor_msg(
                2,
                "t-1",
                "Found 3 issues.",
                vec![TurnSourceView {
                    repository: "basaltbytes/usine".to_owned(),
                    revision: "0123456789abcdef0123456789abcdef01234567".to_owned(),
                }],
            ),
        ],
        vec![turn_view(
            "t-1",
            1,
            "ada",
            json!({
                "_tag": "Succeeded",
                "startedAt": "2026-12-10T09:01:00Z",
                "endedAt": "2026-12-10T09:02:00Z",
                "session": { "id": "s-1", "cwd": "/conversation" }
            }),
        )],
        Vec::new(),
    );
    let mut done_events = live_events;
    done_events.push(turn_event(
        4,
        "t-1",
        json!({
            "_tag": "ToolFinished",
            "callId": "call-1",
            "tool": "mcp__usine__overview",
            "output": "{}",
            "isError": false
        }),
    ));
    let finished = build_conversation_timeline(&done, &done_events, Some("grace"), None);
    assert!(matches!(
        &finished[0].prompt,
        Some(TurnPrompt::Member { own: false, .. })
    ));
    assert_eq!(finished[0].activity.len(), 2);
    assert!(matches!(
        &finished[0].activity[0],
        ActivityStep::Text { body, .. } if body == "Checking overview."
    ));
    assert!(
        matches!(&finished[0].activity[1], ActivityStep::ToolGroup(g) if g.active_call.is_none())
    );
    assert_eq!(finished[0].reply.as_ref().map(|r| r.sources.len()), Some(1));
}

#[test]
fn interleaves_claimed_requests_at_tool_position_and_appends_unmatched_in_requested_at_order() {
    let record = base_conversation(
        vec![
            member_msg(1, "t-1", "ada", "Retry it"),
            supervisor_msg(2, "t-1", "Asked.", Vec::new()),
        ],
        vec![turn_view(
            "t-1",
            1,
            "ada",
            json!({
                "_tag": "Succeeded",
                "startedAt": "2026-12-10T09:01:00Z",
                "endedAt": "2026-12-10T09:02:00Z"
            }),
        )],
        vec![
            perm_request("r-late", "t-1", None, "2026-12-10T09:01:50Z"),
            perm_request("r-1", "t-1", Some("call-2"), "2026-12-10T09:01:20Z"),
            perm_request(
                "r-early",
                "t-1",
                Some("missing-call"),
                "2026-12-10T09:01:10Z",
            ),
        ],
    );

    let events = vec![
        turn_event(
            1,
            "t-1",
            json!({ "_tag": "ToolStarted", "callId": "call-1", "tool": "Read", "input": { "file_path": "src/a.ts" } }),
        ),
        turn_event(
            2,
            "t-1",
            json!({ "_tag": "ToolFinished", "callId": "call-1", "tool": "Read", "output": "ok", "isError": false }),
        ),
        turn_event(
            3,
            "t-1",
            json!({ "_tag": "ToolStarted", "callId": "call-2", "tool": "mcp__usine__retry", "input": { "runId": "run-7431" } }),
        ),
        turn_event(
            4,
            "t-1",
            json!({ "_tag": "ToolFinished", "callId": "call-2", "tool": "mcp__usine__retry", "output": "waiting", "isError": false }),
        ),
        turn_event(
            5,
            "t-1",
            json!({ "_tag": "ToolStarted", "callId": "call-3", "tool": "Grep", "input": { "pattern": "foo" } }),
        ),
        turn_event(
            6,
            "t-1",
            json!({ "_tag": "ToolFinished", "callId": "call-3", "tool": "Grep", "output": "hit", "isError": false }),
        ),
        turn_event(
            7,
            "t-1",
            json!({ "_tag": "ToolStarted", "callId": "call-4", "tool": "Read", "input": { "file_path": "src/b.ts" } }),
        ),
        turn_event(
            8,
            "t-1",
            json!({ "_tag": "ToolFinished", "callId": "call-4", "tool": "Read", "output": "ok", "isError": false }),
        ),
    ];

    let timeline = build_conversation_timeline(&record, &events, Some("ada"), None);
    let steps = &timeline[0].activity;
    assert_eq!(steps.len(), 5);
    assert!(matches!(&steps[0], ActivityStep::ToolGroup(g) if g.calls.len() == 1));
    assert!(matches!(&steps[1], ActivityStep::Request(r) if r.id == "r-1"));
    assert!(matches!(&steps[2], ActivityStep::ToolGroup(g) if g.calls.len() == 2));
    assert!(matches!(&steps[3], ActivityStep::Request(r) if r.id == "r-early"));
    assert!(matches!(&steps[4], ActivityStep::Request(r) if r.id == "r-late"));
}

#[test]
fn sorts_turns_handles_outcomes_queued_behind_and_optimistic_pending_turn() {
    let record = base_conversation(
        vec![
            member_msg(1, "t-1", "ada", "First"),
            outcomes_msg(3, "t-1:outcomes", "t-1", "- Retry: Ran."),
            member_msg(4, "t-2", "grace", "Follow up"),
        ],
        // Deliberately unsorted input order to verify sorting by `turn.message`.
        vec![
            turn_view("t-2", 4, "grace", json!({ "_tag": "Queued" })),
            turn_view(
                "t-1",
                1,
                "ada",
                json!({ "_tag": "Running", "startedAt": "2026-12-10T09:01:00Z" }),
            ),
            turn_view("t-1:outcomes", 3, "ada", json!({ "_tag": "Queued" })),
        ],
        Vec::new(),
    );

    let pending = PendingMessage {
        body: "One more question".to_owned(),
        author: "ada".to_owned(),
        created_at: "2026-12-10T09:05:00Z".to_owned(),
    };
    let timeline = build_conversation_timeline(&record, &[], Some("ada"), Some(&pending));
    assert_eq!(timeline.len(), 4);
    assert_eq!(timeline[0].turn_id, "t-1");
    assert!(!timeline[0].queued_after_earlier);
    assert!(!timeline[0].optimistic);

    assert_eq!(timeline[1].turn_id, "t-1:outcomes");
    assert!(timeline[1].queued_after_earlier);
    assert!(matches!(
        &timeline[1].prompt,
        Some(TurnPrompt::Outcomes { reports: Some(r), .. }) if r == "t-1"
    ));

    assert_eq!(timeline[2].turn_id, "t-2");
    assert!(timeline[2].queued_after_earlier);

    assert_eq!(timeline[3].turn_id, "pending:5");
    assert!(timeline[3].optimistic);
    assert!(timeline[3].queued_after_earlier);
    assert_eq!(timeline[3].state, TurnStateView::Queued);
}

#[test]
fn a_turn_behind_one_that_waits_for_a_computer_is_queued_after_it() {
    let waiting = json!({
        "_tag": "Waiting",
        "computer": "macbook",
        "name": "MacBook Pro",
        "since": "2026-12-10T09:01:00Z"
    });
    let record = base_conversation(
        vec![
            member_msg(1, "t-1", "ada", "First"),
            member_msg(2, "t-2", "grace", "Follow up"),
        ],
        vec![
            turn_view("t-1", 1, "ada", waiting),
            turn_view("t-2", 2, "grace", json!({ "_tag": "Queued" })),
        ],
        Vec::new(),
    );
    let timeline = build_conversation_timeline(&record, &[], Some("ada"), None);
    assert!(!timeline[0].queued_after_earlier);
    assert!(timeline[1].queued_after_earlier);
}

#[test]
fn groups_forty_tool_calls_counts_errors_and_keeps_stable_group_key() {
    let live = base_conversation(
        vec![member_msg(1, "t-1", "ada", "Why?")],
        vec![turn_view(
            "t-1",
            1,
            "ada",
            json!({ "_tag": "Running", "startedAt": "2026-12-10T09:01:00Z" }),
        )],
        Vec::new(),
    );

    let mut events = Vec::new();
    let mut seq = 1u64;
    for i in 0..38 {
        let call_id = format!("call-{}", i + 1);
        events.push(turn_event(
            seq,
            "t-1",
            json!({ "_tag": "ToolStarted", "callId": call_id, "tool": "Grep", "input": { "pattern": "gate" } }),
        ));
        seq += 1;
        events.push(turn_event(
            seq,
            "t-1",
            json!({ "_tag": "ToolFinished", "callId": call_id, "tool": "Grep", "output": "ok", "isError": false }),
        ));
        seq += 1;
    }
    // 39th fails
    events.push(turn_event(
        seq,
        "t-1",
        json!({ "_tag": "ToolStarted", "callId": "call-39", "tool": "mcp__usine__run", "input": { "run": "run-9999" } }),
    ));
    seq += 1;
    events.push(turn_event(
        seq,
        "t-1",
        json!({ "_tag": "ToolFinished", "callId": "call-39", "tool": "mcp__usine__run", "output": "not found", "isError": true }),
    ));
    seq += 1;
    // 40th is still running
    events.push(turn_event(
        seq,
        "t-1",
        json!({ "_tag": "ToolStarted", "callId": "call-40", "tool": "Read", "input": { "file_path": "packages/config/src/loop.ts" } }),
    ));

    let timeline = build_conversation_timeline(&live, &events, Some("ada"), None);
    assert_eq!(timeline[0].activity.len(), 1);
    let ActivityStep::ToolGroup(group) = &timeline[0].activity[0] else {
        panic!("expected ToolGroup");
    };
    assert_eq!(group.key, "tools:t-1:call-1");
    assert_eq!(group.calls.len(), 40);
    assert_eq!(group.error_count, 1);
    let active = group.active_call.as_ref().expect("active call");
    assert_eq!(active.name, "Read");
    assert_eq!(active.label, "Reading file");
    assert_eq!(active.subject, "packages/config/src/loop.ts");
    assert!(group.summary.contains("Searched 38 times"));
}

#[test]
fn formats_permission_request_arguments_allowances_outcomes_and_failures() {
    let args = json!({
        "kind": "loop",
        "identifier": "core/implement",
        "body": {
            "expected": 12,
            "dryRun": false,
            "tags": ["a", "b"],
            "text": "line 1\nline 2"
        }
    });
    let rows = argument_rows(&args);
    assert_eq!(rows.len(), 6);
    assert_eq!(rows[0].key, "kind");
    assert_eq!(rows[0].value, "loop");
    assert!(!rows[0].multiline);
    assert_eq!(rows[2].key, "expected");
    assert_eq!(rows[2].value, "12");
    assert_eq!(rows[3].key, "dryRun");
    assert_eq!(rows[3].value, "false");
    assert_eq!(rows[4].key, "tags");
    assert_eq!(rows[4].value, r#"["a","b"]"#);
    assert_eq!(rows[5].key, "text");
    assert!(rows[5].multiline);
    assert!(!arguments_auto_open(&rows));

    // Empty rows return false (renders "No arguments").
    assert!(!arguments_auto_open(&argument_rows(&json!({}))));
    assert!(!arguments_auto_open(&argument_rows(&Value::Null)));

    // Short single-line arguments auto-open; >240 chars stay folded.
    let short_rows = argument_rows(&json!({ "runId": "run-7431" }));
    assert!(arguments_auto_open(&short_rows));
    let long_rows = argument_rows(&json!({ "message": "x".repeat(250) }));
    assert!(!arguments_auto_open(&long_rows));

    let ada = RequestActorView {
        id: "7".to_owned(),
        login: "ada".to_owned(),
    };
    let once = RequestAllowanceView::AllowedOnce {
        by: ada.clone(),
        at: "2026-12-10T09:00:00Z".to_owned(),
    };
    let always = RequestAllowanceView::AllowedAlways {
        by: ada.clone(),
        at: "2026-12-10T09:00:00Z".to_owned(),
        grant: "g-1".to_owned(),
    };
    let covered = RequestAllowanceView::CoveredByGrant {
        by: ada.clone(),
        at: "2026-12-10T09:00:00Z".to_owned(),
        grant: "g-1".to_owned(),
    };

    assert_eq!(allowance_label(&once, Some("Core")), "Allowed once by ada");
    assert_eq!(
        allowance_label(&always, Some("Core")),
        "Allowed always for Core by ada"
    );
    assert_eq!(
        allowance_label(&always, None),
        "Allowed always for the instance by ada"
    );
    assert_eq!(
        allowance_label(&covered, None),
        "Allowed by a standing grant from ada"
    );
    assert_eq!(denied_label(&ada), "Denied by ada");

    assert_eq!(outcome_label(&RequestStateView::Waiting), None);
    assert_eq!(
        outcome_label(&RequestStateView::Allowed {
            allowance: once.clone()
        }),
        Some("Running")
    );
    assert_eq!(
        outcome_label(&RequestStateView::Ran {
            allowance: once.clone(),
            ended_at: "2026-12-10T09:00:01Z".to_owned(),
            result: "{\"ok\":true}".to_owned(),
        }),
        Some("Ran")
    );
    assert_eq!(
        outcome_label(&RequestStateView::Failed {
            allowance: once.clone(),
            ended_at: "2026-12-10T09:00:01Z".to_owned(),
            error: "HTTP 409".to_owned(),
        }),
        Some("Failed")
    );
    assert_eq!(
        outcome_label(&RequestStateView::Interrupted {
            allowance: once,
            ended_at: "2026-12-10T09:00:01Z".to_owned(),
        }),
        Some("Interrupted by a restart, outcome unknown")
    );
    assert_eq!(
        request_tone(&RequestStateView::Denied {
            by: ada,
            at: "2026-12-10T09:00:01Z".to_owned(),
        }),
        RequestTone::Denied
    );

    assert_eq!(
        failure_reason(&TurnFailureView::Interrupted),
        "Interrupted by a restart"
    );
    assert_eq!(
        failure_reason(&TurnFailureView::TurnError {
            message: "session timed out".to_owned(),
        }),
        "session timed out"
    );
    let limit = |resets_at: Option<&str>| {
        failure_reason(&TurnFailureView::LimitReached {
            message: "You've hit your limit.".to_owned(),
            resets_at: resets_at.map(str::to_owned),
        })
    };
    assert_eq!(limit(None), "You've hit your limit.");
    // Noon in UTC is on this day in the time zones where tests run.
    let resets = limit(Some("2026-12-10T12:00:00.000Z"));
    assert!(
        resets.starts_with("You've hit your limit. Resets 2026-12-10 "),
        "{resets}"
    );
    assert!(is_valid_json_text("{\"ok\":true}"));
    assert!(!is_valid_json_text("plain text output"));
}

#[test]
fn conversation_usage_skips_unreported_turns_and_never_subtracts_across_a_reset() {
    let report = |seq, total, price| {
        turn_view(
            "t",
            seq,
            "ada",
            json!({
                "_tag":"Succeeded", "usage": {
                    "totalTokens":total, "costUsd":price,
                    "breakdown":{"input":10,"cachedInput":8,"cacheWrite":1,"output":4},
                    "context":{"used":70,"window":100}
                }
            }),
        )
    };
    let turns = [
        report(3, 14, 0.75),
        turn_view("queued", 4, "ada", json!({"_tag":"Canceled","usage":null})),
        report(1, 10, 0.25),
    ];
    let usage = super::conversation_usage(&turns).unwrap();
    assert_eq!(usage.total.total_tokens, 14);
    assert_eq!(usage.last_tokens, Some(4));
    assert_eq!(usage.last_cost, Some(0.5));
    assert_eq!(usage.total.breakdown.unwrap().cached_input, 8);
    assert_eq!(usage.total.context.unwrap().window, 100);
    let reset = super::conversation_usage(&[report(1, 10, 0.5), report(2, 1, 0.1)]).unwrap();
    assert_eq!((reset.last_tokens, reset.last_cost), (None, None));
}

#[test]
fn reasoning_preserves_tool_order_and_stops_at_text_boundaries() {
    let conv = base_conversation(
        vec![],
        vec![turn_view("t", 1, "ada", json!({"_tag":"Running"}))],
        vec![],
    );
    let events = [
        turn_event(1, "t", json!({"_tag":"ReasoningOutput","text":"First"})),
        turn_event(
            2,
            "t",
            json!({"_tag":"ToolStarted","tool":"task","callId":"a","input":{"item":3}}),
        ),
        turn_event(3, "t", json!({"_tag":"ReasoningOutput","text":"Next"})),
        turn_event(4, "t", json!({"_tag":"TextOutput","text":"Found it"})),
        turn_event(
            5,
            "t",
            json!({"_tag":"ReasoningOutput","text":"Checks\n  Last line  "}),
        ),
    ];
    let timeline = build_conversation_timeline(&conv, &events, None, None);
    assert_eq!(timeline[0].latest_reasoning.as_deref(), Some("Last line"));
    let [
        ActivityStep::ToolGroup(first),
        ActivityStep::Text { .. },
        ActivityStep::ToolGroup(last),
    ] = timeline[0].activity.as_slice()
    else {
        panic!("expected two bursts")
    };
    assert_eq!(first.reasoning[0].after_calls, 0);
    assert_eq!(first.reasoning[1].after_calls, 1);
    assert_eq!(last.summary, "Reasoning");
}

#[test]
fn attached_markdown_survives_timeline_projection_without_serializing_the_metadata() {
    let mut message = member_msg(1, "t", "ada", "");
    message.body = json!({"text": "**Look**", "attachments": [
        {"id":"f","name":"diagram.png","size":12,"mediaType":"image/png"}
    ]});
    assert_eq!(message.body_text(), "**Look**");
    assert_eq!(message.markdown_body(), Some("**Look**"));
    let conv = base_conversation(
        vec![message],
        vec![turn_view("t", 1, "ada", json!({"_tag":"Queued"}))],
        vec![],
    );
    let timeline = build_conversation_timeline(&conv, &[], None, None);
    let Some(TurnPrompt::Member { attachments, .. }) = &timeline[0].prompt else {
        panic!("missing prompt")
    };
    assert_eq!(attachments[0].name, "diagram.png");
    assert!(attachments[0].is_image());
}
