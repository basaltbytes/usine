use crate::state::{AppState, Route};
use crate::ui::scenes::{sample_run_summary, seed_ready_base};
use serde_json::json;
use usine_rune_core::api::types::{
    AgentConfigSummary, AuthMember, BoardLaneView, BrainOptionView, ConfigProjectView,
    ConfigurationView, ConversationEventEntry, ConversationListEntry, ConversationMessageView,
    ConversationRecord, ConversationStatusView, ConversationView, InstanceSettingsView,
    LoopFileView, Message, PermissionRequestView, PermissionScope, RepositoryConfigView,
    RoleBindingView, SupervisorSettingsView, TurnSourceView, TurnView, WorkerConfigurationView,
    WorkerSlots,
};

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
            options: vec![BrainOptionView::effort("medium", "Medium")],
            persona: "Implements issues cleanly with unit tests.".to_owned(),
            loops: vec!["core/implement".to_owned(), "core/review".to_owned()],
            workers: None,
            model_warnings: Vec::new(),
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
                options: vec![BrainOptionView::effort("medium", "Medium")],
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
        place: Default::default(),
    };
    let conv_2 = ConversationRecord {
        id: "conv-2".to_owned(),
        title: "Worker capacity summary".to_owned(),
        scope: json!({ "_tag": "Instance" }),
        anchor: None,
        created_by: "operator".to_owned(),
        created_at: "2026-12-08T19:40:00Z".to_owned(),
        place: Default::default(),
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
        notice: None,
        place: Default::default(),
        ran_on: None,
    };

    state.conversations = vec![
        ConversationListEntry {
            conversation: conv_1.clone(),
            last_turn: None,
            running: false,
            last_message: 3,
            last_activity: "2026-12-08T21:44:00Z".to_owned(),
            preview: "Requesting permission to reset cycle budget on acme/core#139.".to_owned(),
            unread: Some(true),
            archived: Some(false),
        },
        ConversationListEntry {
            conversation: conv_2,
            last_turn: Some(conv_2_live_turn),
            running: true,
            last_message: 1,
            last_activity: "2026-12-08T19:45:00Z".to_owned(),
            preview: "Inspecting local worker slot utilization.".to_owned(),
            unread: Some(false),
            archived: Some(false),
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
                    "callId": "call-desk",
                    "tool": "bash",
                    "input": { "command": "usine loops inspect core/review --project acme-core-platform" }
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 8,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolFinished",
                    "callId": "call-desk",
                    "tool": "bash",
                    "output": "{}",
                    "isError": false
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 9,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolStarted",
                    "callId": "call-loops",
                    "tool": "read",
                    "input": { "path": "loops/core/review-pull-requests-before-merge.md" }
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 10,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolFinished",
                    "callId": "call-loops",
                    "tool": "read",
                    "output": "{}",
                    "isError": false
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 11,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolStarted",
                    "callId": "call-log-1",
                    "tool": "read_run",
                    "input": { "run": "0123456789abcdef" }
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 12,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolFinished",
                    "callId": "call-log-1",
                    "tool": "read_run",
                    "output": "Run not found",
                    "isError": true
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 13,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolStarted",
                    "callId": "call-log-2",
                    "tool": "read_run",
                    "input": { "run": "fedcba9876543210" }
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 14,
                turn: "turn-2".to_owned(),
                event: json!({
                    "_tag": "ToolFinished",
                    "callId": "call-log-2",
                    "tool": "read_run",
                    "output": "Run not found",
                    "isError": true
                }),
            },
            ConversationEventEntry {
                conversation: "conv-1".to_owned(),
                sequence: 15,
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
                notice: None,
                place: Default::default(),
                ran_on: None,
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
                notice: None,
                place: Default::default(),
                ran_on: None,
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

/// A conversation whose last turn started a new session and sent the earlier messages again.
pub(crate) fn scene_conversation_restarted(state: &mut AppState) {
    scene_conversations(state);
    if let Some(turn) = state
        .active_conversation
        .as_mut()
        .and_then(|conversation| conversation.turns.last_mut())
    {
        turn.notice = Some(Message {
            code: "conversation.session_restarted".to_owned(),
            message: "The supervisor started a new session. Earlier messages were sent again, without tool results.".to_owned(),
            ..Message::default()
        });
    }
}

/// The first turn used 5% of the context window.
pub(crate) fn scene_conversation_context_low(state: &mut AppState) {
    conversation_context(state, 10_000);
}

/// The first turn used 90% of the context window.
pub(crate) fn scene_conversation_context_high(state: &mut AppState) {
    conversation_context(state, 180_000);
}

fn conversation_context(state: &mut AppState, used: u64) {
    scene_conversations(state);
    if let Some(turn) = state
        .active_conversation
        .as_mut()
        .and_then(|conversation| conversation.turns.first_mut())
    {
        turn.state["usage"] = json!({
            "totalTokens": 212_000,
            "context": { "used": used, "window": 200_000 }
        });
    }
}

/// A conversation whose last turn waits for its member's computer, with a turn queued behind it.
pub(crate) fn scene_conversation_waiting_computer(state: &mut AppState) {
    scene_conversations(state);
    if let Some(conversation) = state.active_conversation.as_mut() {
        conversation.requests.clear();
        conversation.messages.truncate(2);
        conversation.turns.truncate(1);
        let (asked, answered) = (
            conversation.messages[0].clone(),
            conversation.turns[0].clone(),
        );
        let unstarted = [
            (
                "turn-2",
                "Which worker runs #142 now?",
                json!({
                    "_tag": "Waiting",
                    "computer": "macbook",
                    "name": "MacBook Pro",
                    "since": "2026-12-08T21:44:00Z"
                }),
            ),
            (
                "turn-3",
                "And when did its last attempt start?",
                json!({ "_tag": "Queued" }),
            ),
        ];
        for (sequence, (id, body, turn_state)) in (3..).zip(unstarted) {
            conversation.messages.push(ConversationMessageView {
                sequence,
                turn: id.to_owned(),
                body: json!(body),
                created_at: "2026-12-08T21:44:00Z".to_owned(),
                ..asked.clone()
            });
            conversation.turns.push(TurnView {
                id: id.to_owned(),
                message: sequence,
                queued_at: "2026-12-08T21:44:00Z".to_owned(),
                state: turn_state,
                ..answered.clone()
            });
        }
        state.conversations[0].last_turn = Some(conversation.turns[1].clone());
    }
    state.conversation_events.clear();
}

/// A conversation whose first turn failed with a path that is wider than the thread.
pub(crate) fn scene_conversation_turn_failed(state: &mut AppState) {
    scene_conversations(state);
    if let Some(conversation) = state.active_conversation.as_mut() {
        conversation.turns.truncate(1);
        conversation.messages.truncate(1);
        conversation.requests.clear();
        conversation.turns[0].reply = "failed".to_owned();
        conversation.turns[0].state = json!({
            "_tag": "Failed",
            "startedAt": "2026-12-08T21:20:06Z",
            "endedAt": "2026-12-08T21:20:14Z",
            "failure": {
                "_tag": "TurnError",
                "message": format!(
                    "Cannot mount the supervisor conversation filesystem: fuse2fs exited with 0: /home/usine/factory/.usine/supervisor/disks/{}.ext4: Writing to the journal is not supported.\nfusermount3: mount failed: Operation not permitted",
                    "c0cc57b9704af56f".repeat(5)
                )
            }
        });
    }
    state.conversation_events.clear();
}
