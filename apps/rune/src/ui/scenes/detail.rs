//! Deterministic headless UI scenes (part 2): task detail, run detail, loops, conversations, setup.

mod conversations;
mod loops;
mod task;

use crate::state::{AppState, DisclosureState, Route, RunState};
use crate::ui::scenes::{RUNS_NOW_MS, demo_brain, ready_server, seed_ready_base};
use serde_json::json;
use usine_rune_core::api::types::{
    AgentSessionView, AttemptGitHubChangesView, AttemptOutcomeView, AttemptView, Can, CostView,
    EarlierTranscriptCursor, FactoryOverview, FailureView, GitHubChangeView, LabelView,
    ProviderAccepts, ProviderEntryView, ProviderStatusView, ProviderTargetView, RunCan,
    RunDetailView, RunDurationView, RunGitHubChangesView, RunPoolUsageView, RunStateView,
    RunUsageView, RunView, SetupStateView, TranscriptEventView,
};

pub(crate) use conversations::{
    scene_conversation_context_high, scene_conversation_context_low, scene_conversation_restarted,
    scene_conversation_turn_failed, scene_conversation_waiting_computer, scene_conversations,
};
pub(crate) use loops::{
    scene_loops, scene_loops_drawer, scene_loops_drawer_opened_issue, scene_loops_drawer_read_only,
    scene_loops_flow_opened_issue, scene_loops_flow_sources, scene_loops_label_edit,
    scene_loops_list, scene_loops_menu, scene_loops_plugin, scene_loops_plugin_only,
    scene_loops_read_only, scene_loops_source,
};
pub(crate) use task::{
    scene_task, scene_task_files, scene_task_palette, scene_task_results_loading,
    scene_task_walkthrough, scene_walkthrough_tables,
};

pub(crate) fn scene_run(state: &mut AppState) {
    seed_ready_base(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    state.route = Route::RunDetail {
        project: Some("core".to_owned()),
        run_id: "run-142".to_owned(),
    };

    let mut run_state = RunState::from_detail(sample_run_detail());
    run_state.selected_attempt = Some("att-142-2".to_owned());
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

pub(crate) fn sample_run_detail() -> RunDetailView {
    RunDetailView {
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
            reconnection: None,
            provider_retry: None,
            machine_wait: None,
            reconnecting: None,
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
                    reattached_line: None,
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
                    reattached_line: None,
                    out_of_memory: None,
                },
            ],
            approval: None,
            approval_decision: None,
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
                payload: json!({
                    "_tag": "Started",
                    "repositoryTrust": { "_tag": "Locked", "mode": "members", "reason": "fork" }
                }),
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
                        "tool": "edit",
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
                        "tool": "edit",
                        "isError": false,
                        "output": { "details": { "patch": "@@ -114,3 +114,5 @@\n-self.events = incoming;\n+self.events.extend(incoming);\n+self.events.dedup_by(|a, b| a.sequence == b.sequence);" } },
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
                cost: Some(CostView {
                    usd: 0.38,
                    estimate: false,
                }),
            }],
            sessions: Vec::new(),
        },
        unconfirmed_stop: None,
        machine: None,
    }
}

pub(crate) fn scene_run_tools(state: &mut AppState) {
    scene_run(state);
    if let Some(run) = &mut state.active_run {
        let edit = json!(["att-142-2", "sess-1", "call-edit"]).to_string();
        run.disclosures
            .insert(format!("burst:{edit}"), DisclosureState::Open);
        run.disclosures.insert(edit, DisclosureState::Raw);
    }
}

pub(crate) fn scene_run_drawer(state: &mut AppState) {
    scene_run(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
    state.run_drawer = Some(crate::state::RunDrawerState::new(
        "run-142".to_owned(),
        Some("core".to_owned()),
    ));
}

pub(crate) fn scene_notification_tray(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Board {
        project: "core".to_owned(),
    };
    state.notification_tray_open = true;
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
    state.set_tabs_aside();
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
