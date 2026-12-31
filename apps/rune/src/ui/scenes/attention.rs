use serde_json::{Map, Value, json};
use usine_rune_core::api::types::{
    Action, ApprovalBasis, ApprovalDecision, ApprovalLabel, Can, ItemRef, NeedView,
};

use super::opened::sentry_issue;
use super::{RUNS_NOW_MS, seed_ready_base};
use crate::state::{AppState, NeedAction, OperationCall, Route};

pub(super) fn overview(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Overview;
}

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

fn discard(worker: &str) -> OperationCall {
    let worker = [("worker", worker)];
    operation("Discard leftovers", "usine.discard_leftovers", &worker)
}

fn button(call: OperationCall) -> Action {
    Action::Operation {
        label: call.label,
        operation: call.operation,
        parameters: call.parameters,
        repository: call.repository,
        confirm: false,
        can: Can::allowed(),
    }
}

/// The action of the item that stalled because its cycle budget is used up.
pub(super) fn reset_budget() -> Action {
    button(reset())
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
        "approvalDecision": { "required": true, "basis": "loop", "labels": [] },
        "item": {
            "itemKey": format!("acme/core#{number}"), "kind": "issue", "number": number,
            "title": title, "url": format!("https://github.com/acme/core/issues/{number}"),
            "state": "issue-open"
        },
        "notice": {
            "code": "run.approval_needed", "data": {}, "severity": "warning",
            "title": "core/implement: approval needed",
            "message": "Loop requires operator approval before opening a pull request.",
            "actions": [button(approve)]
        }
    }))
}

fn sample_approval() -> NeedView {
    let title = "Stream SSE delta updates directly into active transcript";
    approval("need-approval-1", 142, title)
}

/// Two runs of one loop that wait for approval. Only their items tell them apart.
pub(super) fn need_approvals(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    let title = "Retry a webhook delivery that the receiver answered with HTTP 503";
    let needs = vec![sample_approval(), approval("need-approval-2", 151, title)];
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs, vec![]);
    }
    state.sync_attention();
}

/// An approval of a run on a Sentry issue, above one on a GitHub issue.
pub(super) fn approval_plugin_item(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    let mut triage = approval("need-approval-sentry", 151, "");
    triage.raw["loop"] = json!("core/triage");
    triage.raw["item"] = Value::Null;
    triage.raw["source"] = json!(sentry_issue("7909215722", "CORE-M Error: write conflict"));
    triage.raw["notice"]["title"] = json!("core/triage: approval needed");
    if let Some(overview) = &mut state.overview {
        overview.set_attention(vec![triage, sample_approval()], vec![]);
    }
    state.sync_attention();
}

/// Two running attempts of one loop on Sentry issues, above one on a GitHub issue and one of a
/// schedule. A third run of the loop failed.
pub(super) fn running_plugin_item(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    let running = &mut state.desk.running;
    let Some(on_issue) = running.first().cloned() else {
        return;
    };
    let without_issue = |id: &str, loop_name: &str, source: Option<ItemRef>| {
        let mut entry = on_issue.clone();
        id.clone_into(&mut entry.run.id);
        loop_name.clone_into(&mut entry.run.loop_name);
        entry.run.item_key = source.as_ref().map_or_else(
            || format!(r#"["schedule","{loop_name}"]"#),
            |item| item.key.clone(),
        );
        entry.run.pull_request_url = None;
        entry.item = None;
        entry.source = source;
        entry
    };
    let triage = |id: &str, item| without_issue(id, "core/triage", Some(item));
    let conflict = sentry_issue("7909215722", "CORE-M Error: write conflict");
    let timeout = sentry_issue(
        "7909215723",
        "CORE-N Error: request timed out while the import reads its first page",
    );
    let nightly = without_issue("run-nightly", "core/nightly-audit", None);
    let triages = [
        triage("run-triage-1", conflict),
        triage("run-triage-2", timeout),
    ];
    running.splice(0..0, triages);
    running.push(nightly);

    let failed = sentry_issue("7909215724", "CORE-P Error: the upload has no file");
    let need = NeedView::from_raw(json!({
        "_tag": "RunFailureNeed", "id": "need-failure-sentry", "runId": "run-triage-3",
        "can": { "retry": { "allowed": true } },
        "repository": "acme/core", "loop": "core/triage", "source": failed,
        "failure": { "_tag": "AgentFailure", "message": "The agent stopped." },
        "notice": {
            "code": "run.failed", "data": {}, "severity": "error",
            "title": "core/triage: failed", "message": "The agent stopped.", "actions": []
        }
    }));
    if let Some(overview) = &mut state.overview {
        overview.set_attention(vec![need], vec![]);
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
                "actions": [button(retry())]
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

/// The entry `id` of the removed worker `worker`, which has two recorded attempts. Its leftovers can be
/// discarded once none of them is `running`.
pub(crate) fn removed_worker(id: &str, worker: &str, running: u64) -> NeedView {
    let (message, can) = if running == 0 {
        (
            format!(
                "{worker} is not in Instance > Workers. Startup does not reconcile the 2 recorded attempts on it. Add the worker back and restart usine up, or discard the leftovers."
            ),
            json!({ "allowed": true }),
        )
    } else {
        let attempts = if running == 1 { "attempt" } else { "attempts" };
        (
            format!(
                "{worker} is not in Instance > Workers. {running} {attempts} still running on it. Discard the leftovers after they end."
            ),
            json!({ "allowed": false, "reason": {
                "code": "usine.worker_attempts_running",
                "message": format!("Attempts still run on worker {worker}. Discard its leftovers after they end."),
            } }),
        )
    };
    let discard = discard(worker);
    NeedView::from_raw(json!({
        "_tag": "UnconfiguredWorkerNeed",
        "id": id,
        "worker": worker,
        "attempts": 2,
        "running": running,
        "can": { "discardLeftovers": can },
        "notice": {
            "code": "usine.worker_unconfigured", "data": {}, "severity": "warning",
            "title": "Worker not configured",
            "message": message,
            "actions": [{
                "_tag": "Operation", "label": discard.label, "operation": discard.operation,
                "parameters": discard.parameters, "confirm": true, "can": can
            }]
        }
    }))
}

/// One entry of each kind whose button changes something: a failed run, a used-up cycle budget,
/// and the leftovers of a removed worker.
pub(super) fn need_kinds(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    let needs =
        sample_needs()
            .into_iter()
            .skip(1)
            .chain([removed_worker("need-worker-1", "retired-1", 0)]);
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs.collect(), vec![]);
    }
    state.sync_attention();
}

/// The question that Discard leftovers asks before the server runs it.
pub(super) fn discard_leftovers(state: &mut AppState) {
    need_kinds(state);
    state.pending_operation_confirm = Some(discard("retired-1"));
}

pub(super) fn needs_attention(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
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

/// The used-up cycle budgets of a pull request whose added lines more than tripled, of one that grew
/// by half, of one that grew by less, of one whose first run recorded no size, and of an issue.
pub(super) fn cycle_budgets(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    let budget = |number: u64, kind: &str, facts: Value| {
        let mut need = json!({
            "_tag":"CycleBudgetNeed", "id":format!("budget-{number}"),
            "itemLabel":format!("acme/core#{number}"),
            "itemUrl":format!("https://github.com/acme/core/{kind}/{number}"),
            "repository":"acme/core", "growth":null, "latestReviewUrl":null,
            "ask":{"id":format!("ask-{number}"), "repository":"acme/core", "loop":"core/review",
                "limit":3},
            "notice":{
                "title":format!("Cycle budget exhausted on acme/core\\#{number}"),
                "severity":"warning",
                "message":"3 completed rounds. core/review: 3 runs, core/fix: 3 runs",
                "actions":[reset_budget()]
            }
        });
        for (key, value) in facts.as_object().into_iter().flatten() {
            need[key] = value.clone();
        }
        NeedView::from_raw(need)
    };
    let size = |additions: u64, deletions: u64, head: &str| {
        json!({
            "additions":additions, "deletions":deletions, "changedFiles":9, "head":head.repeat(40)
        })
    };
    let review =
        |number: u64| format!("https://github.com/acme/core/pull/{number}#pullrequestreview-2");
    let needs = vec![
        budget(
            139,
            "pull",
            json!({
                "growth":{"first":size(412, 30, "a"), "current":size(1303, 116, "b"), "factor":3.2},
                "latestReviewUrl":review(139),
            }),
        ),
        budget(
            141,
            "pull",
            json!({
                "growth":{"first":size(400, 12, "a"), "current":size(600, 20, "b"), "factor":null},
                "latestReviewUrl":review(141),
            }),
        ),
        budget(
            143,
            "pull",
            json!({
                "growth":{
                    "first":size(400, 12, "a"), "current":size(599, 20, "b"), "factor":null
                },
                "latestReviewUrl":review(143),
            }),
        ),
        budget(145, "pull", json!({"latestReviewUrl":review(145)})),
        budget(135, "issues", json!({})),
    ];
    if let Some(overview) = &mut state.overview {
        overview.set_attention(needs, vec![]);
    }
    state.sync_attention();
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
            "actions":[button(retry())]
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
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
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

fn label_approval() -> ApprovalDecision {
    let label = "ready-for-a-release-after-the-build-and-the-integration-tests".to_owned();
    ApprovalDecision {
        required: true,
        basis: ApprovalBasis::Condition,
        ask_label: Some(label.clone()),
        labels: vec![ApprovalLabel {
            label,
            actor: Some("release-coordinator".to_owned()),
            actor_type: Some("Bot".to_owned()),
        }],
        ..Default::default()
    }
}

pub(super) fn overview_approvals(state: &mut AppState) {
    overview(state);
    state.deterministic_now_ms = Some(RUNS_NOW_MS);
    if let Some(overview) = &mut state.overview {
        overview.set_attention(vec![], vec![]);
    }
    state.desk.not_moving.clear();
    for entry in &mut state.desk.running {
        entry.run.approval_decision = Some(label_approval());
    }
    for entry in &mut state.desk.last_outcomes {
        entry.run.approval_decision = Some(label_approval());
    }
}

pub(super) fn approving(state: &mut AppState) {
    overview(state);
    let _request = state.begin_operation(approve());
}

pub(super) fn cancelling(state: &mut AppState) {
    overview(state);
    state
        .pending_needs
        .push(NeedAction::Cancel("run-142".into()));
}

pub(super) fn retrying(state: &mut AppState) {
    overview(state);
    let _request = state.begin_operation(retry());
}

pub(super) fn resetting(state: &mut AppState) {
    overview(state);
    let _request = state.begin_operation(reset());
}

pub(super) fn dismissing(state: &mut AppState) {
    overview(state);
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
    overview(state);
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
