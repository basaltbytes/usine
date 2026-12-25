use std::path::PathBuf;

use rune::{Cx, El, Env, Runtime, col};
use serde_json::json;
use tokio::sync::mpsc;
use usine_rune_core::api::types::{FactoryOverview, Message, NeedView};
use usine_rune_core::commands::{AppCommand, BackendEvent};

use super::{attention_section, need_accent_color, need_kind_label};
use crate::state::AppState;
use crate::theme::UsineTheme;
use crate::ui::tests_design::keyed;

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

/// Shows the active entries of `state`, in the notification tray when it is open.
fn rows(state: AppState) -> Runtime<AppState> {
    let view = |s: &AppState, _: &mut Cx<AppState>| {
        let needs = s.overview.as_ref().unwrap().needs_you();
        let compact = s.notification_tray_open;
        let rows = needs
            .iter()
            .map(|need| super::render_need_row(need, s, compact, &s.theme));
        col().w(800.0).children(rows)
    };
    let mut rt = Runtime::new(state, view, (840.0, 900.0), Env::new(true, 1.0));
    rt.frame(0.0);
    rt
}

fn scene_rows(
    scene: &str,
    compact: bool,
) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(PathBuf::from("/tmp/usine-needs"), Some(tx));
    let (_, setup) = crate::state::scenes()
        .iter()
        .find(|(name, _)| *name == scene)
        .unwrap();
    setup(&mut state);
    state.notification_tray_open = compact;
    (rows(state), rx)
}

fn finish(rt: &mut Runtime<AppState>, request_id: u64, result: Result<Message, String>) {
    rt.update(|s, tx| {
        s.apply_backend_event(
            BackendEvent::OperationResult {
                request_id,
                operation: "usine.approve".into(),
                label: "Approve".into(),
                result,
            },
            tx,
        )
    });
    rt.frame(1.0 / 60.0);
}

#[test]
fn approval_disables_the_entry_until_failure_or_removes_it_on_success() {
    for compact in [false, true] {
        let (mut rt, mut rx) = scene_rows("overview", compact);
        let prefix = if compact { "tray-need" } else { "need" };
        let approve = format!("{prefix}-notice-action-need-approval-1-0");
        for failed in [true, false] {
            rt.click(&approve);
            let Ok(AppCommand::CallOperation {
                request_id,
                operation,
                parameters,
                ..
            }) = rx.try_recv()
            else {
                panic!("expected the notice's operation");
            };
            assert_eq!(operation, "usine.approve");
            assert_eq!(parameters["runId"], "run-142");
            for action in ["notice-action", "cancel-run", "open-run", "dismiss"] {
                let index = if action == "notice-action" { "-0" } else { "" };
                rt.click(&format!("{prefix}-{action}-need-approval-1{index}"));
            }
            assert!(rx.try_recv().is_err());
            assert!(
                rt.find(&format!("{prefix}-confirm-cancel-need-approval-1"))
                    .is_none()
            );
            let result = if failed {
                Err("Approval refused".to_owned())
            } else {
                Ok(Message::default())
            };
            finish(&mut rt, request_id, result);
            assert_eq!(rt.find(&approve).is_some(), failed);
            assert!(
                rt.find(&format!("{prefix}-notice-action-need-failure-1-0"))
                    .is_some()
            );
        }
    }
}

/// A failed run whose notice offers `actions`, for a member with `can` on its run.
fn failed_run(can: serde_json::Value) -> NeedView {
    let action = |label: &str, operation: &str, parameters: serde_json::Value| {
        json!({"_tag":"Operation", "label":label, "operation":operation,
            "parameters":parameters, "can":can})
    };
    NeedView::from_raw(json!({
        "_tag":"RunFailureNeed", "id":"failure", "runId":"run-9",
        "can":{"retry":can, "applyCiLabels":can, "pickOutcome":can, "dismissNeed":{"allowed":true}},
        "outcomePick":{"attemptId":"a","outcomes":["ship"]},
        "unfinishedCiAttemptId":"a",
        "notice":{"title":"main/work: failed", "message":"Checks did not pass.", "actions":[
            action("Apply CI labels", "usine.apply_ci_labels", json!({"runId":"run-9","attemptId":"a"})),
            action("Pick ship", "usine.pick_outcome", json!({"runId":"run-9","attemptId":"a","outcome":"ship"})),
            action("Retry", "usine.retry", json!({"runId":"run-9"}))
        ]}
    }))
}

fn need_row(need: NeedView) -> (Runtime<AppState>, mpsc::UnboundedReceiver<AppCommand>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut state = AppState::new(Default::default(), Some(tx));
    crate::ui::scenes::seed_ready_base(&mut state);
    state
        .overview
        .as_mut()
        .unwrap()
        .set_attention(vec![need], vec![]);
    (rows(state), rx)
}

/// The labels of the entry's buttons, with whether each is disabled.
fn buttons(rt: &Runtime<AppState>) -> Vec<(String, bool)> {
    let tree = rt.accessibility_tree();
    let nodes = tree.nodes.iter().map(|(_, node)| node);
    nodes
        .filter(|node| node.role() == rune::accesskit::Role::Button)
        .filter_map(|node| Some((node.label()?.to_owned(), node.is_disabled())))
        .collect()
}

fn assert_disabled(rt: &Runtime<AppState>, label: &str) {
    let buttons = buttons(rt);
    assert!(
        buttons.contains(&(label.to_owned(), true)),
        "{label} should be disabled: {buttons:?}"
    );
}

/// Catches buttons that the desktop app builds from the need beside the server's own.
#[test]
fn a_failed_run_has_each_of_its_notices_actions_once() {
    let (rt, _rx) = need_row(failed_run(json!({"allowed":true})));
    let buttons = buttons(&rt);
    let labels: Vec<&str> = buttons.iter().map(|(label, _)| label.as_str()).collect();
    assert_eq!(
        labels,
        [
            "Apply CI labels",
            "Pick ship",
            "Retry",
            "Open run",
            "Details",
            "Dismiss"
        ]
    );
}

/// Catches a button that a viewer can press, only for the server to refuse it.
#[test]
fn a_viewer_sees_the_failed_runs_buttons_disabled_with_the_reason() {
    let reason = "You need the operate permission on main.";
    let (mut rt, mut rx) = need_row(failed_run(json!({
        "allowed":false, "reason":{"code":"access.denied", "message":reason}
    })));
    for (index, label) in ["Apply CI labels", "Pick ship", "Retry"].iter().enumerate() {
        assert_disabled(&rt, label);
        let key = format!("need-notice-action-failure-{index}");
        let help = keyed(&rt.elements(), &key).help.clone();
        assert_eq!(help.as_deref(), Some(reason));
        rt.click(&key);
    }
    assert!(rx.try_recv().is_err());
}

#[test]
fn an_action_on_the_failed_run_disables_the_others_until_its_result() {
    let (mut rt, mut rx) = need_row(failed_run(json!({"allowed":true})));
    rt.click("need-notice-action-failure-1");
    assert!(
        matches!(rx.try_recv(), Ok(AppCommand::CallOperation {operation, ..})
        if operation == "usine.pick_outcome")
    );
    for label in ["Apply CI labels", "Retry", "Dismiss"] {
        assert_disabled(&rt, label);
    }
    rt.click("need-notice-action-failure-2");
    rt.click("need-dismiss-failure");
    assert!(rx.try_recv().is_err());

    let (mut rt, mut rx) = need_row(failed_run(json!({"allowed":true})));
    rt.click("need-dismiss-failure");
    assert!(matches!(rx.try_recv(), Ok(AppCommand::DismissNeed { .. })));
    assert_disabled(&rt, "Pick ship");
    rt.click("need-notice-action-failure-1");
    assert!(rx.try_recv().is_err());
}

/// Catches a desktop sentence in place of the server's, which counts the refunded runs.
#[test]
fn a_used_up_cycle_budget_shows_the_servers_message() {
    for compact in [false, true] {
        let (rt, _rx) = scene_rows("overview", compact);
        let texts = collect_text(&rt);
        for expected in [
            "Cycle budget exhausted on acme/core#139",
            "3 completed rounds. core/review: 3 runs, 1 refunded",
        ] {
            assert!(
                texts.iter().any(|text| text == expected),
                "missing {expected}: {texts:?}"
            );
        }
    }
}

/// Catches Discard leftovers, which deletes work, running on its first click.
#[test]
fn discard_leftovers_sends_nothing_until_it_is_confirmed() {
    for compact in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut state = AppState::new(PathBuf::from("/tmp/usine-discard"), Some(tx));
        let mut scenes = crate::state::scenes().iter();
        let (_, setup) = scenes.find(|(name, _)| *name == "need-kinds").unwrap();
        setup(&mut state);
        state.notification_tray_open = compact;
        let size = (1360.0, 1800.0);
        let mut rt = Runtime::new(state, crate::ui::view, size, Env::new(true, 1.0));
        rt.frame(0.0);
        rt.settle_all();
        let mut discards = move || {
            let sent = std::iter::from_fn(|| rx.try_recv().ok());
            sent.filter(|cmd| {
                matches!(cmd, AppCommand::CallOperation { operation, parameters, .. }
                if operation == "usine.discard_leftovers" && parameters["worker"] == "retired-1")
            })
            .count()
        };
        let prefix = if compact { "tray-need" } else { "need" };
        rt.click(&format!("{prefix}-notice-action-need-worker-1-0"));
        rt.settle_all();
        assert_eq!(discards(), 0);
        let confirm = keyed(&rt.elements(), "operation-confirm-submit-btn")
            .label
            .clone();
        assert_eq!(confirm.as_deref(), Some("Discard leftovers"));

        rt.click("operation-confirm-cancel-btn");
        rt.settle_all();
        assert_eq!(discards(), 0);
        assert!(rt.state.pending_operation_confirm.is_none());

        rt.click(&format!("{prefix}-notice-action-need-worker-1-0"));
        rt.settle_all();
        rt.click("operation-confirm-submit-btn");
        assert_eq!(discards(), 1);
    }
}

#[test]
fn budget_reset_keeps_the_stall_on_failure_and_removes_it_on_success() {
    let (mut rt, mut rx) = scene_rows("overview", false);
    let reset = "need-notice-action-need-budget-1-0";
    for success in [false, true] {
        rt.click(reset);
        let Ok(AppCommand::CallOperation {
            request_id,
            parameters,
            ..
        }) = rx.try_recv()
        else {
            panic!("expected a budget reset");
        };
        assert_eq!(parameters["askId"], "ask-budget-9");
        // The other buttons of the entry wait for the result.
        rt.click("need-dismiss-need-budget-1");
        assert!(rx.try_recv().is_err());
        let result = if success {
            Ok(Message::default())
        } else {
            Err("Refused".to_owned())
        };
        finish(&mut rt, request_id, result);
        assert_eq!(rt.find(reset).is_none(), success);
        assert_eq!(rt.state.desk.not_moving.is_empty(), success);
        assert_eq!(collect_text(&rt).iter().any(|t| t == "Refused"), !success);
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
            action: InterveneKind::ReturnAnswer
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
fn a_failed_effect_can_be_sent_again_after_an_error() {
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
            BackendEvent::OperationResult {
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
