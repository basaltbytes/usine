//! What an action holds back while it waits for the server's result.

use super::*;
use usine_rune_core::api::types::StalledItemView;

/// Takes the requests that change something.
fn sent_actions(rx: &mut mpsc::UnboundedReceiver<AppCommand>) -> Vec<AppCommand> {
    let sent = std::iter::from_fn(|| rx.try_recv().ok());
    sent.filter(|cmd| {
        matches!(
            cmd,
            AppCommand::CallOperation { .. } | AppCommand::DismissNeed { .. }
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

/// An entry whose notice offers one operation.
fn entry(tag: &str, id: &str, operation: serde_json::Value) -> NeedView {
    NeedView::from_raw(json!({
        "_tag":tag, "id":id, "can":{"dismissNeed":{"allowed":true}},
        "notice":{"title":id, "message":"", "actions":[operation]}
    }))
}

/// Catches an operation or a dismissal that leaves the other button of its entry enabled, or that
/// holds back an entry which differs only by its worker, its repository, or its operation.
#[test]
fn an_action_without_a_run_holds_only_its_own_entry() {
    let discard = |worker: &str| {
        let operation = json!({"_tag":"Operation", "label":"Discard leftovers",
            "operation":"usine.discard_leftovers", "parameters":{"worker":worker}, "confirm":true});
        entry("UnconfiguredWorkerNeed", worker, operation)
    };
    let source = |id: &str, operation: &str, repository: &str| {
        let operation = json!({"_tag":"Operation", "label":id, "operation":operation,
            "parameters":{"force":true}, "repository":repository});
        entry("SourceFailureNeed", id, operation)
    };
    let workers = vec![discard("retired-1"), discard("retired-2")];
    let sources = vec![
        source("poll-core", "example.poll", "acme/core"),
        source("poll-other", "example.poll", "acme/other"),
        source("reset-core", "example.reset", "acme/core"),
    ];
    for compact in [false, true] {
        let prefix = if compact { "tray-need" } else { "need" };
        let operate = |id: &str| format!("{prefix}-notice-action-{id}-0");
        let dismiss = |id: &str| format!("{prefix}-dismiss-{id}");
        for needs in [&workers, &sources] {
            for other in &needs[1..] {
                for dismisses in [false, true] {
                    let (mut rt, mut rx) = screen(needs.clone(), compact);
                    let id = needs[0].id();
                    let (first, held, free) = if dismisses {
                        (dismiss(id), operate(id), operate(other.id()))
                    } else {
                        (operate(id), dismiss(id), dismiss(other.id()))
                    };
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
