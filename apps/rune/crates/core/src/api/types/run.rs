//! Run summaries, run detail, attempts, failures, usage, and transcript event DTOs.

mod approval;
mod outcome;
mod session;

use super::{
    CostView, ItemRef, MachineView, Message, RunCan, RunStateView, UpgradeWaitView,
    VerifiedIssueView,
};
pub use approval::{ApprovalBasis, ApprovalDecision, ApprovalLabel, ApprovalReason};
pub use outcome::{
    AttemptOutcomeView, FailureView, ResultCiWait, ResultParts, RunVerdict, loop_short_name,
    result_parts, run_verdict, run_verdict_view,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use session::{
    AgentBrain, AgentSessionView, ApprovalSourceView, ApprovalView, AttemptStartView,
    BrainOptionView, CiHandoffView, CiLabelMutationView, EFFORT_OPTION, HandedOffView,
    MachineQuotaWaitView, OutOfMemoryKillsView, OutOfMemoryProcessView, ProviderRetryView,
    RunAgainView, UnconfirmedStopView, WorkerAccessView, brain_parts,
};

/// GitHub changes recorded across a run's attempts, returned by `GET /api/runs/:runId/github-changes`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunGitHubChangesView {
    #[serde(default)]
    pub attempts: Vec<AttemptGitHubChangesView>,
}

/// Chronological GitHub writes, board moves, and loop label changes for one attempt.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptGitHubChangesView {
    #[serde(rename = "attemptId")]
    pub attempt_id: String,
    #[serde(default)]
    pub changes: Vec<GitHubChangeView>,
}

/// One change recorded on the run's GitHub item during an attempt.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum GitHubChangeView {
    LabelAdded {
        at: String,
        label: super::LabelView,
    },
    LabelRemoved {
        at: String,
        label: super::LabelView,
    },
    Commented {
        at: String,
        url: String,
    },
    Reviewed {
        at: String,
        url: String,
        state: String,
    },
    BoardMoved {
        at: String,
        #[serde(rename = "fromLane")]
        from_lane: String,
        #[serde(rename = "toLane")]
        to_lane: String,
    },
    LoopLabelsChanged {
        at: String,
        moment: String,
        #[serde(rename = "applicationId", default)]
        application_id: Option<i64>,
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        added: Vec<super::LabelView>,
        #[serde(default)]
        removed: Vec<super::LabelView>,
    },
    #[serde(rename_all = "camelCase")]
    EffectApplied {
        at: String,
        #[serde(default)]
        application_id: Option<i64>,
        effect: String,
        moment: String,
        #[serde(default)]
        target: Option<String>,
        #[serde(default)]
        origin: String,
        state: String,
        #[serde(default)]
        failure: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolAction {
        #[serde(default)]
        application_id: Option<i64>,
        tool: String,
        #[serde(default)]
        args: Value,
        at: String,
        state: String,
        #[serde(default)]
        failure: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

/// One page of a run text part (`task`, `result`, `report`, or `event`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTextPageView {
    pub run_id: String,
    pub part: String,
    #[serde(default)]
    pub attempt_id: Option<String>,
    pub text: String,
    pub offset: u64,
    pub length: u64,
    #[serde(default)]
    pub next_offset: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageView {
    pub attempt_id: String,
    pub session: AgentSessionView,
    pub pool: String,
    pub tokens: u64,
    #[serde(default)]
    pub cost: Option<CostView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum RunAgainResult {
    Claimed {
        #[serde(rename = "eventId")]
        event_id: String,
        #[serde(rename = "runId")]
        run_id: String,
    },
    CycleBlocked {
        #[serde(rename = "eventId")]
        event_id: String,
        ask: Value,
    },
}

/// How a running run looks while its server restarts.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReconnectionView {
    /// The line to show beside the run's state while it reconnects.
    pub line: String,
    /// Whether the server still resumes the run's attempt after its own start.
    pub active: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSummaryView {
    pub id: String,
    pub item_key: String,
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub repository: String,
    pub agent: String,
    pub agent_brain: AgentBrain,
    pub state: RunStateView,
    #[serde(default)]
    pub ci_wait: Option<CiHandoffView>,
    #[serde(default)]
    pub handoff: Option<HandedOffView>,
    #[serde(default)]
    pub upgrade_wait: Option<UpgradeWaitView>,
    #[serde(default)]
    pub reconnection: Option<ReconnectionView>,
    #[serde(default)]
    pub provider_retry: Option<ProviderRetryView>,
    #[serde(default)]
    pub machine_wait: Option<MachineQuotaWaitView>,
    /// The server's sentence while the running attempt reconnects after a restart.
    #[serde(default)]
    pub reconnecting: Option<Message>,
    #[serde(default)]
    pub loop_paused: bool,
    pub opened_at: String,
    #[serde(default)]
    pub closed_at: Option<String>,
    #[serde(default)]
    pub attempts: Vec<AttemptSummaryView>,
    #[serde(default)]
    pub approval: Option<ApprovalView>,
    #[serde(default)]
    pub approval_decision: Option<ApprovalDecision>,
    #[serde(default)]
    pub run_again: Option<RunAgainView>,
    #[serde(default)]
    pub pull_request_url: Option<String>,
    #[serde(default)]
    pub failure_unresolved: bool,
    #[serde(default)]
    pub can: RunCan,
    #[serde(default)]
    pub pickable_outcomes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incomplete_workflow_run_ids: Option<Vec<u64>>,
}

impl RunSummaryView {
    /// Returns when this run was last active: `closed_at`, else the newest attempt's end or start
    /// time, else `opened_at`.
    pub fn activity_at(&self) -> &str {
        if let Some(closed) = self.closed_at.as_deref() {
            return closed;
        }
        if let Some(last) = self.attempts.last() {
            if let Some(ended) = last.ended_at.as_deref() {
                return ended;
            }
            return last.started_at.as_str();
        }
        self.opened_at.as_str()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptSummaryView {
    pub id: String,
    pub number: u64,
    pub worker: String,
    #[serde(default)]
    pub worker_access: Option<WorkerAccessView>,
    pub brain: AgentBrain,
    pub agent: String,
    #[serde(default)]
    pub operator_intervened: bool,
    pub started_at: String,
    #[serde(default)]
    pub outcome: Option<AttemptOutcomeView>,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub salvage: Option<Value>,
    #[serde(default)]
    pub start: Option<AttemptStartView>,
    #[serde(default)]
    pub reattached_at: Option<String>,
    /// The server's sentence about the restart that the attempt resumed after.
    #[serde(default)]
    pub reattached_line: Option<String>,
    #[serde(default)]
    pub out_of_memory: Option<OutOfMemoryKillsView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub id: String,
    pub item_key: String,
    #[serde(default)]
    pub item: Option<ItemRef>,
    #[serde(default)]
    pub issues: Vec<VerifiedIssueView>,
    #[serde(rename = "loop")]
    pub loop_name: String,
    pub repository: String,
    pub agent: String,
    pub agent_brain: AgentBrain,
    pub state: RunStateView,
    #[serde(default)]
    pub ci_wait: Option<CiHandoffView>,
    #[serde(default)]
    pub handoff: Option<HandedOffView>,
    #[serde(default)]
    pub upgrade_wait: Option<UpgradeWaitView>,
    #[serde(default)]
    pub reconnection: Option<ReconnectionView>,
    #[serde(default)]
    pub provider_retry: Option<ProviderRetryView>,
    #[serde(default)]
    pub machine_wait: Option<MachineQuotaWaitView>,
    /// The server's sentence while the running attempt reconnects after a restart.
    #[serde(default)]
    pub reconnecting: Option<Message>,
    #[serde(default)]
    pub loop_paused: bool,
    pub opened_at: String,
    #[serde(default)]
    pub closed_at: Option<String>,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub attempts: Vec<AttemptView>,
    #[serde(default)]
    pub approval: Option<ApprovalView>,
    #[serde(default)]
    pub approval_decision: Option<ApprovalDecision>,
    #[serde(default)]
    pub run_again: Option<RunAgainView>,
    #[serde(default)]
    pub result_message: Option<String>,
    #[serde(default)]
    pub pull_request_url: Option<String>,
    #[serde(default)]
    pub failure_unresolved: bool,
    #[serde(default)]
    pub can: RunCan,
    #[serde(default)]
    pub pickable_outcomes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incomplete_workflow_run_ids: Option<Vec<u64>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptView {
    pub id: String,
    pub number: u64,
    pub worker: String,
    #[serde(default)]
    pub worker_access: Option<WorkerAccessView>,
    pub brain: AgentBrain,
    #[serde(default)]
    pub task: String,
    pub agent: String,
    #[serde(default)]
    pub operator_intervened: bool,
    pub started_at: String,
    #[serde(default)]
    pub outcome: Option<AttemptOutcomeView>,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub salvage: Option<Value>,
    #[serde(default)]
    pub start: Option<AttemptStartView>,
    #[serde(default)]
    pub reattached_at: Option<String>,
    /// The server's sentence about the restart that the attempt resumed after.
    #[serde(default)]
    pub reattached_line: Option<String>,
    #[serde(default)]
    pub out_of_memory: Option<OutOfMemoryKillsView>,
}

/// Notice identifying the operator's personal GitHub token used by a run's attempts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonalTokenNotice {
    pub login: String,
    pub permissions: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDetailView {
    pub run: RunView,
    #[serde(default)]
    pub agent_definition_changed: bool,
    #[serde(default)]
    pub event_dedup_key: String,
    #[serde(default)]
    pub event_payload: Value,
    #[serde(default)]
    pub transcript: Vec<TranscriptEventView>,
    #[serde(default)]
    pub session_state: Vec<TranscriptEventView>,
    #[serde(default)]
    pub earlier_transcript: Vec<EarlierTranscriptCursor>,
    #[serde(default)]
    pub worker: Option<String>,
    #[serde(default)]
    pub settled_item_state: Option<String>,
    pub duration: RunDurationView,
    pub usage: RunUsageView,
    #[serde(default)]
    pub unconfirmed_stop: Option<UnconfirmedStopView>,
    #[serde(default)]
    pub machine: Option<MachineView>,
    #[serde(default)]
    pub personal_token: Option<PersonalTokenNotice>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierTranscriptCursor {
    pub attempt_id: String,
    pub before: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDurationView {
    #[serde(default)]
    pub ended_millis: u64,
    pub running_since: Option<String>,
    #[serde(default)]
    pub unmeasured: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunUsageView {
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub pools: Vec<RunPoolUsageView>,
    #[serde(default)]
    pub sessions: Vec<SessionUsageView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RunPoolUsageView {
    pub pool: String,
    pub label: String,
    pub tokens: u64,
    pub cost: Option<CostView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptEventView {
    pub sequence: u64,
    pub attempt_id: String,
    pub received_at: String,
    pub direction: String,
    #[serde(default)]
    pub target: Option<Value>,
    #[serde(default)]
    pub operator: Option<String>,
    pub payload: Value,
}

impl TranscriptEventView {
    pub fn payload_tag(&self) -> &str {
        self.payload
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown")
    }

    pub fn session_event(&self) -> Option<&Value> {
        if self.payload_tag() == "SessionEvent" {
            self.payload.get("event")
        } else {
            None
        }
    }

    pub fn session_event_tag(&self) -> Option<&str> {
        self.session_event()?.get("_tag")?.as_str()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn run_detail_and_summary_keep_incomplete_workflow_ids() {
        let wire = json!({
            "id": "run-1", "itemKey": "acme/repo#1", "loop": "main/test",
            "repository": "acme/repo", "agent": "builder", "agentBrain": {},
            "state": "Failed", "openedAt": "2026-12-08T10:00:00Z",
            "incompleteWorkflowRunIds": [12345678901_u64, 42]
        });
        let run: RunView = serde_json::from_value(wire.clone()).expect("detail");
        let summary: RunSummaryView = serde_json::from_value(wire).expect("summary");
        let ids = Some(vec![12345678901, 42]);
        assert_eq!(run.incomplete_workflow_run_ids, ids);
        assert_eq!(summary.incomplete_workflow_run_ids, ids);
    }

    #[test]
    fn result_parts_strips_outcome_and_awaiting_ci_markers() {
        assert_eq!(
            result_parts("[usine:outcome findings]\nTwo findings.\n\n- one\n- two"),
            ResultParts {
                outcome: Some("findings".to_owned()),
                ci_wait: None,
                text: "Two findings.\n\n- one\n- two".to_owned(),
                headline: "Two findings.".to_owned(),
                rest: "- one\n- two".to_owned(),
            }
        );

        assert_eq!(
            result_parts(
                "Pushed the fix.\n\n[usine:awaiting-ci]\n{\"pull_request\":7,\"head\":\"abc\",\"on_green\":[{\"item\":7,\"add\":[\"ready\"],\"remove\":[\"wip\"]}]}"
            ),
            ResultParts {
                outcome: None,
                ci_wait: Some(ResultCiWait {
                    pull_request: 7,
                    head: "abc".to_owned(),
                    on_green: vec![CiLabelMutationView {
                        item: 7,
                        add: vec!["ready".to_owned()],
                        remove: vec!["wip".to_owned()],
                        ..CiLabelMutationView::default()
                    }],
                }),
                text: "Pushed the fix.".to_owned(),
                headline: "Pushed the fix.".to_owned(),
                rest: String::new(),
            }
        );

        let bound_handoff: CiHandoffView = serde_json::from_str(
            r##"{
                "pullRequest": 1679,
                "head": "deadbeef1234",
                "fixLoop": "fix-ci",
                "timeoutSeconds": 1800,
                "onGreen": [
                    {
                        "effect": "github.labels",
                        "args": { "item": 1679, "add": ["ready-for-review"], "remove": ["agent-in-progress"] }
                    },
                    {
                        "effect": "webhook.post",
                        "target": { "source": "github", "key": "pr:1679", "label": "#1679", "url": "https://github.com/acme/app/pull/1679" },
                        "args": { "endpoint": "notify" }
                    }
                ],
                "loopLabels": "recorded"
            }"##,
        )
        .expect("CiHandoff with BoundEffect entries must decode");
        assert_eq!(bound_handoff.on_green.len(), 2);
        assert_eq!(
            bound_handoff.on_green[0].effect.as_deref(),
            Some("github.labels")
        );
        assert_eq!(
            bound_handoff.on_green[1].effect.as_deref(),
            Some("webhook.post")
        );
        assert_eq!(bound_handoff.loop_labels.as_deref(), Some("recorded"));

        assert_eq!(
            result_parts("[usine:awaiting-ci]"),
            ResultParts {
                outcome: None,
                ci_wait: None,
                text: String::new(),
                headline: String::new(),
                rest: String::new(),
            }
        );

        assert_eq!(
            result_parts(
                "[usine:outcome ready-to-merge]\nLooks good.\n\n[usine:awaiting-ci]\n{\"pull_request\":7}"
            ),
            ResultParts {
                outcome: Some("ready-to-merge".to_owned()),
                ci_wait: None,
                text: "Looks good.".to_owned(),
                headline: "Looks good.".to_owned(),
                rest: String::new(),
            }
        );

        assert_eq!(
            result_parts("Rebased onto main."),
            ResultParts {
                outcome: None,
                ci_wait: None,
                text: "Rebased onto main.".to_owned(),
                headline: "Rebased onto main.".to_owned(),
                rest: String::new(),
            }
        );
    }

    #[test]
    fn run_verdict_and_loop_short_name_match_web_rules() {
        assert_eq!(
            run_verdict("Succeeded", Some("ready-to-merge")),
            RunVerdict {
                label: "Ready to merge".to_owned(),
                state: "outcome",
                quiet: false,
            }
        );
        assert_eq!(
            run_verdict("Succeeded", None),
            RunVerdict {
                label: "Done".to_owned(),
                state: "Succeeded",
                quiet: true,
            }
        );
        assert_eq!(
            run_verdict("Failed", None),
            RunVerdict {
                label: "Failed".to_owned(),
                state: "Failed",
                quiet: true,
            }
        );
        assert_eq!(
            run_verdict("Waiting", None),
            RunVerdict {
                label: "Waiting for approval".to_owned(),
                state: "needs-you",
                quiet: false,
            }
        );
        assert_eq!(
            run_verdict("AwaitingCi", None),
            RunVerdict {
                label: "Waiting for CI".to_owned(),
                state: "AwaitingCi",
                quiet: false,
            }
        );
        assert_eq!(
            run_verdict("HandedOff", None),
            RunVerdict {
                label: "Handed off".to_owned(),
                state: "HandedOff",
                quiet: false,
            }
        );
        assert_eq!(loop_short_name("core/implement"), "implement");
        assert_eq!(loop_short_name("standalone"), "standalone");
    }

    #[test]
    fn github_changes_and_run_text_page_deserialize_from_wire() {
        let changes: RunGitHubChangesView = serde_json::from_value(json!({
            "attempts": [{
                "attemptId": "att-1",
                "changes": [
                    { "_tag": "LabelAdded", "at": "2026-12-09T01:00:00Z", "label": { "name": "ready", "color": "0e8a16", "description": null } },
                    { "_tag": "LabelRemoved", "at": "2026-12-09T01:00:01Z", "label": { "name": "wip", "color": null, "description": null } },
                    { "_tag": "Commented", "at": "2026-12-09T01:00:02Z", "url": "https://github.com/acme/repo/issues/1#issuecomment-1" },
                    { "_tag": "Reviewed", "at": "2026-12-09T01:00:03Z", "url": "https://github.com/acme/repo/pull/2#pullrequestreview-1", "state": "APPROVED" },
                    { "_tag": "BoardMoved", "at": "2026-12-09T01:00:04Z", "fromLane": "Todo", "toLane": "Doing" },
                    { "_tag": "LoopLabelsChanged", "at": "2026-12-09T01:00:05Z", "moment": "start", "added": [{ "name": "active", "color": null, "description": null }], "removed": [] },
                    { "_tag": "LoopLabelsChanged", "at": "2026-12-09T01:00:05Z", "applicationId": 41, "moment": "succeeded", "target": "acme/repo#1", "added": [{ "name": "done", "color": "0e8a16", "description": null }], "removed": [] },
                    { "_tag": "EffectApplied", "at": "2026-12-09T01:00:05Z", "applicationId": 42, "effect": "slack.notify", "moment": "ci_green", "target": "acme/repo#2", "origin": "ci", "state": "applied", "failure": null },
                    { "_tag": "ToolAction", "at": "2026-12-09T01:00:06Z", "applicationId": 43, "tool": "slack.post", "args": { "channel": "#eng", "text": "Ready" }, "state": "failed", "failure": "HTTP 403" },
                    { "_tag": "FutureChange", "at": "2026-12-09T01:00:07Z" }
                ]
            }]
        }))
        .expect("github changes");
        assert_eq!(changes.attempts.len(), 1);
        assert_eq!(changes.attempts[0].changes.len(), 10);
        assert!(
            matches!(changes.attempts[0].changes[4], GitHubChangeView::BoardMoved { ref from_lane, ref to_lane, .. } if from_lane == "Todo" && to_lane == "Doing")
        );
        assert!(matches!(
            changes.attempts[0].changes[5],
            GitHubChangeView::LoopLabelsChanged {
                application_id: None,
                target: None,
                ref moment,
                ..
            } if moment == "start"
        ));
        assert!(matches!(
            changes.attempts[0].changes[6],
            GitHubChangeView::LoopLabelsChanged {
                application_id: Some(41),
                target: Some(ref target),
                ref moment,
                ..
            } if moment == "succeeded" && target == "acme/repo#1"
        ));
        assert!(matches!(
            changes.attempts[0].changes[7],
            GitHubChangeView::EffectApplied {
                application_id: Some(42),
                ref effect,
                ref moment,
                target: Some(ref target),
                ref origin,
                ref state,
                failure: None,
                ..
            } if effect == "slack.notify" && moment == "ci_green" && target == "acme/repo#2" && origin == "ci" && state == "applied"
        ));
        assert!(matches!(
            changes.attempts[0].changes[8],
            GitHubChangeView::ToolAction {
                application_id: Some(43),
                ref tool,
                ref args,
                ref state,
                failure: Some(ref failure),
                ..
            } if tool == "slack.post" && args["channel"] == "#eng" && state == "failed" && failure == "HTTP 403"
        ));
        assert!(matches!(
            changes.attempts[0].changes[9],
            GitHubChangeView::Unknown
        ));

        let page: RunTextPageView = serde_json::from_value(json!({
            "runId": "run-1",
            "part": "task",
            "attemptId": null,
            "text": "Fix #1",
            "offset": 0,
            "length": 6,
            "nextOffset": null
        }))
        .expect("run text page");
        assert_eq!(page.run_id, "run-1");
        assert_eq!(page.part, "task");
        assert_eq!(page.text, "Fix #1");
        assert_eq!(page.next_offset, None);
    }

    #[test]
    fn failure_view_deserializes_all_variants_and_formats_messages() {
        let cfg: FailureView = serde_json::from_value(json!({
            "_tag": "ConfigurationFailure",
            "agent": "builder",
            "harness": "harness-a",
            "model": "model-x",
            "message": "Unknown model."
        }))
        .expect("cfg failure");
        assert!(!cfg.is_question());
        assert!(!cfg.is_operator_resolvable_tag());
        assert_eq!(cfg.short_reason(), "Agent configuration");
        assert!(
            cfg.display_message(Some("Harness A"))
                .contains("Harness A · model-x")
        );
        assert!(cfg.display_message(None).contains("harness-a · model-x"));

        let q: FailureView = serde_json::from_value(json!({
            "_tag": "QuestionFailure",
            "question": "Should we drop support?"
        }))
        .expect("question failure");
        assert!(q.is_question());
        assert!(q.is_operator_resolvable_tag());
        assert_eq!(q.display_message(None), "Should we drop support?");

        let runaway: FailureView = serde_json::from_value(json!({
            "_tag": "RunawayFailure",
            "ceiling": "wall-clock"
        }))
        .expect("runaway");
        assert_eq!(
            runaway.display_message(None),
            "Time limit reached: settings.max_attempt_minutes"
        );

        let budget: FailureView = serde_json::from_value(json!({
            "_tag": "ChildSessionBudgetFailure",
            "maxChildren": 4,
            "attemptedChildren": 5
        }))
        .expect("budget");
        assert_eq!(
            budget.display_message(None),
            "Child session budget of 4 used; child 5 did not start"
        );

        let unknown: FailureView =
            serde_json::from_value(json!({ "_tag": "FutureFailure", "foo": 1 }))
                .expect("unknown failure");
        assert_eq!(unknown, FailureView::Unknown);
    }

    #[test]
    fn attempt_outcome_and_session_usage_and_run_again_deserialize_cleanly() {
        let outcome: AttemptOutcomeView = serde_json::from_value(json!({
            "_tag": "Failed",
            "failure": { "_tag": "BlockedFailure", "message": "Needs credentials" },
            "report": "Partial work"
        }))
        .expect("failed outcome");
        assert_eq!(outcome.tag(), "Failed");
        assert!(
            outcome
                .failure()
                .is_some_and(FailureView::is_operator_resolvable_tag)
        );

        let future_outcome: AttemptOutcomeView =
            serde_json::from_value(json!({ "_tag": "FutureOutcome" })).expect("future outcome");
        assert_eq!(future_outcome, AttemptOutcomeView::Unknown);

        let usage: RunUsageView = serde_json::from_value(json!({
            "tokens": 1200,
            "pools": [],
            "sessions": [
                {
                    "attemptId": "att-1",
                    "session": {
                        "_tag": "ChildSession",
                        "id": "s-1",
                        "parentId": "p-1",
                        "agent": "builder",
                        "brain": { "harness": "h1", "model": "m1", "options": [] }
                    },
                    "pool": "default",
                    "tokens": 1200,
                    "cost": { "usd": 0.12, "estimate": false }
                },
                {
                    "attemptId": "att-1",
                    "session": { "_tag": "RoleSession", "id": "s-2", "role": "decision" },
                    "pool": "default",
                    "tokens": 100,
                    "cost": null
                },
                {
                    "attemptId": "att-1",
                    "session": { "_tag": "FutureSession", "id": "s-3" },
                    "pool": "default",
                    "tokens": 50,
                    "cost": null
                }
            ]
        }))
        .expect("run usage");
        assert_eq!(usage.sessions.len(), 3);
        assert!(matches!(
            usage.sessions[0].session,
            AgentSessionView::ChildSession { .. }
        ));
        assert!(matches!(
            usage.sessions[1].session,
            AgentSessionView::RoleSession { ref role, .. } if role == "decision"
        ));
        assert_eq!(usage.sessions[2].session, AgentSessionView::Unknown);

        let claimed: RunAgainResult = serde_json::from_value(json!({
            "_tag": "Claimed",
            "eventId": "ev-1",
            "runId": "run-2"
        }))
        .expect("claimed");
        assert!(matches!(claimed, RunAgainResult::Claimed { ref run_id, .. } if run_id == "run-2"));

        let blocked: RunAgainResult = serde_json::from_value(json!({
            "_tag": "CycleBlocked",
            "eventId": "ev-2",
            "ask": { "id": "ask-1", "limit": 3 }
        }))
        .expect("cycle blocked");
        assert!(
            matches!(blocked, RunAgainResult::CycleBlocked { ref event_id, .. } if event_id == "ev-2")
        );
    }
}
