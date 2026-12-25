//! What an action holds back while it waits for the server's result.

use super::*;
use usine_rune_core::api::types::StalledItemView;
use usine_rune_core::commands::{AttentionTarget, InterveneKind, ServerPhase};

/// Takes the requests that change something.
fn sent_actions(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    let sent = std::iter::from_fn(|| rx.try_recv().ok());
    sent.filter(|cmd| {
        matches!(
            cmd,
            AppCommand::CallOperation { .. }
                | AppCommand::DismissNeed { .. }
                | AppCommand::Intervene { .. }
        )
    })
    .collect()
}

/// Presses `key`, and confirms the operation when the app asks.
fn press(rt: &mut Runtime<AppState>, key: &str) {
    rt.click(key);
    rt.settle_all();
    if rt.state.pending_operation_confirm.is_some() {
        rt.click("operation-confirm-submit-btn");
        rt.settle_all();
    }
}

/// An entry whose notice offers `operations`.
fn entry(tag: &str, id: &str, operations: &[serde_json::Value]) -> NeedView {
    NeedView::from_raw(json!({
        "_tag":tag, "id":id, "can":{"dismissNeed":{"allowed":true}},
        "notice":{"title":id, "message":"", "actions":operations}
    }))
}

/// Catches an operation or a dismissal that leaves the other button of its entry enabled, or that
/// holds back an entry which differs only by its worker, its repository, or its operation.
#[test]
fn an_action_without_a_run_holds_only_its_own_entry() {
    let discard = |worker: &str| {
        let operation = json!({"_tag":"Operation", "label":"Discard leftovers",
            "operation":"usine.discard_leftovers", "parameters":{"worker":worker}, "confirm":true});
        entry("UnconfiguredWorkerNeed", worker, &[operation])
    };
    let source = |id: &str, operation: &str, repository: &str| {
        let operation = json!({"_tag":"Operation", "label":id, "operation":operation,
            "parameters":{"force":true}, "repository":repository});
        entry("SourceFailureNeed", id, &[operation])
    };
    // Neither names a repository or a parameter.
    let check = |id: &str, operation: &str| {
        let operation = json!({"_tag":"Operation", "label":id, "operation":operation,
            "parameters":{}});
        entry("SourceFailureNeed", id, &[operation])
    };
    let workers = vec![discard("retired-1"), discard("retired-2")];
    let sources = vec![
        source("poll-core", "example.poll", "acme/core"),
        source("poll-other", "example.poll", "acme/other"),
        source("reset-core", "example.reset", "acme/core"),
    ];
    let checks = vec![
        check("github", "usine.check_github_access"),
        check("sentry", "sentry.recheck"),
    ];
    for compact in [false, true] {
        let prefix = if compact { "tray-need" } else { "need" };
        let operate = |id: &str| format!("{prefix}-notice-action-{id}-0");
        let dismiss = |id: &str| format!("{prefix}-dismiss-{id}");
        for needs in [&workers, &sources, &checks] {
            for other in &needs[1..] {
                let id = needs[0].id();
                for (first, held, free) in [
                    (dismiss(id), operate(id), operate(other.id())),
                    (operate(id), dismiss(id), dismiss(other.id())),
                    (operate(id), dismiss(id), operate(other.id())),
                ] {
                    let (mut rt, mut rx) = screen(needs.clone(), compact);
                    press(&mut rt, &first);
                    assert_eq!(sent_actions(&mut rx).len(), 1, "{first}");

                    assert!(is_disabled(&rt, &held), "{held} after {first}");
                    press(&mut rt, &held);
                    assert!(sent_actions(&mut rx).is_empty(), "{held} after {first}");

                    assert!(!is_disabled(&rt, &free), "{free} after {first}");
                    press(&mut rt, &free);
                    assert_eq!(sent_actions(&mut rx).len(), 1, "{free} after {first}");
                }
            }
        }
    }
}

/// Catches a workflow rerun, which names no run, that leaves Retry of its failed run usable under
/// Stalled or on the entry, the reverse, and a lock that outlives the result.
#[test]
fn a_workflow_rerun_and_the_stalled_retry_of_its_run_wait_for_each_other() {
    const RERUN: &str = "need-notice-action-failure-0";
    const ENTRY_RETRY: &str = "need-notice-action-failure-1";
    const STALLED_RETRY: &str = "row-stall-action-acme/core#135-core/implement";
    let rerun = json!({"_tag":"Operation", "label":"Rerun workflow 42",
        "operation":"usine.rerun_workflow",
        "parameters":{"repository":"acme/core", "workflowRunId":42, "failedOnly":false}});
    let retry = json!({"_tag":"Operation", "label":"Retry", "operation":"usine.retry",
        "parameters":{"runId":"run-135"}});
    let need = NeedView::from_raw(json!({
        "_tag":"RunFailureNeed", "id":"failure", "runId":"run-135",
        "can":{"dismissNeed":{"allowed":true}},
        "notice":{"title":"core/implement: failed", "actions":[rerun, retry]}
    }));
    for (first, held) in [
        (
            RERUN,
            [ENTRY_RETRY, "need-dismiss-failure", STALLED_RETRY].as_slice(),
        ),
        (STALLED_RETRY, &[RERUN, ENTRY_RETRY, "need-dismiss-failure"]),
    ] {
        for result in [Ok(Message::default()), Err("Refused".to_owned())] {
            let (mut rt, mut rx) = screen(vec![need.clone()], false);
            let stalled: &mut StalledItemView = &mut rt.state.desk.not_moving[0];
            stalled.loop_name = "core/implement".to_owned();
            stalled.item.item_key = "acme/core#135".to_owned();
            stalled.reason = StallReasonView::RunFailed {
                run: sample_run_summary("run-135", "core/implement", "Failed"),
                agent_changed_since_configuration_failure: false,
            };
            stalled.action = Some(serde_json::from_value(retry.clone()).unwrap());
            rt.invalidate();

            press(&mut rt, first);
            let sent = sent_actions(&mut rx);
            let [
                AppCommand::CallOperation {
                    request_id,
                    parameters,
                    ..
                },
            ] = sent.as_slice()
            else {
                panic!("expected one operation from {first}: {sent:?}");
            };
            // The run is the app's own note: the server refuses an unknown parameter.
            assert_eq!(parameters.contains_key("runId"), first == STALLED_RETRY);
            for key in held {
                assert!(is_disabled(&rt, key), "{key} after {first}");
                press(&mut rt, key);
            }
            // A press that arrives before the entry renders again.
            let actions = need.actions();
            rt.update(|s, tx| s.trigger_operation_action(actions[0].clone(), tx));
            assert!(sent_actions(&mut rx).is_empty(), "after {first}");

            let failed = result.is_err();
            finish(&mut rt, *request_id, result);
            // A retry that succeeded removes the entry and the stalled item.
            if failed || first == RERUN {
                assert!(!rt.state.run_busy("run-135"), "after {first}");
                press(&mut rt, STALLED_RETRY);
                assert_eq!(sent_actions(&mut rx).len(), 1, "after {first}");
            }
        }
    }
}

/// Catches two operations of one entry that are both sent, also when the second press arrives
/// before the entry renders again.
#[test]
fn an_entry_sends_one_of_its_operations_at_a_time() {
    let operation = |name: &str, force: bool| {
        json!({"_tag":"Operation", "label":name, "operation":name,
            "parameters":{"force":force}, "repository":"acme/core"})
    };
    let operations = [
        operation("example.poll", true),
        operation("example.reset", false),
    ];
    let need = entry("SourceFailureNeed", "source", &operations);
    for compact in [false, true] {
        let prefix = if compact { "tray-need" } else { "need" };
        for (first, second) in [(0, 1), (1, 0)] {
            let (mut rt, mut rx) = screen(vec![need.clone()], compact);
            press(&mut rt, &format!("{prefix}-notice-action-source-{first}"));
            assert_eq!(sent_actions(&mut rx).len(), 1);
            let held = format!("{prefix}-notice-action-source-{second}");
            assert!(is_disabled(&rt, &held), "{held}");
            let actions = need.actions();
            rt.update(|s, tx| s.trigger_operation_action(actions[second].clone(), tx));
            assert!(sent_actions(&mut rx).is_empty(), "{held}");
        }
    }
}

/// Catches **Return the answer now** that is sent twice, beside **Dismiss**, or beside an action of
/// another entry on the run, that the result of another intervention on the run releases, or that stays held after its own result, a restart, or
/// a request that wasn't sent.
#[test]
fn returning_an_answer_holds_its_entry_until_the_result() {
    let wait = NeedView::from_raw(json!({
        "_tag":"BackgroundWaitNeed", "id":"wait", "runId":"run-142", "attemptId":"att-142-2",
        "target":{"_tag":"Child", "sessionId":"child"},
        "can":{"intervene":{"allowed":true}, "dismissNeed":{"allowed":true}},
        "notice":{"title":"Waiting", "message":"", "actions":[]}
    }));
    let retry = json!({"_tag":"Operation", "label":"Retry", "operation":"usine.retry",
        "parameters":{"runId":"run-142"}});
    let failure = NeedView::from_raw(json!({
        "_tag":"RunFailureNeed", "id":"failure", "runId":"run-142",
        "notice":{"title":"Failed", "message":"", "actions":[retry]}
    }));
    let needs = vec![wait, failure];
    let apply = |rt: &mut Runtime<AppState>, event: BackendEvent| {
        rt.update(|s, tx| s.apply_backend_event(event, tx));
        rt.frame(1.0 / 60.0);
        rt.settle_all();
    };
    let returned = |success: bool| BackendEvent::AttentionActionFinished {
        target: AttentionTarget::Answer("run-142".to_owned()),
        error: (!success).then(|| "Refused".to_owned()),
    };
    for compact in [false, true] {
        let prefix = if compact { "tray-need" } else { "need" };
        let answer = format!("{prefix}-return-answer-wait");
        let dismiss = format!("{prefix}-dismiss-wait");
        let retry = format!("{prefix}-notice-action-failure-0");

        let (mut rt, mut rx) = screen(needs.clone(), compact);
        press(&mut rt, &dismiss);
        assert_eq!(sent_actions(&mut rx).len(), 1, "{dismiss}");
        assert!(is_disabled(&rt, &answer), "{answer} after {dismiss}");
        press(&mut rt, &answer);
        assert!(sent_actions(&mut rx).is_empty(), "{answer} after {dismiss}");

        let (mut rt, mut rx) = screen(needs.clone(), compact);
        let send = |rt: &mut Runtime<AppState>, rx: &mut _| {
            press(rt, &answer);
            let sent = sent_actions(rx);
            assert!(
                matches!(
                    sent.as_slice(),
                    [AppCommand::Intervene {
                        action: InterveneKind::ReturnAnswer,
                        ..
                    }]
                ),
                "{answer}: {sent:?}"
            );
        };
        let assert_held = |rt: &mut Runtime<AppState>, rx: &mut _| {
            for key in [&answer, &dismiss, &retry] {
                assert!(is_disabled(rt, key), "{key}");
                press(rt, key);
            }
            assert!(sent_actions(rx).is_empty());
        };
        send(&mut rt, &mut rx);
        assert_held(&mut rt, &mut rx);
        // The composer of the run page released the session.
        let released = BackendEvent::InterveneFinished {
            run_id: "run-142".to_owned(),
            attempt_id: "att-142-2".to_owned(),
            clear_draft: false,
            error: None,
        };
        apply(&mut rt, released);
        assert_held(&mut rt, &mut rx);

        apply(&mut rt, returned(false));
        send(&mut rt, &mut rx);
        for phase in [ServerPhase::Starting, ServerPhase::Ready] {
            let mut server = rt.state.server.clone();
            server.phase = phase;
            apply(&mut rt, BackendEvent::ServerStatusChanged(server));
        }
        send(&mut rt, &mut rx);
        apply(&mut rt, returned(true));
        assert!(rt.find(&answer).is_none(), "{answer} after its success");
        assert!(!is_disabled(&rt, &retry), "{retry} after {answer}");

        let (mut rt, rx) = screen(needs.clone(), compact);
        drop(rx);
        press(&mut rt, &answer);
        assert!(!is_disabled(&rt, &answer), "{answer} wasn't sent");
    }
}
