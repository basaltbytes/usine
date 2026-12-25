use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{FactoryOverview, NeedView};
use usine_rune_core::commands::AppCommand;

use super::{attention_section, need_accent_color, need_kind_label, resolve_need_copy};
use crate::state::AppState;
use crate::theme::UsineTheme;

fn collect_text(rt: &Runtime<AppState>) -> Vec<String> {
    let mut out = Vec::new();
    for el in rt.elements().into_iter().filter(|el| !el.exiting) {
        if let Some(t) = el.text {
            out.push(t);
        }
        if let Some(l) = el.label {
            out.push(l);
        }
    }
    out
}

#[test]
fn approval_disables_the_entry_until_failure_or_removes_it_on_success() {
    use usine_rune_core::commands::BackendEvent;

    for compact in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-approve"), Some(tx));
        let (_, setup) = crate::state::scenes()
            .iter()
            .find(|(name, _)| *name == "overview")
            .unwrap();
        setup(&mut state);
        state.notification_tray_open = compact;
        let mut rt = Runtime::new(
            state,
            |s, _| {
                let mut rows = col().w(800.0);
                for need in s.overview.as_ref().unwrap().needs_you() {
                    rows = rows.child(super::render_need_row(
                        need,
                        s,
                        s.notification_tray_open,
                        &s.theme,
                    ));
                }
                rows
            },
            (840.0, 720.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        let prefix = if compact { "tray-need" } else { "need" };
        let approve = format!("{prefix}-approve-need-approval-1");
        for error in [Some("Approval refused".to_owned()), None] {
            rt.click(&approve);
            assert!(matches!(
                rx.try_recv(),
                Ok(AppCommand::RunAction {
                    action: super::RunActionKind::Approve,
                    ..
                })
            ));
            assert!(collect_text(&rt).iter().any(|label| label == "Approving…"));
            for action in ["approve", "cancel-run", "open-run", "dismiss"] {
                rt.click(&format!("{prefix}-{action}-need-approval-1"));
            }
            assert!(rx.try_recv().is_err());
            assert!(
                rt.find(&format!("{prefix}-confirm-cancel-need-approval-1"))
                    .is_none()
            );
            let failed = error.is_some();
            rt.update(|s, tx| {
                s.apply_backend_event(
                    BackendEvent::RunActionFinished {
                        run_id: "run-142".into(),
                        label: "Approve run".into(),
                        error,
                    },
                    tx,
                )
            });
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.find(&approve).is_some(), failed);
            assert!(rt.find(&format!("{prefix}-retry-need-failure-1")).is_some());
        }
    }
}

fn failure_row() -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let state = AppState::new(Default::default(), Some(tx));
    let mut rt = Runtime::new(
        state,
        |s, _| {
            let need = NeedView::from_raw(json!({
                "_tag":"RunFailureNeed", "id":"failure", "runId":"run-9",
                "can":{"retry":{"allowed":true}, "dismissNeed":{"allowed":true}},
                "outcomePick":{"attemptId":"a","outcomes":["ship"]},
                "unfinishedCiAttemptId":"a",
                "notice":{"actions":[
                    {"_tag":"Operation", "label":"Pick outcome", "operation":"usine.pick_outcome",
                     "parameters":{"runId":"run-9","attemptId":"a","outcome":"ship"}}
                ]}
            }));
            super::render_need_row(&need, s, false, &s.theme)
        },
        (960.0, 480.0),
        Env::new(true, 1.0),
    );
    rt.frame(0.0);
    (rt, rx)
}

fn assert_disabled(rt: &Runtime<AppState>, label: &str) {
    assert!(
        rt.accessibility_tree()
            .nodes
            .iter()
            .any(|(_, node)| node.role() == rune::accesskit::Role::Button
                && node.label() == Some(label)
                && node.is_disabled()),
        "{label} should be disabled"
    );
}

#[test]
fn built_in_actions_disable_the_declared_pick_operation_on_the_failed_run() {
    use super::RunActionKind;

    for key in [
        "retry-failure",
        "pick-failure-0",
        "ci-failure",
        "dismiss-failure",
    ] {
        let (mut rt, mut rx) = failure_row();
        rt.click(&format!("need-{key}"));
        match rx.try_recv().expect("expected the built-in action") {
            AppCommand::RunAction { run_id, action } => {
                assert_eq!(run_id, "run-9");
                assert!(matches!(
                    (key, action),
                    ("retry-failure", RunActionKind::Retry)
                        | ("pick-failure-0", RunActionKind::PickOutcome { .. })
                        | ("ci-failure", RunActionKind::ApplyCiLabels { .. })
                ));
            }
            AppCommand::DismissNeed { id, .. } if key == "dismiss-failure" => {
                assert_eq!(id, "failure")
            }
            other => panic!("unexpected command for {key}: {other:?}"),
        }
        assert_disabled(&rt, "Pick outcome");
        rt.click("need-notice-action-failure-0");
        assert!(rx.try_recv().is_err());
    }
}

#[test]
fn declared_pick_disables_retry_and_other_actions_on_the_failed_run() {
    let (mut rt, mut rx) = failure_row();
    rt.click("need-notice-action-failure-0");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation {operation, ..})
        if operation == "usine.pick_outcome")
    );
    for label in ["Retry", "Pick: ship", "Apply CI labels", "Dismiss"] {
        assert_disabled(&rt, label);
    }
    rt.click("need-retry-failure");
    assert!(rx.try_recv().is_err());
}

#[test]
fn refused_approval_and_budget_reset_show_the_reason_and_send_no_write() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let state = AppState::new(PathBuf::from("/tmp/usine-refused"), Some(tx));
    let mut rt = Runtime::new(
        state,
        |s, _| {
            let refused = json!({"allowed":false,"reason":{"message":"Requires approval rights"}});
            let approval = NeedView::from_raw(json!({
                "_tag":"ApprovalNeed", "id":"a", "runId":"r", "can":{"approve":refused},
                "notice":{"actions":[
                    {"_tag":"Operation","label":"Approve","operation":"usine.approve","can":refused},
                    {"_tag":"Operation","label":"Deploy","operation":"acme.deploy"}
                ]}
            }));
            let route_denied = NeedView::from_raw(json!({
                "_tag":"ApprovalNeed", "id":"route", "runId":"r2", "can":{"approve":{"allowed":true}},
                "notice":{"actions":[
                    {"_tag":"Operation","label":"Approve","operation":"usine.approve",
                     "can":{"allowed":false,"reason":{"message":"Route unavailable"}}}
                ]}
            }));
            let budget = NeedView::from_raw(json!({
                "_tag":"CycleBudgetNeed", "id":"b", "ask":{"id":"ask"},
                "can":{"resetCycleBudget":{"allowed":false,"reason":{"message":"Reset refused"}}}
            }));
            col()
                .w(800.0)
                .child(super::render_need_row(&approval, s, false, &s.theme))
                .child(super::render_need_row(&budget, s, true, &s.theme))
                .child(super::render_need_row(&route_denied, s, true, &s.theme))
        },
        (840.0, 620.0),
        Env::new(true, 1.0),
    );
    rt.frame(0.0);
    let tree = rt.accessibility_json().to_string();
    assert!(tree.contains("Requires approval rights"));
    assert!(tree.contains("Reset refused"));
    assert!(tree.contains("Route unavailable"));
    assert_eq!(
        rt.accessibility_tree()
            .nodes
            .iter()
            .filter(|(_, node)| node.role() == rune::accesskit::Role::Button
                && node.label() == Some("Approve"))
            .count(),
        2
    );
    assert!(collect_text(&rt).iter().any(|label| label == "Deploy"));
    rt.click("need-approve-a");
    rt.click("tray-need-reset-budget-b");
    rt.click("tray-need-approve-route");
    assert!(rx.try_recv().is_err());
}

#[test]
fn budget_reset_keeps_the_stall_on_failure_and_removes_it_on_success() {
    use usine_rune_core::commands::{AttentionTarget, BackendEvent};
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-reset"), Some(tx));
    let (_, setup) = crate::state::scenes()
        .iter()
        .find(|(name, _)| *name == "overview")
        .unwrap();
    setup(&mut state);
    let mut rt = Runtime::new(
        state,
        |s, _| attention_section(s, s.overview.as_ref().unwrap().needs_you(), &[], &s.theme),
        (1024.0, 860.0),
        Env::new(true, 1.0),
    );
    rt.frame(0.0);
    let reset = "need-reset-budget-need-budget-1";
    for success in [false, true] {
        rt.click(reset);
        let AppCommand::ResetCycleBudget { ask_id } = rx.try_recv().unwrap() else {
            panic!("expected a budget reset");
        };
        assert!(collect_text(&rt).iter().any(|label| label == "Resetting…"));
        rt.update(|s, tx| {
            s.apply_backend_event(
                BackendEvent::AttentionActionFinished {
                    target: AttentionTarget::CycleBudget(ask_id),
                    error: (!success).then(|| "Refused".to_owned()),
                },
                tx,
            );
            if !success {
                s.apply_backend_event(
                    BackendEvent::ActionFinished {
                        label: "Reset cycle budget".into(),
                        error: Some("Refused".into()),
                    },
                    tx,
                );
            }
        });
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.find(reset).is_none(), success);
        assert_eq!(rt.state.desk.not_moving.is_empty(), success);
        if !success {
            assert!(
                rt.state
                    .toast_stack
                    .entries()
                    .iter()
                    .any(|toast| toast.options.is_error && toast.options.title.contains("Refused"))
            );
        }
    }
}

#[test]
fn overview_and_tray_target_the_waiting_session_and_pending_thread() {
    use usine_rune_core::api::types::InterventionTarget;
    use usine_rune_core::commands::InterveneKind;

    for compact in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-wait"), Some(tx));
        state.notification_tray_open = compact;
        fn view(s: &AppState, _: &mut Cx<AppState>) -> El {
            let compact = s.notification_tray_open;
            let wait = NeedView::from_raw(json!({
                "_tag":"BackgroundWaitNeed", "id":"wait", "runId":"r", "attemptId":"a",
                "target":{"_tag":"Child","sessionId":"child"}, "can":{"intervene":{"allowed":true}}
            }));
            let permission = NeedView::from_raw(json!({
                "_tag":"PermissionRequestNeed", "id":"permission", "conversation":"thread",
                "summary":"Create issue", "target":"acme/web"
            }));
            col()
                .w(800.0)
                .child(super::render_need_row(&wait, s, compact, &s.theme))
                .child(super::render_need_row(&permission, s, compact, &s.theme))
        }
        let mut rt = Runtime::new(state, view, (840.0, 620.0), Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        let texts = collect_text(&rt);
        for label in [
            "Return the answer now",
            "Open conversation",
            "Create issue",
            "acme/web",
        ] {
            assert!(texts.iter().any(|text| text == label), "{label}: {texts:?}");
        }
        let prefix = if compact { "tray-need" } else { "need" };
        rt.click(&format!("{prefix}-return-answer-wait"));
        assert!(matches!(rx.try_recv(), Ok(AppCommand::Intervene {
            run_id, attempt_id, target: Some(InterventionTarget::Child { session_id }),
            action: InterveneKind::ReturnAnswer,
            review_request: None,
        }) if run_id == "r" && attempt_id == "a" && session_id == "child"));
        rt.click(&format!("{prefix}-open-conversation-permission"));
        assert!(!rt.state.notification_tray_open);
        assert!(rt.state.conversation_panel.open);
        assert!(
            std::iter::from_fn(|| rx.try_recv().ok())
                .any(|cmd| matches!(cmd, AppCommand::SelectConversation(id) if id == "thread"))
        );
    }
}

/// Catches a Dismiss button, disabled or not, on an entry that the server refuses to dismiss.
#[test]
fn a_permission_request_has_no_dismiss_and_a_failed_run_has_one() {
    for compact in [false, true] {
        let mut state = AppState::new(PathBuf::from("/tmp/usine-dismiss"), None);
        let (_, setup) = crate::state::scenes()
            .iter()
            .find(|(name, _)| *name == "need-permission")
            .unwrap();
        setup(&mut state);
        state.notification_tray_open = compact;
        let mut rt = Runtime::new(
            state,
            |s, _| {
                let mut rows = col().w(800.0);
                for need in s.overview.as_ref().unwrap().needs_you() {
                    rows = rows.child(super::render_need_row(
                        need,
                        s,
                        s.notification_tray_open,
                        &s.theme,
                    ));
                }
                rows
            },
            (840.0, 720.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        let prefix = if compact { "tray-need" } else { "need" };
        assert!(
            rt.find(&format!("{prefix}-open-conversation-permission"))
                .is_some()
        );
        assert!(rt.find(&format!("{prefix}-dismiss-permission")).is_none());
        assert!(
            rt.find(&format!("{prefix}-dismiss-need-failure-1"))
                .is_some()
        );
    }
}

#[test]
fn need_kind_labels_and_accent_colors_match_effect_and_source_needs() {
    assert_eq!(need_kind_label("EffectFailureNeed"), "Effect failed");
    assert_eq!(
        need_kind_label("EffectExpansionFailureNeed"),
        "Loop effects skipped"
    );
    assert_eq!(need_kind_label("SourceFailureNeed"), "Source failed");

    let theme = UsineTheme::mocha();
    let effect_need = NeedView::from_raw(json!({
        "_tag": "EffectFailureNeed",
        "id": "effect-failure:1"
    }));
    let expansion_need = NeedView::from_raw(json!({
        "_tag": "EffectExpansionFailureNeed",
        "id": "effect-expansion:1"
    }));
    assert_eq!(
        need_accent_color(&effect_need, &theme),
        theme.colors.run_failed
    );
    assert_eq!(
        need_accent_color(&expansion_need, &theme),
        theme.colors.run_failed
    );
}

#[test]
fn resolve_need_copy_preserves_run_effect_failures_without_duplicating_notice() {
    let state = AppState::new(PathBuf::from("/tmp/usine-needs-copy-test"), None);

    let with_failure = NeedView::from_raw(json!({
        "_tag": "RunFailureNeed",
        "id": "run-fail:20",
        "repository": "acme/repo",
        "runId": "run-20",
        "loop": "main/ship",
        "failure": { "_tag": "AgentFailure", "message": "Step failed" },
        "effectFailures": [
            {
                "effect": "fixture.guard",
                "moment": "start",
                "outcome": null,
                "message": "Guard refused start"
            },
            {
                "effect": "alerts.post",
                "moment": "tool",
                "outcome": null,
                "message": "Channel not found"
            }
        ]
    }));
    let (_, detail) = resolve_need_copy(&with_failure, &state);
    assert!(detail.contains("Step failed"), "got: {detail}");
    assert!(
        detail.contains("fixture.guard: Guard refused start"),
        "inline effect refusal must appear in RunFailureNeed copy; got: {detail}"
    );
    assert!(
        detail.contains("alerts.post: Channel not found"),
        "all effect failures must appear in RunFailureNeed copy; got: {detail}"
    );

    let notice_already_has_it = NeedView::from_raw(json!({
        "_tag": "RunFailureNeed",
        "id": "run-fail:21",
        "repository": "acme/repo",
        "runId": "run-21",
        "loop": "main/ship",
        "notice": {
            "code": "run.failed",
            "severity": "error",
            "title": "Run failed",
            "message": "Step failed. Effect fixture.guard failed: Guard refused start.",
            "actions": []
        },
        "effectFailures": [
            {
                "effect": "fixture.guard",
                "moment": "start",
                "outcome": null,
                "message": "Guard refused start"
            }
        ]
    }));
    let (_, dedup_detail) = resolve_need_copy(&notice_already_has_it, &state);
    assert_eq!(
        dedup_detail.matches("Guard refused start").count(),
        1,
        "must not duplicate effect failure already in notice; got: {dedup_detail}"
    );
}

#[test]
fn renders_effect_failure_send_again_expansion_failure_and_run_effect_failures() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-needs-render-test"), Some(tx));
    state.overview = Some(FactoryOverview::Ready {
        identities: Vec::new(),
        projects: Vec::new(),
        loops: Vec::new(),
        needs_you: vec![
            NeedView::from_raw(json!({
                "_tag": "EffectFailureNeed",
                "id": "effect-failure:17",
                "runId": "run-17",
                "repository": "acme/repo",
                "loop": "main/ship",
                "applicationId": 17,
                "state": "failed",
                "failure": {
                    "effect": "notify.webhook",
                    "moment": "succeeded",
                    "outcome": "shipped",
                    "message": "Webhook returned HTTP 500"
                },
                "retryable": true,
                "notice": {
                    "code": "usine.effect_failed",
                    "severity": "error",
                    "title": "Effect notify.webhook failed",
                    "message": "Webhook returned HTTP 500",
                    "actions": [
                        {
                            "_tag": "Operation",
                            "label": "Send again",
                            "operation": "usine.retry_effect",
                            "parameters": { "runId": "run-17", "applicationId": 17 },
                            "confirm": false,
                            "can": { "allowed": true }
                        }
                    ]
                },
                "can": {
                    "dismissNeed": { "allowed": true },
                    "retryEffect": { "allowed": true }
                }
            })),
            NeedView::from_raw(json!({
                "_tag": "EffectExpansionFailureNeed",
                "id": "effect-expansion:att-1:succeeded",
                "runId": "run-19",
                "attemptId": "att-1",
                "repository": "acme/repo",
                "loop": "main/ship",
                "moment": "succeeded",
                "message": "Unknown field item.missing"
            })),
            NeedView::from_raw(json!({
                "_tag": "RunFailureNeed",
                "id": "run-fail:20",
                "repository": "acme/repo",
                "runId": "run-20",
                "loop": "main/ship",
                "failure": { "_tag": "AgentFailure", "message": "Step failed" },
                "effectFailures": [
                    {
                        "effect": "fixture.guard",
                        "moment": "start",
                        "outcome": null,
                        "message": "Guard refused start"
                    }
                ]
            })),
        ],
        dismissed_needs: Vec::new(),
        web_pages: "essential".to_owned(),
    });

    fn test_view(s: &AppState, _cx: &mut Cx<AppState>) -> El {
        let needs = s
            .overview
            .as_ref()
            .map(FactoryOverview::needs_you)
            .unwrap_or(&[]);
        col()
            .w(920.0)
            .h(720.0)
            .padding(16.0)
            .child(attention_section(s, needs, &[], &s.theme))
    }

    let mut rt = Runtime::new(state, test_view, (940.0, 740.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt.settle_all();
    rt.frame(1.0 / 60.0);

    let texts = collect_text(&rt);
    assert!(
        texts.iter().any(|t| t == "Effect notify.webhook failed"),
        "expected EffectFailureNeed title; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Send again"),
        "expected Send again operation button; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Loop effects skipped"),
        "expected EffectExpansionFailureNeed title; got: {texts:?}"
    );
    assert!(
        texts.iter().any(|t| t == "Unknown field item.missing"),
        "expected EffectExpansionFailureNeed message; got: {texts:?}"
    );
    assert!(
        texts
            .iter()
            .any(|t| t.contains("Step failed") && t.contains("fixture.guard: Guard refused start")),
        "expected RunFailureNeed detail to include inline effect refusal; got: {texts:?}"
    );

    let send_again_key = "need-notice-action-effect-failure:17-0";
    let (x, y) = rt
        .find(send_again_key)
        .expect("Send again operation button should be mounted");
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);

    let cmd = rx
        .try_recv()
        .expect("clicking Send again must dispatch CallOperation");
    let AppCommand::CallOperation { request_id, .. } = cmd else {
        panic!("expected operation");
    };
    assert!(matches!(
        cmd,
        AppCommand::CallOperation {
            ref operation,
            ref label,
            ref parameters,
            ..
        } if operation == "usine.retry_effect"
            && label == "Send again"
            && parameters.get("runId").and_then(|v| v.as_str()) == Some("run-17")
            && parameters.get("applicationId").and_then(|v| v.as_i64()) == Some(17)
    ));

    rt.update(|s, tx| {
        s.apply_backend_event(
            usine_rune_core::commands::BackendEvent::OperationResult {
                request_id,
                operation: "usine.retry_effect".into(),
                label: "Send again".into(),
                result: Err("Delivery refused".into()),
            },
            tx,
        );
    });
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(
        collect_text(&rt)
            .iter()
            .any(|text| text == "Delivery refused")
    );
    rt.click(send_again_key);
    rt.frame(1.0 / 60.0);
    rt.settle_all();
    assert!(matches!(
        rx.try_recv(),
        Ok(AppCommand::CallOperation { .. })
    ));
    assert!(
        !collect_text(&rt)
            .iter()
            .any(|text| text == "Delivery refused")
    );
}
