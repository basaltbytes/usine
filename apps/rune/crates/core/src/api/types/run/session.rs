use super::super::ItemRef;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The ID of the option that holds the effort (`@usine/core/agent/brain::EFFORT_OPTION`).
pub const EFFORT_OPTION: &str = "effort";

/// An option that a brain sets (`@usine/api/brain::BrainOptionView`). The instance gives the labels.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainOptionView {
    pub id: String,
    pub label: String,
    /// A text, or whether the option is on.
    pub value: Value,
    pub value_label: String,
}

impl BrainOptionView {
    /// Returns the option of a brain with `effort`, which the catalog calls `value_label`.
    pub fn effort(effort: &str, value_label: &str) -> Self {
        Self {
            id: EFFORT_OPTION.to_owned(),
            label: "Effort".to_owned(),
            value: Value::from(effort),
            value_label: value_label.to_owned(),
        }
    }
}

/// Returns `model` and the label of the value of each of `options`, without a blank one. An option
/// that the brain leaves to the harness, such as an unset effort, isn't among them.
pub fn brain_parts<'a>(
    model: &'a str,
    options: impl IntoIterator<Item = &'a BrainOptionView>,
) -> Vec<&'a str> {
    let labels = options
        .into_iter()
        .map(|option| option.value_label.as_str());
    std::iter::once(model)
        .chain(labels)
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect()
}

/// A brain as the instance shows it (`@usine/api/brain::BrainView`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct AgentBrain {
    #[serde(default)]
    pub harness: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub options: Vec<BrainOptionView>,
}

impl AgentBrain {
    /// Returns the parts of a line about the brain: see [`brain_parts`].
    pub fn parts(&self) -> Vec<&str> {
        brain_parts(&self.model, &self.options)
    }

    /// Returns the model with its options in parentheses, such as `gpt-6.3-astra (High)`.
    pub fn model_and_options(&self) -> String {
        let options = brain_parts("", &self.options);
        if options.is_empty() {
            self.model.clone()
        } else {
            format!("{} ({})", self.model, options.join(", "))
        }
    }
}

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
            Self::OperatorRetry {
                operator: Some(login),
            } => format!("Retried by {login}"),
            Self::OperatorRetry { operator: None } => "Retried".to_owned(),
            Self::EditAndRetry {
                operator: Some(login),
            } => {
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
        brain: AgentBrain,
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
        brain: AgentBrain,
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
        brain: AgentBrain,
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

    pub fn brain(&self) -> Option<&AgentBrain> {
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
