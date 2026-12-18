use super::*;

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
        label: crate::api::types::LabelView,
    },
    LabelRemoved {
        at: String,
        label: crate::api::types::LabelView,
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
        added: Vec<crate::api::types::LabelView>,
        #[serde(default)]
        removed: Vec<crate::api::types::LabelView>,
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
