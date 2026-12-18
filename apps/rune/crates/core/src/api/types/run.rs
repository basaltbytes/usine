//! Run summaries, run detail, attempts, failures, usage, and transcript event DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    CostView, ItemRef, MachineView, RunCan, RunStateView, UpgradeWaitView, VerifiedIssueView,
};

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct AgentBrain {
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
}

/// Wire alias matching `@usine/core`'s `BrainSpec`.
pub type BrainSpecView = AgentBrain;

/// One entry in `CiHandoff.onGreen`: either a `#1671` `BoundEffect` (`{ effect, target?, args }`)
/// or a legacy `CiLabelMutation` (`{ item, add, remove }`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiLabelMutationView {
    #[serde(default)]
    pub item: u64,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effect: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ItemRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiHandoffView {
    pub pull_request: u64,
    pub head: String,
    pub fix_loop: String,
    #[serde(default)]
    pub timeout_seconds: u64,
    #[serde(default)]
    pub on_green: Vec<CiLabelMutationView>,
    #[serde(default)]
    pub loop_labels: Option<String>,
    #[serde(default)]
    pub missing_labels_of: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandedOffView {
    pub reason: String,
    pub head: String,
    pub fix_loop: String,
    pub fix_run_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRetryView {
    pub next_attempt: u64,
    pub retry_at: String,
    pub message: String,
    #[serde(default)]
    pub tested_by_another_run: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineQuotaWaitView {
    pub worker: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSourceView {
    pub channel: String,
    #[serde(default)]
    pub approver: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalView {
    pub approved_at: String,
    #[serde(default)]
    pub source: Option<ApprovalSourceView>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAgainView {
    pub from: String,
    #[serde(default)]
    pub requested_by: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutOfMemoryProcessView {
    pub command: String,
    pub pid: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutOfMemoryKillsView {
    pub kills: u64,
    pub memory_mib: u64,
    #[serde(default)]
    pub processes: Vec<OutOfMemoryProcessView>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnconfirmedStopView {
    pub run_id: String,
    pub attempt_number: u64,
    pub worker: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum WorkerAccessView {
    Local,
    #[serde(rename_all = "camelCase")]
    Ssh {
        destination: String,
        #[serde(default)]
        port: Option<u16>,
    },
    #[serde(rename_all = "camelCase")]
    Provisioned {
        provider: String,
    },
    Sandbox,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum AttemptStartView {
    Event,
    OperatorRetry {
        #[serde(default)]
        operator: Option<String>,
    },
    EditAndRetry {
        #[serde(default)]
        operator: Option<String>,
    },
    InfraRetry,
    ProviderRetry,
    AfterRestart,
    #[serde(other)]
    Unknown,
}

impl AttemptStartView {
    /// Returns an operator-facing label explaining why the attempt started.
    pub fn label(&self) -> String {
        match self {
            Self::Event => "From the event".to_owned(),
            Self::OperatorRetry { operator: Some(login) } => format!("Retried by {login}"),
            Self::OperatorRetry { operator: None } => "Retried".to_owned(),
            Self::EditAndRetry { operator: Some(login) } => {
                format!("Edited and retried by {login}")
            }
            Self::EditAndRetry { operator: None } => "Edited and retried".to_owned(),
            Self::InfraRetry => "Retried after an infrastructure failure".to_owned(),
            Self::ProviderRetry => "Retried after a provider capacity refusal".to_owned(),
            Self::AfterRestart => "Started again after a restart".to_owned(),
            Self::Unknown => "Started".to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum AgentSessionView {
    #[serde(rename_all = "camelCase")]
    ParentSession {
        id: String,
        #[serde(default)]
        agent: String,
        #[serde(default)]
        brain: BrainSpecView,
        #[serde(default)]
        pool: Option<String>,
        #[serde(default)]
        endpoint: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ChildSession {
        id: String,
        #[serde(rename = "parentId", default)]
        parent_id: String,
        #[serde(default)]
        agent: String,
        #[serde(default)]
        brain: BrainSpecView,
        #[serde(default)]
        pool: Option<String>,
        #[serde(default)]
        endpoint: Option<String>,
        #[serde(rename = "gatewayCredential", default)]
        gateway_credential: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    RoleSession {
        id: String,
        #[serde(rename = "parentId", default)]
        parent_id: Option<String>,
        #[serde(default)]
        role: String,
        #[serde(default)]
        agent: String,
        #[serde(default)]
        brain: BrainSpecView,
        #[serde(default)]
        pool: Option<String>,
        #[serde(default)]
        endpoint: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

impl AgentSessionView {
    pub fn id(&self) -> Option<&str> {
        match self {
            Self::ParentSession { id, .. }
            | Self::ChildSession { id, .. }
            | Self::RoleSession { id, .. } => Some(id.as_str()),
            Self::Unknown => None,
        }
    }

    pub fn agent(&self) -> &str {
        match self {
            Self::ParentSession { agent, .. }
            | Self::ChildSession { agent, .. }
            | Self::RoleSession { agent, .. } => agent.as_str(),
            Self::Unknown => "",
        }
    }

    pub fn brain(&self) -> Option<&BrainSpecView> {
        match self {
            Self::ParentSession { brain, .. }
            | Self::ChildSession { brain, .. }
            | Self::RoleSession { brain, .. } => Some(brain),
            Self::Unknown => None,
        }
    }

    pub fn parent_id(&self) -> Option<&str> {
        match self {
            Self::ChildSession { parent_id, .. } if !parent_id.is_empty() => {
                Some(parent_id.as_str())
            }
            Self::RoleSession { parent_id, .. } => parent_id.as_deref(),
            _ => None,
        }
    }

    pub fn pool(&self) -> Option<&str> {
        match self {
            Self::ParentSession { pool, .. }
            | Self::ChildSession { pool, .. }
            | Self::RoleSession { pool, .. } => pool.as_deref(),
            Self::Unknown => None,
        }
    }

    pub fn endpoint(&self) -> Option<&str> {
        match self {
            Self::ParentSession { endpoint, .. }
            | Self::ChildSession { endpoint, .. }
            | Self::RoleSession { endpoint, .. } => endpoint.as_deref(),
            Self::Unknown => None,
        }
    }

    pub fn gateway_credential(&self) -> Option<&str> {
        match self {
            Self::ChildSession {
                gateway_credential, ..
            } => gateway_credential.as_deref(),
            _ => None,
        }
    }

    pub fn is_parent(&self) -> bool {
        matches!(self, Self::ParentSession { .. })
    }

    pub fn is_child(&self) -> bool {
        matches!(self, Self::ChildSession { .. })
    }
}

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

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum FailureView {
    GitHubPushFailure {
        #[serde(default)]
        message: String,
    },
    InfraFailure {
        #[serde(default)]
        message: String,
    },
    ProviderCapacityFailure {
        #[serde(default)]
        message: String,
    },
    DefectFailure {
        #[serde(default)]
        message: String,
    },
    AgentFailure {
        #[serde(default)]
        message: String,
    },
    ConfigurationFailure {
        #[serde(default)]
        agent: String,
        #[serde(default)]
        harness: String,
        #[serde(default)]
        model: String,
        #[serde(default)]
        message: String,
    },
    MissingLabelsFailure {
        #[serde(default)]
        labels: Vec<String>,
        #[serde(default)]
        message: String,
    },
    BlockedFailure {
        #[serde(default)]
        reason: String,
        #[serde(default)]
        message: String,
    },
    QuestionFailure {
        #[serde(default)]
        question: String,
        #[serde(default)]
        message: String,
    },
    RunawayFailure {
        #[serde(default)]
        ceiling: String,
        #[serde(default)]
        message: String,
    },
    ChildSessionBudgetFailure {
        #[serde(rename = "maxChildren", default)]
        max_children: u64,
        #[serde(rename = "attemptedChildren", default)]
        attempted_children: u64,
        #[serde(default)]
        message: String,
    },
    #[default]
    #[serde(other)]
    Unknown,
}

impl FailureView {
    pub fn is_question(&self) -> bool {
        matches!(self, Self::QuestionFailure { .. })
    }

    pub fn is_operator_resolvable_tag(&self) -> bool {
        matches!(
            self,
            Self::QuestionFailure { .. }
                | Self::BlockedFailure { .. }
                | Self::MissingLabelsFailure { .. }
        )
    }

    pub fn short_reason(&self) -> &'static str {
        match self {
            Self::GitHubPushFailure { .. } => "GitHub refused push",
            Self::InfraFailure { .. } => "Infrastructure failure",
            Self::ProviderCapacityFailure { .. } => "Provider at capacity",
            Self::DefectFailure { .. } => "Executor defect",
            Self::AgentFailure { .. } => "Agent failure",
            Self::ConfigurationFailure { .. } => "Agent configuration",
            Self::MissingLabelsFailure { .. } => "Labels not applied",
            Self::BlockedFailure { .. } => "Agent blocked",
            Self::QuestionFailure { .. } => "Question from the agent",
            Self::RunawayFailure { .. } => "Runaway guard",
            Self::ChildSessionBudgetFailure { .. } => "Child session budget exhausted",
            Self::Unknown => "Attempt failed",
        }
    }

    /// Formats the failure for operator display, using a dynamically resolved `harness_label`
    /// from `ConfigurationCapabilitiesView` when available.
    pub fn display_message(&self, harness_label: Option<&str>) -> String {
        match self {
            Self::GitHubPushFailure { message }
            | Self::InfraFailure { message }
            | Self::ProviderCapacityFailure { message }
            | Self::DefectFailure { message }
            | Self::AgentFailure { message } => message.clone(),
            Self::ConfigurationFailure {
                agent,
                harness,
                model,
                message,
            } => {
                let harness_name = harness_label
                    .filter(|label| !label.is_empty())
                    .unwrap_or(harness.as_str());
                format!(
                    "Agent {agent} ({harness_name} · {model}): {message} Edit agent {agent} and select Retry with current agent, or update {harness_name} on the worker and select Retry. Until then, or until you mark it resolved, the loop opens no run for the item."
                )
            }
            Self::MissingLabelsFailure { labels, message } => {
                if !message.is_empty() {
                    message.clone()
                } else if !labels.is_empty() {
                    format!("Labels not applied: {}", labels.join(", "))
                } else {
                    "Labels not applied".to_owned()
                }
            }
            Self::BlockedFailure { reason, message } => {
                if !message.is_empty() {
                    message.clone()
                } else {
                    reason.clone()
                }
            }
            Self::QuestionFailure { question, message } => {
                if !question.is_empty() {
                    question.clone()
                } else {
                    message.clone()
                }
            }
            Self::RunawayFailure { ceiling, message } => match ceiling.as_str() {
                "wall-clock" => "Time limit reached: settings.max_attempt_minutes".to_owned(),
                "tokens" => "Token limit reached: settings.max_attempt_tokens".to_owned(),
                _ if !message.is_empty() => message.clone(),
                _ => "Token limit reached: settings.max_attempt_tokens".to_owned(),
            },
            Self::ChildSessionBudgetFailure {
                max_children,
                attempted_children,
                message,
            } => {
                if *max_children == 0 && *attempted_children == 0 && !message.is_empty() {
                    message.clone()
                } else {
                    format!(
                        "Child session budget of {max_children} used; child {attempted_children} did not start"
                    )
                }
            }
            Self::Unknown => "Attempt failed".to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum AttemptOutcomeView {
    Succeeded {
        #[serde(default)]
        outcome: Option<String>,
    },
    Failed {
        #[serde(default)]
        failure: FailureView,
        #[serde(default)]
        report: Option<String>,
        #[serde(default)]
        outcome: Option<String>,
    },
    AwaitingCi,
    HandedOff,
    Canceled,
    #[serde(other)]
    Unknown,
}

impl AttemptOutcomeView {
    pub fn tag(&self) -> &'static str {
        match self {
            Self::Succeeded { .. } => "Succeeded",
            Self::Failed { .. } => "Failed",
            Self::AwaitingCi => "AwaitingCi",
            Self::HandedOff => "HandedOff",
            Self::Canceled => "Canceled",
            Self::Unknown => "Unknown",
        }
    }

    pub fn failure(&self) -> Option<&FailureView> {
        match self {
            Self::Failed { failure, .. } => Some(failure),
            _ => None,
        }
    }

    pub fn succeeded_outcome(&self) -> Option<&str> {
        match self {
            Self::Succeeded { outcome } => outcome.as_deref(),
            _ => None,
        }
    }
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
    pub provider_retry: Option<ProviderRetryView>,
    #[serde(default)]
    pub machine_wait: Option<MachineQuotaWaitView>,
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
    pub approval_reason: Option<String>,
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
    pub provider_retry: Option<ProviderRetryView>,
    #[serde(default)]
    pub machine_wait: Option<MachineQuotaWaitView>,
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
    pub approval_reason: Option<String>,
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

// ---------------------------------------------------------------------------
// Pure result & verdict helpers (parity with apps/web/src/lib/runs/result.ts)
// ---------------------------------------------------------------------------

/// Parsed CI wait payload embedded in `[usine:awaiting-ci]\n{...}`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct ResultCiWait {
    pub pull_request: u64,
    pub head: String,
    #[serde(default)]
    pub on_green: Vec<CiLabelMutationView>,
}

/// Parsed pieces of a run result message after stripping usine protocol markers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResultParts {
    pub outcome: Option<String>,
    pub ci_wait: Option<ResultCiWait>,
    pub text: String,
    pub headline: String,
    pub rest: String,
}

/// Concise verdict label and tone state for a run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunVerdict {
    pub label: String,
    pub state: &'static str,
    pub quiet: bool,
}

/// Strips `[usine:outcome <slug>]` and `[usine:awaiting-ci]\n{...}` protocol markers from a run's
/// result message, returning the outcome, optional CI wait details, full text, first paragraph,
/// and remaining paragraphs.
pub fn result_parts(raw: &str) -> ResultParts {
    let (outcome, without_outcome) = strip_outcome_marker(raw);
    let (ci_wait, text) = strip_ci_wait_marker(&without_outcome);
    let (headline, rest) = match text.split_once("\n\n") {
        Some((head, tail)) => (head.to_owned(), tail.trim().to_owned()),
        None => (text.clone(), String::new()),
    };
    ResultParts {
        outcome,
        ci_wait,
        text,
        headline,
        rest,
    }
}

/// Returns the run's verdict from a [`RunStateView`], using the server-provided state label for
/// unknown future states.
pub fn run_verdict_view(run_state: &RunStateView, outcome: Option<&str>) -> RunVerdict {
    let mut verdict = run_verdict(run_state.as_str(), outcome);
    if verdict.state == "Unknown" {
        verdict.label = run_state.label_text();
    }
    verdict
}

/// Returns the run's verdict: its named outcome if it succeeded with one, else its lifecycle state.
pub fn run_verdict(run_state: &str, outcome: Option<&str>) -> RunVerdict {
    match run_state {
        "Succeeded" => match outcome.filter(|slug| !slug.trim().is_empty()) {
            Some(slug) => RunVerdict {
                label: sentence_case_slug(slug),
                state: "outcome",
                quiet: false,
            },
            None => RunVerdict {
                label: "Done".to_owned(),
                state: "Succeeded",
                quiet: true,
            },
        },
        "Waiting" => RunVerdict {
            label: "Waiting for approval".to_owned(),
            state: "needs-you",
            quiet: false,
        },
        "AwaitingCi" => RunVerdict {
            label: "Waiting for CI".to_owned(),
            state: "AwaitingCi",
            quiet: false,
        },
        "HandedOff" => RunVerdict {
            label: "Handed off".to_owned(),
            state: "HandedOff",
            quiet: false,
        },
        "Pending" => RunVerdict {
            label: "Pending".to_owned(),
            state: "Pending",
            quiet: false,
        },
        "Queued" => RunVerdict {
            label: "Queued".to_owned(),
            state: "Queued",
            quiet: false,
        },
        "Running" => RunVerdict {
            label: "Running".to_owned(),
            state: "Running",
            quiet: false,
        },
        "Failed" => RunVerdict {
            label: "Failed".to_owned(),
            state: "Failed",
            quiet: true,
        },
        "Canceled" => RunVerdict {
            label: "Canceled".to_owned(),
            state: "Canceled",
            quiet: false,
        },
        other => RunVerdict {
            label: other.to_owned(),
            state: "Unknown",
            quiet: false,
        },
    }
}

/// Returns the unqualified loop name (the segment after `/`), or the full string if unqualified.
pub fn loop_short_name(loop_name: &str) -> &str {
    loop_name
        .split_once('/')
        .map(|(_, short)| short)
        .unwrap_or(loop_name)
}

fn sentence_case_slug(slug: &str) -> String {
    let words = slug.replace(['-', '_'], " ");
    let mut chars = words.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(words.len());
    for upper in first.to_uppercase() {
        out.push(upper);
    }
    out.push_str(chars.as_str());
    out
}

fn strip_outcome_marker(raw: &str) -> (Option<String>, String) {
    const PREFIX: &str = "[usine:outcome ";
    for start in line_start_offsets(raw) {
        let rest = &raw[start..];
        let Some(after_prefix) = rest.strip_prefix(PREFIX) else {
            continue;
        };
        let Some(close_rel) = after_prefix.find(']') else {
            continue;
        };
        let slug = &after_prefix[..close_rel];
        if slug.is_empty()
            || !slug
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            continue;
        }
        let after_bracket = start + PREFIX.len() + close_rel + 1;
        let ws_len: usize = raw[after_bracket..]
            .chars()
            .take_while(|c| c.is_whitespace())
            .map(char::len_utf8)
            .sum();
        let end = after_bracket + ws_len;
        let mut stripped = String::with_capacity(raw.len() - (end - start));
        stripped.push_str(&raw[..start]);
        stripped.push_str(&raw[end..]);
        return (Some(slug.to_owned()), stripped);
    }
    (None, raw.to_owned())
}

fn strip_ci_wait_marker(raw: &str) -> (Option<ResultCiWait>, String) {
    const TAG: &str = "[usine:awaiting-ci]";
    for start in line_start_offsets(raw) {
        let rest = &raw[start..];
        if !rest.starts_with(TAG) {
            continue;
        }
        let after_tag = start + TAG.len();
        let line_end = raw[after_tag..]
            .find('\n')
            .map_or(raw.len(), |rel| after_tag + rel);
        let same_line_tail = raw[after_tag..line_end].trim_end_matches('\r');
        let trimmed_tail = same_line_tail.trim();

        let (json_slice, remove_end) = if trimmed_tail.is_empty() {
            if line_end < raw.len() {
                let next_start = line_end + 1;
                let next_end = raw[next_start..]
                    .find('\n')
                    .map_or(raw.len(), |rel| next_start + rel);
                let next_line = raw[next_start..next_end]
                    .trim_end_matches('\r')
                    .trim_end();
                if next_line.starts_with('{') && next_line.ends_with('}') {
                    (Some(next_line), next_end)
                } else {
                    (None, line_end)
                }
            } else {
                (None, line_end)
            }
        } else if trimmed_tail.starts_with('{') && trimmed_tail.ends_with('}') {
            (Some(trimmed_tail), line_end)
        } else {
            continue;
        };

        let ci_wait = json_slice.and_then(|json| serde_json::from_str::<ResultCiWait>(json).ok());
        let mut stripped = String::with_capacity(raw.len() - (remove_end - start));
        stripped.push_str(&raw[..start]);
        stripped.push_str(&raw[remove_end..]);
        return (ci_wait, stripped.trim().to_owned());
    }
    (None, raw.trim().to_owned())
}

fn line_start_offsets(raw: &str) -> impl Iterator<Item = usize> + '_ {
    std::iter::once(0).chain(raw.match_indices('\n').map(|(idx, _)| idx + 1))
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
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
        assert!(matches!(changes.attempts[0].changes[4], GitHubChangeView::BoardMoved { ref from_lane, ref to_lane, .. } if from_lane == "Todo" && to_lane == "Doing"));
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
        assert!(matches!(changes.attempts[0].changes[9], GitHubChangeView::Unknown));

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
        assert!(cfg.display_message(Some("Harness A")).contains("Harness A · model-x"));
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
        assert!(outcome.failure().is_some_and(FailureView::is_operator_resolvable_tag));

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
                        "brain": { "harness": "h1", "model": "m1", "effort": "high" }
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
        assert!(matches!(blocked, RunAgainResult::CycleBlocked { ref event_id, .. } if event_id == "ev-2"));
    }
}
