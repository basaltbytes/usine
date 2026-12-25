use std::path::PathBuf;

use rune::{Env, Runtime};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{
    AgentBrain, AgentSessionView, AttachmentUpload, AttemptOutcomeView, AttemptView, BrainSpec,
    BrandMark, Can, ConfigurationCapabilitiesView, ConversationStatusView, CostView, Effort,
    FailureView, HarnessPresentationView, HarnessReport, MarkDarkVariant, MarkDrawing, MarkFill,
    MarkPath, PlaceChoice, RunDetailView, RunDurationView, RunPoolUsageView, RunUsageView, RunView,
    SessionUsageView, TranscriptEventView, Uploads,
};
use usine_rune_core::commands::{AppCommand, ConversationCreateOrigin, RunActionKind};

use crate::commands::ids;
use crate::state::{AppState, Route, RunDrawerTab, RunState, scenes};
use crate::ui::scenes::computers::{claude, on_remote, without_supervisor};
use crate::ui::tests::run;
use crate::ui::view;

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

fn click(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt
        .find(key)
        .unwrap_or_else(|| panic!("expected element `{key}` to be visible"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
}

fn sample_detail(id: &str, state_name: &str) -> RunDetailView {
    let brain = AgentBrain {
        harness: "default".to_owned(),
        model: "primary-model".to_owned(),
        effort: "medium".to_owned(),
    };
    let outcome = match state_name {
        "Failed" => Some(AttemptOutcomeView::Failed {
            failure: FailureView::AgentFailure {
                message: "Build check failed on unit tests".to_owned(),
            },
            report: Some("Fixed 2 of 3 modules before error.".to_owned()),
            outcome: None,
        }),
        "Succeeded" => Some(AttemptOutcomeView::Succeeded {
            outcome: Some("ready-to-merge".to_owned()),
        }),
        _ => None,
    };
    RunDetailView {
        run: RunView {
            id: id.to_owned(),
            item_key: "acme/core#142".to_owned(),
            item: None,
            issues: Vec::new(),
            loop_name: "core/implement".to_owned(),
            repository: "acme/core".to_owned(),
            agent: "coding-agent".to_owned(),
            agent_brain: brain.clone(),
            state: usine_rune_core::api::types::RunStateView::from(state_name),
            ci_wait: None,
            handoff: None,
            upgrade_wait: None,
            provider_retry: None,
            machine_wait: None,
            loop_paused: false,
            opened_at: "2026-12-08T21:30:00Z".to_owned(),
            closed_at: (state_name != "Running").then(|| "2026-12-08T21:40:00Z".to_owned()),
            task: "Implement floating run drawer and verify tests.".to_owned(),
            attempts: vec![AttemptView {
                id: format!("att-{id}-1"),
                number: 1,
                worker: "local-worker".to_owned(),
                worker_access: None,
                brain: brain.clone(),
                task: "Implement floating run drawer and verify tests.".to_owned(),
                agent: "coding-agent".to_owned(),
                operator_intervened: false,
                started_at: "2026-12-08T21:30:05Z".to_owned(),
                outcome,
                ended_at: (state_name != "Running").then(|| "2026-12-08T21:40:00Z".to_owned()),
                salvage: None,
                start: None,
                reattached_at: None,
                out_of_memory: None,
            }],
            approval: None,
            approval_reason: None,
            run_again: None,
            result_message: (state_name == "Succeeded")
                .then(|| "[usine:outcome ready-to-merge]\nAll checks green.".to_owned()),
            pull_request_url: None,
            failure_unresolved: state_name == "Failed",
            can: usine_rune_core::api::types::RunCan {
                approve: if state_name == "Waiting" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                retry: if state_name == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                edit_and_retry: if state_name == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                resolve_failure: if state_name == "Failed" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                cancel: if state_name == "Running" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                run_again: if state_name == "Succeeded" {
                    usine_rune_core::api::types::Can::allowed()
                } else {
                    usine_rune_core::api::types::Can::denied()
                },
                ..usine_rune_core::api::types::RunCan::default()
            },
            pickable_outcomes: None,
            incomplete_workflow_run_ids: None,
        },
        agent_definition_changed: false,
        event_dedup_key: format!("dedup-{id}"),
        event_payload: json!({
            "number": 142,
            "title": "Stream SSE delta updates directly into active transcript",
            "url": "https://github.com/acme/core/issues/142",
            "state": "OPEN",
            "author": { "login": "operator" },
            "labels": { "nodes": [{ "name": "ready" }] },
            "body": "Ensure incremental updates work."
        }),
        transcript: vec![
            TranscriptEventView {
                sequence: 1,
                attempt_id: format!("att-{id}-1"),
                received_at: "2026-12-08T21:31:00Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "TextOutput",
                        "session": {
                            "_tag": "ChildSession",
                            "id": "sess-1",
                            "parentId": "parent-1",
                            "agent": "coding-agent",
                            "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                        },
                        "text": "Working on transcript delta updates."
                    }
                }),
            },
            TranscriptEventView {
                sequence: 2,
                attempt_id: format!("att-{id}-1"),
                received_at: "2026-12-08T21:31:05Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "ToolStarted",
                        "callId": "call-read-1",
                        "tool": "read",
                        "input": { "path": "src/main.rs" },
                        "session": {
                            "_tag": "ChildSession",
                            "id": "sess-1",
                            "parentId": "parent-1",
                            "agent": "coding-agent",
                            "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                        }
                    }
                }),
            },
            TranscriptEventView {
                sequence: 3,
                attempt_id: format!("att-{id}-1"),
                received_at: "2026-12-08T21:31:07Z".to_owned(),
                direction: "outbound".to_owned(),
                target: None,
                operator: None,
                payload: json!({
                    "_tag": "SessionEvent",
                    "event": {
                        "_tag": "ToolFinished",
                        "callId": "call-read-1",
                        "tool": "read",
                        "isError": false,
                        "output": "fn main() {}",
                        "session": {
                            "_tag": "ChildSession",
                            "id": "sess-1",
                            "parentId": "parent-1",
                            "agent": "coding-agent",
                            "brain": { "harness": "default", "model": "primary-model", "effort": "medium" }
                        }
                    }
                }),
            },
        ],
        session_state: Vec::new(),
        earlier_transcript: Vec::new(),
        worker: Some("local-worker".to_owned()),
        settled_item_state: None,
        duration: RunDurationView {
            ended_millis: 120_000,
            running_since: None,
            unmeasured: 0,
        },
        usage: RunUsageView {
            tokens: 18_400,
            pools: vec![RunPoolUsageView {
                pool: "default".to_owned(),
                label: "Default pool".to_owned(),
                tokens: 18_400,
                cost: Some(CostView {
                    usd: 0.24,
                    estimate: false,
                }),
            }],
            sessions: vec![SessionUsageView {
                attempt_id: format!("att-{id}-1"),
                session: AgentSessionView::ChildSession {
                    id: "sess-1".to_owned(),
                    parent_id: String::new(),
                    agent: "coding-agent".to_owned(),
                    brain,
                    pool: None,
                    endpoint: None,
                    gateway_credential: None,
                },
                pool: "default".to_owned(),
                tokens: 18_400,
                cost: Some(CostView {
                    usd: 0.24,
                    estimate: true,
                }),
            }],
        },
        unconfirmed_stop: None,
        machine: None,
        personal_token: None,
    }
}

fn setup_drawer_runtime(
    detail: RunDetailView,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-drawer-test"), Some(tx));
    let (_, setup_overview) = scenes()
        .iter()
        .find(|(name, _)| *name == "overview")
        .expect("overview scene");
    setup_overview(&mut state);
    state.agents = vec!["coding-agent".to_owned(), "reviewer-agent".to_owned()];
    state.capabilities = ConfigurationCapabilitiesView {
        harnesses: vec!["default".to_owned()],
        harness_details: vec![HarnessPresentationView {
            id: "default".to_owned(),
            label: "Harness One".to_owned(),
            mark: Some(BrandMark {
                light: MarkDrawing {
                    view_box: [0.0, 0.0, 16.0, 16.0],
                    paths: vec![MarkPath {
                        d: "M2 2 H14 V14 H2 Z".to_owned(),
                        fill: MarkFill::Color("#cba6f7".to_owned()),
                        opacity: 1.0,
                        fill_rule: "nonzero".to_owned(),
                    }],
                },
                dark: MarkDarkVariant::Mode("light".to_owned()),
            }),
            handoff: None,
            own_tools: None,
        }],
        supervisor_harnesses: Vec::new(),
        efforts: Vec::new(),
        pools: Vec::new(),
        form_kinds: Vec::new(),
        streams: Vec::new(),
        worker_kinds: Vec::new(),
        keyed_providers: Vec::new(),
    };

    let rid = detail.run.id.clone();
    run(&mut state, ids::RUN_OPEN.on(rid.as_str()));
    state.active_run = Some(RunState::from_detail(detail));
    while rx.try_recv().is_ok() {}

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);
    (rt, rx)
}

#[test]
fn drawer_opens_switches_expands_and_closes() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-1", "Running"));
    assert!(rt.find("run-drawer").is_some(), "RunDrawer should mount");
    assert!(
        rt.find("nav-overview").is_some(),
        "underlying page should stay visible beside non-modal drawer"
    );

    // Switch to another run without leaving overview
    run(&mut rt.state, ids::RUN_OPEN.on("run-2"));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.run_id.as_str()),
        Some("run-2")
    );
    let cmd = rx.try_recv().expect("OpenRun dispatched on switch");
    assert!(matches!(cmd, AppCommand::OpenRun { ref run_id, .. } if run_id == "run-2"));

    // Close drawer via close button
    click(&mut rt, "run-drawer-close");
    assert!(rt.state.run_drawer.is_none());
    let close_cmd = rx.try_recv().expect("CloseRun dispatched on close");
    assert!(matches!(close_cmd, AppCommand::CloseRun));

    // Re-open and expand into full-page RunDetail
    run(&mut rt.state, ids::RUN_OPEN.on("run-1"));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    while rx.try_recv().is_ok() {}
    click(&mut rt, "run-drawer-expand");
    assert!(rt.state.run_drawer.is_none());
    assert_eq!(
        rt.state.route,
        Route::RunDetail {
            project: Some("core".to_owned()),
            run_id: "run-1".to_owned()
        }
    );
}

#[test]
fn drawer_warns_that_read_access_relies_on_the_hook_for_a_personal_token() {
    let mut detail = sample_detail("run-token", "Running");
    detail.personal_token = Some(usine_rune_core::api::types::PersonalTokenNotice {
        login: "alice".into(),
        permissions: "read".into(),
    });
    let (rt, _rx) = setup_drawer_runtime(detail);
    let texts = collect_text(&rt);
    assert!(texts.iter().any(|t| t == "Running, attempt 1"));
    assert!(texts.iter().any(|t| t == "Personal token @alice · read"));
    assert!(texts.iter().any(|t| t == "Attempts use alice's GitHub token: access to every repository alice can access, no expiry"));
    assert!(texts.iter().any(|t| t == "With permissions: read, only the pre-push hook stops pushes; nothing stops writes through the GitHub API"));
}

#[test]
fn drawer_switches_all_four_tabs_and_toggles_raw_trigger() {
    let (mut rt, _rx) = setup_drawer_runtime(sample_detail("run-1", "Succeeded"));
    let initial_text = collect_text(&rt);
    assert!(
        initial_text.iter().any(|t| t.contains("Ready to merge")),
        "verdict should render sentence-cased named outcome"
    );
    assert!(
        initial_text.iter().any(|t| t.contains("All checks green")),
        "Result tab should render cleaned result message"
    );

    click(&mut rt, "run-drawer-tabs/segment1");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.tab),
        Some(RunDrawerTab::Transcript)
    );
    assert!(
        collect_text(&rt)
            .iter()
            .any(|t| t.contains("Working on transcript delta updates")),
        "Transcript tab should render transcript stream"
    );

    click(&mut rt, "run-drawer-tabs/segment2");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.tab),
        Some(RunDrawerTab::Prompt)
    );
    assert!(
        collect_text(&rt)
            .iter()
            .any(|t| t.contains("Implement floating run drawer")),
        "Prompt tab should render run.task"
    );

    click(&mut rt, "run-drawer-tabs/segment3");
    assert_eq!(
        rt.state.run_drawer.as_ref().map(|d| d.tab),
        Some(RunDrawerTab::Trigger)
    );
    assert!(
        collect_text(&rt)
            .iter()
            .any(|t| t.contains("core/implement matched")),
        "Trigger tab should render decoded GitHub item snapshot"
    );
    assert!(rt.find("run-trigger-raw-payload").is_none());

    click(&mut rt, "run-trigger-raw-toggle");
    assert!(
        rt.find("run-trigger-raw-payload").is_some(),
        "Raw details should expand on toggle"
    );
    assert!(collect_text(&rt).iter().any(|t| t.contains("dedup-run-1")));
}

#[test]
fn drawer_opens_and_submits_edit_and_retry_and_usage_popover() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-fail", "Failed"));

    // Open UsageFact popover
    click(&mut rt, "run-drawer-usage-trigger");
    assert!(rt.state.run_drawer.as_ref().is_some_and(|d| d.usage_open));
    let usage_texts = collect_text(&rt);
    assert!(usage_texts.iter().any(|t| t == "Tokens per pool"));
    assert!(usage_texts.iter().any(|t| t == "Tokens per session"));
    assert!(usage_texts.iter().any(|t| t.contains("Default pool")));
    assert!(
        usage_texts
            .iter()
            .any(|t| t.contains("harness or estimated API prices"))
    );

    // Close UsageFact before interacting with actions
    rt.state.run_drawer.as_mut().unwrap().usage_open = false;
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    // Open Edit and retry form
    click(&mut rt, "run-drawer-action-edit-retry");
    assert!(rt.find("run-drawer-edit-form").is_some());

    // Edit task and switch agent, then submit
    {
        let form = rt
            .state
            .run_drawer
            .as_mut()
            .unwrap()
            .editing
            .as_mut()
            .unwrap();
        form.task_edit = rune::TextEdit::new("Updated retry prompt");
        form.agent = "reviewer-agent".to_owned();
    }
    rt.invalidate();
    rt.frame(1.0 / 60.0);

    click(&mut rt, "run-drawer-edit-submit");
    let cmd = rx.try_recv().expect("EditAndRetry command dispatched");
    assert!(matches!(
        cmd,
        AppCommand::RunAction {
            ref run_id,
            action: RunActionKind::EditAndRetry { ref task, ref agent }
        } if run_id == "run-fail" && task == "Updated retry prompt" && agent == "reviewer-agent"
    ));
}

#[test]
fn drawer_steer_hides_without_conversations_and_sends_anchored_conversation_when_ready() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));

    // Initially conversation_status is None -> shows_conversations() is false -> Steer hidden.
    assert!(!rt.state.shows_conversations());
    assert!(
        rt.find("run-drawer-steer-footer").is_none(),
        "Steer composer must stay hidden when !shows_conversations()"
    );

    // Supervisor ready with a refusal -> still hidden.
    rt.state.conversation_status = Some(ConversationStatusView {
        state: "ready".to_owned(),
        reason: None,
        placement: Some("container".to_owned()),
        tools: Some("read-only".to_owned()),
        refusal: Some("Read-only member".to_owned()),
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("run-drawer-steer-footer").is_none(),
        "Steer composer must hide when supervisor reports a refusal"
    );

    // Clear refusal -> Steer appears.
    rt.state.conversation_status.as_mut().unwrap().refusal = None;
    rt.state.run_drawer.as_mut().unwrap().steer_input =
        rune::TextEdit::new("Why did the test step stall?");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("run-drawer-steer-footer").is_some(),
        "Steer composer should appear when supervisor is ready"
    );

    // The footer is the drawer's only filled child. It must lay out inside the drawer's 1 pt
    // border, or its fill paints over the border on the left, right and bottom.
    let rect_of = |key: &str| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key))
            .map(|e| e.rect)
            .unwrap_or_else(|| panic!("element `{key}`"))
    };
    let card = rect_of("run-drawer");
    let footer = rect_of("run-drawer-steer-footer");
    assert!(footer[0] >= card[0] + 1.0, "footer covers the left border");
    assert!(
        footer[0] + footer[2] <= card[0] + card[2] - 1.0,
        "footer covers the right border"
    );
    assert!(
        footer[1] + footer[3] <= card[1] + card[3] - 1.0,
        "footer covers the bottom border"
    );

    assert!(collect_text(&rt).iter().any(|t| t == "New line"));
    assert!(rt.find("attach-files").is_some());
    let at = rt.find("run-drawer-steer-input").unwrap();
    rt.drop_files(vec![PathBuf::from("/tmp/trace.txt")], Some(at));
    rt.frame(1.0 / 60.0);
    let AppCommand::ReadAttachments { request, .. } = rx.try_recv().unwrap() else {
        panic!("expected dropped trace file")
    };
    rt.update(|s, tx| {
        s.apply_backend_event(
            usine_rune_core::commands::BackendEvent::AttachmentsRead {
                request,
                result: Uploads::new(vec![AttachmentUpload {
                    name: "trace.txt".into(),
                    media_type: "text/plain".into(),
                    data: b"trace".to_vec().into(),
                }])
                .map_err(str::to_owned),
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
    assert!(rt.find("remove-file-0").is_some());
    click(&mut rt, "run-drawer-steer-send");
    let cmd = rx
        .try_recv()
        .expect("CreateConversation dispatched from Steer");
    assert!(
        matches!(
            cmd,
            AppCommand::CreateConversation {
                project: Some(ref proj),
                title: Some(ref title),
                anchor: Some(ref anchor),
                ref body,
                origin: ConversationCreateOrigin::RunDrawer,
                ref uploads,
                place: _,
            } if proj == "core"
                && uploads[0].name == "trace.txt"
                && title == "core/implement run on #142"
                && anchor.kind == "run"
                && anchor.reference == "run-steer"
                && body.contains("About the core/implement run run-steer on acme/core:")
                && body.contains("Why did the test step stall?")
        ),
        "Steer must send anchored project CreateConversation with preamble + draft"
    );
}

/// Catches a message from a run that goes to an instance without a supervisor, or that a member
/// can't send, although their computer takes it.
#[test]
fn a_message_from_a_run_goes_to_the_only_place_that_runs_it() {
    let mounted = |enabled: bool, reports: Vec<HarnessReport>| {
        let (mut rt, rx) = setup_drawer_runtime(sample_detail("run-steer", "Running"));
        on_remote(&mut rt.state, enabled, reports);
        rt.state
            .computers
            .listed
            .retain(|computer| computer.id != "studio");
        without_supervisor(&mut rt.state);
        rt.state.run_drawer.as_mut().expect("a drawer").steer_input = rune::TextEdit::new("Why?");
        rt.invalidate();
        rt.frame(1.0 / 60.0);
        (rt, rx)
    };
    let (mut rt, mut rx) = mounted(true, vec![claude()]);
    click(&mut rt, "run-drawer-steer-send");
    let place = std::iter::from_fn(|| rx.try_recv().ok()).find_map(|command| match command {
        AppCommand::CreateConversation { place, .. } => Some(place),
        _ => None,
    });
    let laptop = PlaceChoice::Computer {
        computer: "laptop".to_owned(),
        brain: BrainSpec {
            harness: "claude".to_owned(),
            model: "claude-opus-5-6".to_owned(),
            effort: Effort::Medium,
        },
    };
    assert_eq!(place, Some(Some(laptop)));

    let (rt, _rx) = mounted(false, Vec::new());
    assert!(rt.find("run-drawer-steer-footer").is_none(), "no place");
}

#[test]
fn drawer_cancel_requires_inline_confirmation() {
    let (mut rt, mut rx) = setup_drawer_runtime(sample_detail("run-cancel", "Running"));
    click(&mut rt, "run-drawer-action-cancel");
    assert!(
        rx.try_recv().is_err(),
        "Cancel run must require confirmation"
    );
    assert!(rt.find("run-drawer-confirm-cancel").is_some());
    assert!(rt.find("run-drawer-keep-running").is_some());

    click(&mut rt, "run-drawer-keep-running");
    assert!(rt.find("run-drawer-confirm-cancel").is_none());
    assert!(rx.try_recv().is_err());

    click(&mut rt, "run-drawer-action-cancel");
    click(&mut rt, "run-drawer-confirm-cancel");
    let cmd = rx.try_recv().expect("Confirm cancel dispatches Cancel");
    assert!(matches!(
        cmd,
        AppCommand::RunAction {
            ref run_id,
            action: RunActionKind::Cancel
        } if run_id == "run-cancel"
    ));
}

#[test]
fn drawer_unavailable_agent_guard_blocks_submit_and_task_heading_navigates() {
    let mut detail = sample_detail("run-unavail", "Failed");
    detail.run.agent = "retired-agent".to_owned();
    let (mut rt, mut rx) = setup_drawer_runtime(detail);

    // Open Edit and retry with a retired agent not present in state.agents
    click(&mut rt, "run-drawer-action-edit-retry");
    assert!(rt.find("run-drawer-edit-form").is_some());
    let texts = collect_text(&rt);
    assert!(
        texts.iter().any(|t| t.contains("not in the agent roster")),
        "Unavailable-agent guard must warn when run.agent is missing from state.agents"
    );

    // Clicking disabled submit must not dispatch any command
    click(&mut rt, "run-drawer-edit-submit");
    assert!(
        rx.try_recv().is_err(),
        "Unavailable agent must prevent submitting EditAndRetry"
    );

    // Clicking Task heading closes drawer and navigates to TaskDetail
    click(&mut rt, "run-drawer-task-link");
    assert!(rt.state.run_drawer.is_none());
    assert_eq!(
        rt.state.route,
        Route::TaskDetail {
            project: "core".to_owned(),
            repository: "acme/core".to_owned(),
            number: 142
        }
    );
}

#[test]
fn retry_with_current_agent_requires_a_changed_definition_and_permission() {
    use crate::ui::run::parts::{PlannedAction, action_plan};

    let offers_retry = |detail: &RunDetailView| {
        let plan = action_plan(detail);
        plan.primary
            .into_iter()
            .chain(plan.secondary)
            .chain(plan.more)
            .any(|action| action == PlannedAction::RetryCurrentAgent)
    };
    let shows_retry_note = |detail: &RunDetailView| {
        let (rt, _rx) = setup_drawer_runtime(detail.clone());
        collect_text(&rt)
            .iter()
            .any(|text| text.contains("from the saved agent definition"))
    };
    let mut detail = sample_detail("r-retry", "Failed");
    detail.run.can.retry = Can::denied();
    detail.run.can.edit_and_retry = Can::denied();
    detail.run.can.retry_with_current_agent = Can::allowed();
    assert!(!offers_retry(&detail));
    assert!(!shows_retry_note(&detail));

    detail.agent_definition_changed = true;
    assert!(offers_retry(&detail));
    assert!(shows_retry_note(&detail));

    detail.run.can.retry_with_current_agent = Can::denied();
    assert!(!offers_retry(&detail));
    assert!(!shows_retry_note(&detail));
}

#[test]
fn action_plan_matches_web_prominence_and_ordering_rules() {
    use crate::ui::run::parts::{PlannedAction, action_plan};

    // 1. Approval waiting: Approve primary, Cancel in overflow.
    let mut approval = sample_detail("r-app", "Waiting");
    approval.run.can.approve = usine_rune_core::api::types::Can::allowed();
    approval.run.can.cancel = usine_rune_core::api::types::Can::allowed();
    let p1 = action_plan(&approval);
    assert_eq!(p1.primary, Some(PlannedAction::Approve));
    assert_eq!(p1.secondary, None);
    assert_eq!(p1.more, vec![PlannedAction::Cancel]);

    // 2. Question failure: Mark answered primary, Edit and retry secondary, Retry in overflow.
    let mut question = sample_detail("r-q", "Failed");
    question.run.attempts[0].outcome = Some(AttemptOutcomeView::Failed {
        failure: FailureView::QuestionFailure {
            question: "Continue?".to_owned(),
            message: String::new(),
        },
        report: None,
        outcome: None,
    });
    let p2 = action_plan(&question);
    assert_eq!(
        p2.primary,
        Some(PlannedAction::Resolve {
            attempt_id: "att-r-q-1".to_owned(),
            question: true
        })
    );
    assert_eq!(
        p2.primary.as_ref().map(PlannedAction::label),
        Some("Mark answered")
    );
    assert_eq!(p2.secondary, Some(PlannedAction::EditRetry));
    assert_eq!(p2.more, vec![PlannedAction::Retry]);

    // 3. Agent definition changed on failure: RetryCurrentAgent primary.
    let mut changed = sample_detail("r-chg", "Failed");
    changed.run.can.retry_with_current_agent = Can::allowed();
    changed.agent_definition_changed = true;
    let p3 = action_plan(&changed);
    assert_eq!(p3.primary, Some(PlannedAction::RetryCurrentAgent));
    assert_eq!(p3.secondary, Some(PlannedAction::EditRetry));
    assert_eq!(
        p3.more,
        vec![
            PlannedAction::Retry,
            PlannedAction::Resolve {
                attempt_id: "att-r-chg-1".to_owned(),
                question: false
            }
        ]
    );

    // 4. Succeeded: RunAgain secondary, EditRunAgain in overflow.
    let succeeded = sample_detail("r-ok", "Succeeded");
    let p4 = action_plan(&succeeded);
    assert_eq!(p4.primary, None);
    assert_eq!(p4.secondary, Some(PlannedAction::RunAgain));
    assert_eq!(p4.more, vec![PlannedAction::EditRunAgain]);
}

#[test]
fn drawer_burst_disclosure_persists_across_tabs_and_expand_to_workspace() {
    let (mut rt, _rx) = setup_drawer_runtime(sample_detail("run-persist", "Running"));
    let tool_key = serde_json::to_string(&("att-run-persist-1", "sess-1", "call-read-1")).unwrap();
    let burst_key = format!("burst:{tool_key}");
    let burst_toggle = format!("burst-toggle-{burst_key}");
    let tool_toggle = format!("tool-toggle-{tool_key}");

    // Drawer transcript must not show outline, error controls, or session composer
    click(&mut rt, "run-drawer-tabs/segment1");
    assert!(rt.find("run-outline").is_none());
    assert!(rt.find("outline-error-controls").is_none());
    assert!(rt.find("session-composer").is_none());

    // Expand burst inside RunDrawer
    click(&mut rt, &burst_toggle);
    assert!(
        rt.find(&tool_toggle).is_some(),
        "Tool row should appear after opening burst"
    );

    // Switch away to Prompt and back to Transcript -> disclosure persists
    click(&mut rt, "run-drawer-tabs/segment2");
    click(&mut rt, "run-drawer-tabs/segment1");
    assert!(
        rt.find(&tool_toggle).is_some(),
        "Burst disclosure must persist across drawer tab switches"
    );

    // Expand drawer into full-page RunWorkspace -> disclosure persists
    click(&mut rt, "run-drawer-expand");
    assert!(rt.state.run_drawer.is_none());
    assert!(
        rt.find("run-outline").is_some(),
        "RunWorkspace outline should mount"
    );
    assert!(
        rt.find(&tool_toggle).is_some(),
        "Burst disclosure must persist when expanding RunDrawer into RunWorkspace"
    );
}

#[test]
fn drawer_result_shows_the_pending_stop_instead_of_live_activity() {
    let mut detail = sample_detail("run-stopping", "Running");
    detail.unconfirmed_stop = Some(usine_rune_core::api::types::UnconfirmedStopView {
        run_id: detail.run.id.clone(),
        attempt_number: 1,
        worker: "local-worker".into(),
    });
    let (rt, _rx) = setup_drawer_runtime(detail);
    assert!(rt.elements().iter().any(|el| {
        el.path.contains("run-drawer-result-body")
            && el.text.as_deref() == Some("Waiting for attempt 1 to stop on local-worker")
    }));
    assert!(rt.find("run-live-summary").is_none());
}

#[test]
fn drawer_live_result_renders_current_activity_and_transcript_unread_pill() {
    let mut detail = sample_detail("run-drawer-live", "Running");
    detail.run.attempts[0].outcome = None;
    detail.run.attempts[0].ended_at = None;
    detail.duration.running_since = Some("2026-12-08T21:35:00Z".to_owned());

    let (mut rt, _rx) = setup_drawer_runtime(detail.clone());

    // Live Result tab renders the shared rich CurrentActivity card.
    assert!(
        rt.find("current-activity-att-run-drawer-live-1").is_some(),
        "RunDrawer Result tab for a live run must render shared current_activity_el"
    );

    // Switch to Transcript tab: starts at_bottom == true with zero unread.
    click(&mut rt, "run-drawer-tabs/segment1");
    let drawer = rt.state.run_drawer.as_ref().expect("drawer");
    assert!(drawer.at_bottom);
    assert_eq!(drawer.unread_count, 0);
    assert!(rt.find("drawer-transcript-new-updates").is_none());

    // Tail append while at_bottom == true -> zero false unread.
    let mut tail_pinned = detail.clone();
    tail_pinned.transcript = vec![TranscriptEventView {
        sequence: 10,
        attempt_id: "att-run-drawer-live-1".to_owned(),
        received_at: "2026-12-08T21:36:00Z".to_owned(),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload: json!({
            "_tag": "SessionEvent",
            "event": { "_tag": "TextOutput", "text": "Streaming while pinned in drawer." }
        }),
    }];
    let mut tx = rune::Tx::default();
    rt.state.apply_backend_event(
        usine_rune_core::commands::BackendEvent::RunLoaded {
            detail: tail_pinned,
            append_tail: true,
            prepend_earlier: false,
            earlier_attempt_id: None,
        },
        &mut tx,
    );
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let drawer = rt.state.run_drawer.as_ref().expect("drawer");
    assert_eq!(drawer.unread_count, 0);
    assert!(rt.find("drawer-transcript-new-updates").is_none());

    // Scrolled up with zero unread -> renders "Jump to latest".
    rt.state.run_drawer.as_mut().expect("drawer").at_bottom = false;
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    assert!(rt.find("drawer-transcript-new-updates").is_some());
    assert!(collect_text(&rt).iter().any(|t| t == "Jump to latest"));

    // Tail append of 2 events while scrolled up -> "2 new updates".
    let mut tail_away = detail;
    tail_away.transcript = vec![
        TranscriptEventView {
            sequence: 11,
            attempt_id: "att-run-drawer-live-1".to_owned(),
            received_at: "2026-12-08T21:36:10Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": { "_tag": "TextOutput", "text": "Drawer update one." }
            }),
        },
        TranscriptEventView {
            sequence: 12,
            attempt_id: "att-run-drawer-live-1".to_owned(),
            received_at: "2026-12-08T21:36:12Z".to_owned(),
            direction: "outbound".to_owned(),
            target: None,
            operator: None,
            payload: json!({
                "_tag": "SessionEvent",
                "event": { "_tag": "TextOutput", "text": "Drawer update two." }
            }),
        },
    ];
    rt.state.apply_backend_event(
        usine_rune_core::commands::BackendEvent::RunLoaded {
            detail: tail_away,
            append_tail: true,
            prepend_earlier: false,
            earlier_attempt_id: None,
        },
        &mut tx,
    );
    rt.invalidate();
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let drawer = rt.state.run_drawer.as_ref().expect("drawer");
    assert_eq!(drawer.unread_count, 2);
    assert!(collect_text(&rt).iter().any(|t| t == "2 new updates"));

    // Clicking the pill resets at_bottom = true, unread_count = 0, and hides the pill.
    let scroll_h_with_pill = rt
        .presented("run-drawer-transcript-scroll")
        .expect("drawer scroll rect with pill")
        .0[3];
    click(&mut rt, "drawer-transcript-new-updates");
    let drawer = rt.state.run_drawer.as_ref().expect("drawer");
    assert!(drawer.at_bottom);
    assert_eq!(drawer.unread_count, 0);
    assert!(rt.find("drawer-transcript-new-updates").is_none());
    let scroll_h_without_pill = rt
        .presented("run-drawer-transcript-scroll")
        .expect("drawer scroll rect without pill")
        .0[3];
    assert!(
        (scroll_h_with_pill - scroll_h_without_pill).abs() < 0.5,
        "drawer updates overlay pill must not resize scroll viewport ({scroll_h_with_pill} vs {scroll_h_without_pill})"
    );
}

#[test]
fn live_result_tab_latest_message_renders_framed_code_block_within_drawer_bounds() {
    let mut detail = sample_detail("run-code-frame", "Running");
    detail.transcript = vec![TranscriptEventView {
        sequence: 1,
        attempt_id: "att-run-code-frame-1".to_owned(),
        received_at: "2026-12-08T21:31:00Z".to_owned(),
        direction: "outbound".to_owned(),
        target: None,
        operator: None,
        payload: json!({
            "_tag": "SessionEvent",
            "event": {
                "_tag": "TextOutput",
                "session": { "_tag": "ParentSession", "id": "p1", "agent": "coding-agent" },
                "text": "Updated reducer:\n\n```rust\nmerged.dedup_by(|a, b| a.sequence == b.sequence && a.attempt_id == b.attempt_id);\n```"
            }
        }),
    }];

    let mut state = AppState::new(PathBuf::from("/tmp/usine-drawer-code"), None);
    state.server.phase = usine_rune_core::commands::ServerPhase::Ready;
    state.route = Route::Overview;
    run(&mut state, ids::RUN_OPEN.on("run-code-frame"));
    state.active_run = Some(RunState::from_detail(detail));

    let mut rt = Runtime::new(state, view, (1360.0, 860.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let drawer_rect = rt.presented("run-drawer").expect("run-drawer rect").0;
    let frame_rect = rt
        .presented("md-code-header-0")
        .expect("code frame header in RunDrawer Result tab")
        .0;
    assert!(
        rt.find("md-code-copy-0").is_some(),
        "code frame must expose Copy button"
    );
    assert!(
        collect_text(&rt).iter().any(|t| t == "rust"),
        "code frame header must display the fence language"
    );
    assert!(
        frame_rect[0] + frame_rect[2] <= drawer_rect[0] + drawer_rect[2] + 0.5,
        "code frame right edge ({}) must stay inside drawer right edge ({})",
        frame_rect[0] + frame_rect[2],
        drawer_rect[0] + drawer_rect[2]
    );
}
