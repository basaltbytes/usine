use serde_json::{Map, json};
use usine_rune_core::api::types::{Action, Can, NeedView};

use super::scene_overview;
use crate::state::{AppState, NeedAction, OperationCall};

fn operation(label: &str, name: &str, parameters: &[(&str, &str)]) -> OperationCall {
    let parameters = parameters.iter();
    OperationCall {
        label: label.into(),
        operation: name.into(),
        parameters: Map::from_iter(parameters.map(|(key, value)| ((*key).into(), json!(value)))),
        repository: None,
    }
}

fn approve() -> OperationCall {
    operation("Approve", "usine.approve", &[("runId", "run-142")])
}

fn retry() -> OperationCall {
    operation("Retry", "usine.retry", &[("runId", "run-135")])
}

fn reset() -> OperationCall {
    let ask = [("askId", "ask-budget-9")];
    operation("Reset cycle budget", "usine.reset_cycle_budget", &ask)
}

fn discard() -> OperationCall {
    let worker = [("worker", "retired-1")];
    operation("Discard leftovers", "usine.discard_leftovers", &worker)
}

fn button(call: OperationCall, confirm: bool) -> Action {
    Action::Operation {
        label: call.label,
        operation: call.operation,
        parameters: call.parameters,
        repository: call.repository,
        confirm,
        can: Can::allowed(),
    }
}

/// The action of the item that stalled because its cycle budget is used up.
pub(super) fn reset_budget() -> Action {
    button(reset(), false)
}

/// A run of `core/implement` on the issue `number` that waits for approval.
fn approval(id: &str, number: u64, title: &str) -> NeedView {
    let run = format!("run-{number}");
    let approve = operation("Approve", "usine.approve", &[("runId", &run)]);
    NeedView::from_raw(json!({
        "_tag": "ApprovalNeed",
        "id": id,
        "can": { "approve": { "allowed": true }, "cancel": { "allowed": true } },
        "runId": run,
        "repository": "acme/core",
        "loop": "core/implement",
        "approvalReason": "Loop requires operator approval before opening a pull request.",
        "item": {
            "itemKey": format!("acme/core#{number}"), "kind": "issue", "number": number,
            "title": title, "url": format!("https://github.com/acme/core/issues/{number}"),
            "state": "issue-open"
        },
        "notice": {
            "code": "run.approval_needed", "data": {}, "severity": "warning",
            "title": "core/implement: approval needed",
            "message": "Loop requires operator approval before opening a pull request.",
            "actions": [button(approve, false)]
        }
    }))
}

fn sample_approval() -> NeedView {
    let title = "Stream SSE delta updates directly into active transcript";
    approval("need-approval-1", 142, title)
}

/// Two runs of one loop that wait for approval. Only their items tell them apart.
pub(super) fn need_approvals(state: &mut AppState) {
    scene_overview(state);
    state.deterministic_now_ms = Some(1_796_766_360_000);
    let title = "Retry a webhook delivery that the receiver answered with HTTP 503";
    let needs = vec![sample_approval(), approval("need-approval-2", 151, title)];
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs, vec![]);
    }
    state.sync_attention();
}

/// A run that waits for approval, a failed run, and a used-up cycle budget.
pub(super) fn sample_needs() -> Vec<NeedView> {
    vec![
        sample_approval(),
        NeedView::from_raw(json!({
            "_tag": "RunFailureNeed",
            "id": "need-failure-1",
            "runId": "run-135",
            "can": { "retry": { "allowed": true } },
            "repository": "acme/core",
            "loop": "core/implement",
            "failure": { "_tag": "CommandFailed", "message": "Integration check exited with status 1 on port bind test." },
            "notice": {
                "code": "run.failed", "data": {}, "severity": "error",
                "title": "core/implement: failed",
                "message": "Integration check exited with status 1 on port bind test.",
                "actions": [button(retry(), false)]
            }
        })),
        NeedView::from_raw(json!({
            "_tag": "CycleBudgetNeed",
            "id": "need-budget-1",
            "can": { "resetCycleBudget": { "allowed": true } },
            "repository": "acme/core",
            "loop": "core/review",
            "itemLabel": "acme/core#139",
            "ask": { "id": "ask-budget-9", "limit": 3, "repository": "acme/core", "loop": "core/review" },
            "notice": {
                "code": "run.cycle_budget_exhausted", "data": {}, "severity": "warning",
                "title": "Cycle budget exhausted on acme/core\\#139",
                "message": "3 completed rounds. core/review: 3 runs, 1 refunded",
                "actions": [reset_budget()]
            }
        })),
    ]
}

/// One entry of each kind whose button changes something: a failed run, a used-up cycle budget,
/// and the leftovers of a removed worker.
pub(super) fn need_kinds(state: &mut AppState) {
    scene_overview(state);
    state.deterministic_now_ms = Some(1_796_766_360_000);
    let removed = NeedView::from_raw(json!({
        "_tag": "UnconfiguredWorkerNeed",
        "id": "need-worker-1",
        "worker": "retired-1",
        "attempts": 2,
        "running": 0,
        "can": { "discardLeftovers": { "allowed": true } },
        "notice": {
            "code": "usine.worker_unconfigured", "data": {}, "severity": "warning",
            "title": "Worker not configured",
            "message": "retired-1 is not in Instance > Workers. Startup does not reconcile the 2 recorded attempts on it. Add the worker back and restart usine up, or discard the leftovers.",
            "actions": [button(discard(), true)]
        }
    }));
    let needs = sample_needs().into_iter().skip(1).chain([removed]);
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs.collect(), vec![]);
    }
    state.sync_attention();
}

/// The question that Discard leftovers asks before the server runs it.
pub(super) fn discard_leftovers(state: &mut AppState) {
    need_kinds(state);
    state.pending_operation_confirm = Some(discard());
}

pub(super) fn needs_attention(state: &mut AppState) {
    scene_overview(state);
    state.deterministic_now_ms = Some(1_796_766_360_000);
    let send = OperationCall {
        label: "Send again".into(),
        operation: "usine.retry_effect".into(),
        parameters: Map::from_iter([("runId".into(), json!("run-129"))]),
        repository: Some("acme/core".into()),
    };
    let pending = NeedView::from_raw(json!({
        "_tag":"EffectFailureNeed", "id":"delivery", "runId":"run-129", "repository":"acme/core",
        "notice": {
            "title":"Release notification failed", "severity":"error",
            "message":"The webhook returned HTTP 503.",
            "actions":[{"_tag":"Operation", "label":send.label, "operation":send.operation,
                "repository":send.repository, "parameters":send.parameters}]
        }
    }));
    let budget = NeedView::from_raw(json!({
        "_tag":"CycleBudgetNeed", "id":"budget", "itemLabel":"acme/core#139",
        "itemUrl":"https://github.com/acme/core/pull/139",
        "ask":{"id":"ask-budget-9", "repository":"acme/core", "loop":"core/review"},
        "notice":{
            "title":"Cycle budget exhausted on acme/core\\#139", "severity":"warning",
            "message":"3 completed rounds. core/review: 3 runs, 1 refunded",
            "actions":[reset_budget()]
        }
    }));
    let refused = NeedView::from_raw(json!({
        "_tag":"EffectFailureNeed", "id":"labels", "runId":"run-142", "repository":"acme/core",
        "notice": {
            "title":"Label change failed", "severity":"error",
            "message":"GitHub refused to add the review label.",
            "actions":[{"_tag":"Operation", "label":"Send again", "operation":"usine.retry_effect",
                "parameters":{"runId":"run-142"}, "can":{"allowed":false,
                    "reason":{"code":"permission", "message":"You need write access to this repository."}}}]
        }
    }));
    if let Some(overview) = &mut state.overview {
        overview.set_attention(vec![pending, budget, refused], vec![]);
    }
    state.sync_attention();
    let _request = state.begin_operation(send);
}

/// The whole notice of a failed run, whose message has paragraphs, a list, a link, and code.
pub(super) fn need_details(state: &mut AppState) {
    needs_attention(state);
    let failure = NeedView::from_raw(json!({
        "_tag":"RunFailureNeed", "id":"failure", "runId":"run-135", "repository":"acme/core",
        "loop":"core/implement",
        "notice":{
            "title":"core/implement: failed", "severity":"error",
            "message":"The **integration** check failed.\n\n1. Read the [pull request](https://github.com/acme/core/pull/139).\n2. Free the port, then retry `core/implement`.",
            "actions":[button(retry(), false)]
        }
    }));
    if let Some(overview) = &mut state.overview {
        let needs = [failure].into_iter().chain(overview.needs_you().to_vec());
        overview.set_attention(needs.collect(), vec![]);
    }
    state.sync_attention();
    state.need_details_id = Some("failure".into());
}

/// A failed run, and a supervisor permission request that the server refuses to dismiss.
pub(super) fn permission_request(state: &mut AppState) {
    scene_overview(state);
    state.deterministic_now_ms = Some(1_796_766_360_000);
    let answer = json!({"allowed":false, "reason":{"code":"supervisor.answer_required",
        "message":"Answer the request to remove it."}});
    let request = NeedView::from_raw(json!({
        "_tag":"PermissionRequestNeed", "id":"permission", "conversation":"conv-1",
        "request":"req-1", "summary":"Create an issue in acme/core", "target":"project core",
        "since":"2026-12-08T21:41:00Z",
        "notice": {
            "title":"Create an issue in acme/core", "severity":"warning",
            "message":"The supervisor needs permission to act on project core."
        },
        "can":{"dismissNeed":answer, "undoDismissNeed":answer}
    }));
    if let Some(overview) = &mut state.overview {
        let failure = overview
            .needs_you()
            .iter()
            .find(|need| need.tag() == "RunFailureNeed");
        let needs = failure.cloned().into_iter().chain([request]).collect();
        overview.set_attention(needs, vec![]);
    }
    state.sync_attention();
}

pub(super) fn overview_approvals(state: &mut AppState) {
    scene_overview(state);
    state.deterministic_now_ms = Some(1_796_766_360_000);
    if let Some(overview) = &mut state.overview {
        overview.set_attention(vec![], vec![]);
    }
    state.desk.not_moving.clear();
    for entry in &mut state.desk.running {
        entry.run.approval_reason = Some(
            "Review changes to the deployment workflow\nbefore pushing to the release branch."
                .into(),
        );
    }
    for entry in &mut state.desk.last_outcomes {
        entry.run.approval_reason = Some("The loop requires approval to publish a release after the build and integration tests pass.".into());
    }
}

pub(super) fn approving(state: &mut AppState) {
    scene_overview(state);
    let _request = state.begin_operation(approve());
}

pub(super) fn cancelling(state: &mut AppState) {
    scene_overview(state);
    state
        .pending_needs
        .push(NeedAction::Cancel("run-142".into()));
}

pub(super) fn retrying(state: &mut AppState) {
    scene_overview(state);
    let _request = state.begin_operation(retry());
}

pub(super) fn resetting(state: &mut AppState) {
    scene_overview(state);
    let _request = state.begin_operation(reset());
}

pub(super) fn dismissing(state: &mut AppState) {
    scene_overview(state);
    if let Some(need) = state
        .overview
        .as_ref()
        .and_then(|overview| overview.needs_you().first())
    {
        state.pending_needs.push(NeedAction::Dismiss {
            id: need.attention_id(),
            revision: need.attention_revision(),
            run_id: need.run_id().map(str::to_owned),
        });
    }
}

pub(super) fn undoing(state: &mut AppState) {
    scene_overview(state);
    if let Some(overview) = state.overview.as_mut()
        && let Some(need) = overview.needs_you().first().cloned()
    {
        state.pending_needs.push(NeedAction::Undo {
            id: need.attention_id(),
            revision: need.attention_revision(),
            run_id: need.run_id().map(str::to_owned),
        });
        overview.set_attention(Vec::new(), vec![need]);
        state.dismissed_expanded = true;
    }
}
