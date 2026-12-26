use serde_json::{Map, json};
use usine_rune_core::api::types::NeedView;

use super::seed_ready_base;
use crate::state::{AppState, NeedAction, OperationCall, Route};

pub(super) fn overview(state: &mut AppState) {
    seed_ready_base(state);
    state.route = Route::Overview;
}

pub(super) fn needs_attention(state: &mut AppState) {
    overview(state);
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
        "ask":{"id":"budget-139", "repository":"acme/core", "loop":"core/review",
            "counts":[{"loop":"core/review","admitted":3,"completed":3}]},
        "notice":{
            "title":"Cycle budget exhausted", "severity":"warning",
            "message":"The **review** loop used all three rounds.\n\n1. Read the [pull request](https://github.com/acme/core/pull/139).\n2. Reset the budget to allow another run of `core/review`."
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

pub(super) fn need_details(state: &mut AppState) {
    needs_attention(state);
    state.need_details_id = Some("budget".into());
}

/// A failed run, and a supervisor permission request that the server refuses to dismiss.
pub(super) fn permission_request(state: &mut AppState) {
    overview(state);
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
    overview(state);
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
    overview(state);
    state
        .pending_needs
        .push(NeedAction::Approve("run-142".into()));
}

pub(super) fn cancelling(state: &mut AppState) {
    overview(state);
    state
        .pending_needs
        .push(NeedAction::Cancel("run-142".into()));
}

pub(super) fn retrying(state: &mut AppState) {
    overview(state);
    state
        .pending_needs
        .push(NeedAction::Retry("run-135".into()));
}

pub(super) fn resetting(state: &mut AppState) {
    overview(state);
    state
        .pending_needs
        .push(NeedAction::Reset("ask-budget-9".into()));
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
