//! Configuration, entity, validation, and loop preview wire DTOs for `@usine/server`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    ConfigurationEntityCan, ConfigurationRevisionCan, LoopCan, MachineView, PermissionScope,
    PreflightCheckView, ProvisioningPauseView, WorkerCan, WorkerSlots,
};

/// The parsed instance configuration and runtime pause state from `GET /api/configuration`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationView {
    #[serde(default)]
    pub projects: Vec<ConfigProjectView>,
    #[serde(default)]
    pub bindings: Vec<RoleBindingView>,
    #[serde(default)]
    pub loops: Vec<LoopFileView>,
    #[serde(default)]
    pub quarantined_loops: Vec<QuarantinedLoopView>,
    #[serde(default)]
    pub agents: Vec<AgentConfigSummary>,
    #[serde(default)]
    pub invalid_agents: Vec<InvalidAgentView>,
    #[serde(default)]
    pub workers: Vec<WorkerConfigurationView>,
    #[serde(default)]
    pub removed_workers: Vec<RemovedWorkerView>,
    #[serde(default)]
    pub repositories: Vec<RepositoryConfigView>,
    #[serde(default)]
    pub settings: Option<InstanceSettingsView>,
}

/// A configured role binding linking a GitHub member ID to an instance or project role.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoleBindingView {
    pub name: String,
    pub member: u64,
    pub role: String,
    pub scope: PermissionScope,
}

/// An agent file excluded from the roster because loading or validation failed.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct InvalidAgentView {
    pub name: String,
    pub file: String,
    #[serde(default)]
    pub error: ConfigFileError,
}

/// Credential-injecting gateway settings attached to an SSH worker.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GatewayView {
    pub domain: String,
    pub destination: String,
    pub admin_port: u16,
    pub admin_token_env: String,
    #[serde(default)]
    pub llm_providers: Vec<String>,
}

/// Declared container overrides for attempts on an SSH worker with Docker.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerView {
    #[serde(default)]
    pub image: Option<String>,
    #[serde(default)]
    pub cpus: Option<f64>,
    #[serde(default)]
    pub memory_mib: Option<u64>,
    #[serde(default)]
    pub pids: Option<u64>,
    #[serde(default)]
    pub shm_size_mib: Option<u64>,
    #[serde(default)]
    pub tmpfs_size_mib: Option<u64>,
}

/// Effective container resource limits observed or derived by worker preflight.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContainerLimitsView {
    pub cpus: f64,
    pub memory_mib: u64,
    pub pids: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shm_size_mib: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tmpfs_size_mib: Option<u64>,
}

/// Latest preflight check result for one harness on a worker.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPreflightView {
    pub harness: String,
    pub check: PreflightCheckView,
}

/// A configured worker with its runtime slot usage, preflight checks, and machines.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerConfigurationView {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub max_concurrent_attempts: u64,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub destination: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub root: Option<String>,
    #[serde(default)]
    pub gateway: Option<GatewayView>,
    #[serde(default)]
    pub container: Option<ContainerView>,
    #[serde(default)]
    pub container_limits: Option<ContainerLimitsView>,
    #[serde(default)]
    pub provisioner: Option<Value>,
    #[serde(default)]
    pub machines: Vec<MachineView>,
    #[serde(default)]
    pub provisioning: Option<ProvisioningPauseView>,
    #[serde(default)]
    pub slots: Option<WorkerSlots>,
    #[serde(default)]
    pub prerequisites: Option<PreflightCheckView>,
    #[serde(default)]
    pub preflight_running: bool,
    #[serde(default)]
    pub harnesses: Vec<HarnessPreflightView>,
    #[serde(default)]
    pub findings: Vec<String>,
    #[serde(default)]
    pub can: Option<WorkerCan>,
}

/// A worker removed from configuration that still has running attempts draining.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemovedWorkerView {
    pub name: String,
    #[serde(default)]
    pub running: u64,
}

/// Response from `GET /api/workers`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkersResponse {
    #[serde(default)]
    pub workers: Vec<WorkerConfigurationView>,
    #[serde(default)]
    pub removed_workers: Vec<RemovedWorkerView>,
}

/// Response from `POST /api/workers/:worker/preflight`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerPreflightView {
    pub worker: String,
    #[serde(default)]
    pub prerequisites: Option<PreflightCheckView>,
    #[serde(default)]
    pub harnesses: Vec<HarnessPreflightView>,
    #[serde(default)]
    pub container_limits: Option<ContainerLimitsView>,
    #[serde(default)]
    pub findings: Vec<String>,
}

/// Configured supervisor role brain and readiness diagnostics inside [`InstanceSettingsView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SupervisorSettingsView {
    pub harness: String,
    pub model: String,
    pub effort: String,
    #[serde(default)]
    pub own_tools: Option<String>,
    #[serde(default)]
    pub unavailable: Option<String>,
}

/// OTLP tracing export settings inside [`InstanceSettingsView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TracingSettingsView {
    pub otlp_url: String,
    pub service_name: String,
}

/// Instance settings with defaults applied and secrets omitted (`SettingsView` on wire).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstanceSettingsView {
    #[serde(default)]
    pub ci_poll_interval: Option<u64>,
    #[serde(default)]
    pub poll_interval: Option<u64>,
    #[serde(default)]
    pub max_children: u64,
    #[serde(default)]
    pub max_attempt_minutes: Option<u64>,
    #[serde(default)]
    pub max_attempt_tokens: Option<u64>,
    #[serde(default)]
    pub max_background_wait_minutes: Option<u64>,
    #[serde(default)]
    pub allow_usage_credits: bool,
    #[serde(default)]
    pub output_retention_days: Option<u64>,
    #[serde(default)]
    pub web_pages: String,
    #[serde(default)]
    pub supervisor_placement: Option<String>,
    #[serde(default)]
    pub supervisor: Option<SupervisorSettingsView>,
    #[serde(default)]
    pub operator: Option<String>,
    #[serde(default)]
    pub webhooks: Option<String>,
    #[serde(default)]
    pub webhooks_public_url: Option<String>,
    #[serde(default)]
    pub last_hint_at: Option<String>,
    #[serde(default)]
    pub tracing: Option<TracingSettingsView>,
}

/// In-flight configuration save progress returned by `GET /api/configuration/writes`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationWriteProgress {
    #[serde(default)]
    pub save: Option<String>,
    pub expected: u64,
    pub step: String,
}

/// One revision header in a [`ConfigurationRevisionPage`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationRevisionSummary {
    pub number: u64,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub entities: Vec<ConfigurationEntityKey>,
}

/// Newest-first page of configuration revisions from `GET /api/configuration/revisions`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationRevisionPage {
    #[serde(default)]
    pub revisions: Vec<ConfigurationRevisionSummary>,
    #[serde(default)]
    pub next_before: Option<u64>,
}

/// Live GitHub repository label returned by `GET /api/configuration/labels/:repository`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryLabelView {
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// The underlying worker preflight failure behind an HTTP 409 `ReloadPreflightError`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "_tag")]
pub enum ReloadPreflightCause {
    WorkerCapabilityError {
        worker: String,
        capability: String,
        message: String,
    },
    ExecutorOperationError {
        operation: String,
        message: String,
    },
    CredentialUnavailableError {
        repository: String,
        message: String,
    },
    #[default]
    #[serde(other)]
    Unknown,
}

impl ReloadPreflightCause {
    pub fn message(&self) -> Option<&str> {
        match self {
            Self::WorkerCapabilityError { message, .. }
            | Self::ExecutorOperationError { message, .. }
            | Self::CredentialUnavailableError { message, .. } => Some(message.as_str()),
            Self::Unknown => None,
        }
    }
}

/// A project declaration included in [`ConfigurationView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigProjectView {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub repositories: Vec<String>,
    #[serde(default)]
    pub lanes: Vec<ConfigLaneView>,
    #[serde(default)]
    pub labels: Vec<DeclaredLabelView>,
    #[serde(default, alias = "release_branches")]
    pub release_branches: Vec<String>,
}

/// A board lane declared on a project in [`ConfigurationView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct ConfigLaneView {
    pub name: String,
    #[serde(default)]
    pub sources: Vec<ConfigLaneSourceView>,
}

/// A label or item-state source of a project lane.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ConfigLaneSourceView {
    Label { label: String },
    State { state: String },
}

/// A declared project label in [`ConfigurationView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct DeclaredLabelView {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// A file or entity validation diagnostic returned for quarantined loops or invalid entities.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigFileError {
    #[serde(rename = "_tag", default)]
    pub tag: String,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub details: Vec<ConfigProblem>,
}

impl ConfigFileError {
    /// Returns a non-empty summary suitable for operator display.
    pub fn display_message(&self) -> &str {
        if !self.message.trim().is_empty() {
            &self.message
        } else if !self.tag.trim().is_empty() {
            &self.tag
        } else {
            "Configuration validation failed"
        }
    }
}

/// A loop excluded from running because loading or validation failed.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct QuarantinedLoopView {
    pub name: String,
    pub file: String,
    #[serde(default)]
    pub error: ConfigFileError,
}

/// A parsed rostered agent summary in [`ConfigurationView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigSummary {
    pub name: String,
    #[serde(default)]
    pub file: String,
    pub harness: String,
    pub model: String,
    pub effort: String,
    #[serde(default)]
    pub persona: String,
    #[serde(default)]
    pub loops: Vec<String>,
}

/// A GitHub label's observed status in one repository.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LabelStateView {
    pub name: String,
    #[serde(rename = "onGitHub", default)]
    pub on_github: Option<bool>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub declared: bool,
    #[serde(default)]
    pub failure: Option<Value>,
}

/// A tagged lane source in a repository configuration view.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "_tag")]
pub enum RepositoryLaneSourceView {
    Label { label: LabelStateView },
    State { state: String },
}

/// A lane declared for a repository in [`ConfigurationView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct RepositoryLaneConfigView {
    pub name: String,
    #[serde(default)]
    pub sources: Vec<RepositoryLaneSourceView>,
}

/// A registered repository with its tags, lanes, declared labels, and matching loops.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryConfigView {
    pub name: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub lanes: Vec<RepositoryLaneConfigView>,
    #[serde(default)]
    pub declared_labels: Vec<LabelStateView>,
    #[serde(default)]
    pub loops: Vec<String>,
}

/// A loop's repository and registry tag selector as declared.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopSelectorView {
    #[serde(default)]
    pub repos: Option<Vec<String>>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// Labels added or removed at a single loop moment in [`LoopLabelsView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopLabelChangeView {
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
}

/// One named outcome of a loop in [`LoopLabelsView`].
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopOutcomeView {
    pub name: String,
    #[serde(default)]
    pub when: String,
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub remove: Vec<String>,
}

/// The label changes a loop applies across attempt and run moments.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopLabelsView {
    #[serde(default)]
    pub on_start: Option<LoopLabelChangeView>,
    #[serde(default)]
    pub on_question: Option<LoopLabelChangeView>,
    #[serde(default)]
    pub on_blocked: Option<LoopLabelChangeView>,
    #[serde(default)]
    pub outcomes: Vec<LoopOutcomeView>,
}

/// A parsed loop file with its runtime pause state.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopFileView {
    pub name: String,
    pub file: String,
    pub stream: String,
    pub condition: Option<String>,
    #[serde(default)]
    pub label: Vec<String>,
    #[serde(default)]
    pub without: Vec<String>,
    #[serde(default)]
    pub settings: serde_json::Map<String, Value>,
    #[serde(default)]
    pub backfill: Option<bool>,
    pub cron: Option<String>,
    pub time_zone: Option<String>,
    #[serde(default)]
    pub selector: Option<LoopSelectorView>,
    #[serde(default)]
    pub repositories: Vec<String>,
    pub approval: String,
    pub max_cycles: u64,
    pub permissions: String,
    #[serde(default)]
    pub priority: Option<Value>,
    #[serde(default)]
    pub check: Option<String>,
    pub step: String,
    pub agent: String,
    pub prompt: String,
    pub paused: bool,
    #[serde(default)]
    pub labels: Option<LoopLabelsView>,
    #[serde(default)]
    pub undeclared_labels: Vec<String>,
    #[serde(default)]
    pub undeclared_label_changes: Vec<String>,
    #[serde(default)]
    pub can: Option<LoopCan>,
}

impl LoopFileView {
    /// Returns the project slug prefix of a qualified loop name, or the full name if unqualified.
    pub fn project_prefix(&self) -> &str {
        self.name.split('/').next().unwrap_or(&self.name)
    }

    /// Returns the loop name without its `<project>/` prefix.
    pub fn short_name(&self) -> &str {
        self.name
            .split_once('/')
            .map(|(_, rest)| rest)
            .unwrap_or(&self.name)
    }

    /// Returns the schedule cron expression from either legacy `cron` or `settings.cron`.
    pub fn effective_cron(&self) -> Option<&str> {
        self.cron.as_deref().or_else(|| {
            self.settings
                .get("cron")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
    }

    /// Returns the schedule time zone from either legacy `timeZone` or `settings.tz`.
    pub fn effective_time_zone(&self) -> Option<&str> {
        self.time_zone.as_deref().or_else(|| {
            self.settings
                .get("tz")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
    }
}

// ---------------------------------------------------------------------------
// Configuration entity store, validation, and loop preview DTOs
// ---------------------------------------------------------------------------

/// The category and identifier that uniquely identify a stored configuration entity.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub struct ConfigurationEntityKey {
    pub kind: String,
    pub identifier: String,
}

impl ConfigurationEntityKey {
    /// Creates an entity key from a category `kind` and `identifier`.
    pub fn new(kind: impl Into<String>, identifier: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            identifier: identifier.into(),
        }
    }

    /// Returns `<kind>:<identifier>` for diagnostic display and map keys.
    pub fn as_key_string(&self) -> String {
        format!("{}:{}", self.kind, self.identifier)
    }
}

/// One configuration entity read from `GET /api/configuration/entities/:kind/:identifier`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ConfigurationEntityView {
    pub key: ConfigurationEntityKey,
    pub value: Value,
    pub text: String,
    pub number: u64,
    #[serde(default)]
    pub quarantine: Option<Value>,
    #[serde(default)]
    pub can: Option<ConfigurationEntityCan>,
}

/// Response from `GET /api/configuration/head`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ConfigurationHeadResponse {
    pub number: u64,
}

/// Request payload for `PUT /api/configuration/entities/:kind/:identifier`.
///
/// Exactly one of `value` or `text` must be populated; omitted optional fields are skipped during
/// serialization so strict `onExcessProperty: "error"` validation accepts the payload.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationReplacement {
    pub expected: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u64>,
}

/// Concurrency and attribution metadata for deleting or reverting configuration entities.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationWrite {
    pub expected: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save: Option<String>,
}

/// One entity change inside a [`ConfigurationRevisionView`] or [`ConfigurationRevisionDetailView`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationRevisionChange {
    pub key: ConfigurationEntityKey,
    #[serde(default)]
    pub before: Option<Value>,
    #[serde(default)]
    pub after: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_text: Option<String>,
}

/// Wire alias for a change entry with optional rendered file texts (`beforeText` / `afterText`).
pub type ConfigurationRevisionChangeView = ConfigurationRevisionChange;

/// Stored configuration revision returned by entity write and revision detail endpoints.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationRevisionView {
    pub number: u64,
    #[serde(default)]
    pub actor: Option<String>,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub entities: Vec<ConfigurationEntityKey>,
    #[serde(default)]
    pub changes: Vec<ConfigurationRevisionChange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can: Option<ConfigurationRevisionCan>,
}

/// Wire alias matching `@usine/api`'s `ConfigurationRevisionDetailView`.
pub type ConfigurationRevisionDetailView = ConfigurationRevisionView;

/// A field-level configuration validation diagnostic.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigProblem {
    #[serde(default)]
    pub path: Vec<Value>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u64>,
}

impl ConfigProblem {
    /// Converts each JSON path segment (string key or array index) into a string.
    pub fn path_strings(&self) -> Vec<String> {
        self.path
            .iter()
            .map(|seg| match seg {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect()
    }
}

/// A field-level validation diagnostic scoped to a specific configuration entity.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EntityConfigProblem {
    pub entity: ConfigurationEntityKey,
    #[serde(default)]
    pub path: Vec<Value>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<u64>,
}

impl EntityConfigProblem {
    /// Converts each JSON path segment (string key or array index) into a string.
    pub fn path_strings(&self) -> Vec<String> {
        self.path
            .iter()
            .map(|seg| match seg {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .collect()
    }

    /// Drops the entity wrapper to obtain a [`ConfigProblem`].
    pub fn to_config_problem(&self) -> ConfigProblem {
        ConfigProblem {
            path: self.path.clone(),
            message: self.message.clone(),
            expression: self.expression.clone(),
            position: self.position,
        }
    }
}

/// Request payload for `POST /api/configuration/loops/check`.
///
/// Exactly one of `value` or `text` must be populated.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopDraftRequest {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Response from `POST /api/configuration/loops/check`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct LoopCheckResponse {
    #[serde(default)]
    pub problems: Vec<ConfigProblem>,
}

/// Request payload for `POST /api/configuration/loops/preview`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPreviewRequest {
    pub name: String,
    pub value: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_key: Option<String>,
}

/// A stored GitHub issue or pull request matched during loop preview evaluation.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPreviewItem {
    pub item_key: String,
    pub repository: String,
    pub kind: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub state: String,
    pub priority: i64,
}

/// A prompt rendered against one matched item during loop preview evaluation.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPreviewPrompt {
    pub item_key: String,
    pub text: String,
}

/// A per-item evaluation or prompt-rendering failure reported during loop preview.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPreviewFailure {
    pub item_key: String,
    pub message: String,
}

/// Response from `POST /api/configuration/loops/preview`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LoopPreviewResponse {
    pub stream: String,
    #[serde(default)]
    pub items: Vec<LoopPreviewItem>,
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub prompt: Option<LoopPreviewPrompt>,
    #[serde(default)]
    pub repositories_without_items: Vec<String>,
    #[serde(default)]
    pub failures: Vec<LoopPreviewFailure>,
}

// ---------------------------------------------------------------------------
// Configuration capabilities & dynamic harness brand marks
// ---------------------------------------------------------------------------

/// A gradient stop in a server-supplied brand mark drawing.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MarkGradientStop {
    pub offset: f32,
    pub color: String,
}

/// Linear gradient fill in a brand mark drawing's `viewBox` coordinate space.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MarkLinearGradient {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub stops: Vec<MarkGradientStop>,
}

/// Fill style of one SVG path inside a [`MarkDrawing`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum MarkFill {
    Color(String),
    LinearGradient(MarkLinearGradient),
}

fn default_mark_opacity() -> f32 {
    1.0
}

fn default_mark_fill_rule() -> String {
    "nonzero".to_owned()
}

/// One filled SVG path inside a [`MarkDrawing`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkPath {
    pub d: String,
    pub fill: MarkFill,
    #[serde(default = "default_mark_opacity")]
    pub opacity: f32,
    #[serde(default = "default_mark_fill_rule")]
    pub fill_rule: String,
}

/// Vector artwork for one theme variant of a [`BrandMark`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkDrawing {
    pub view_box: [f32; 4],
    pub paths: Vec<MarkPath>,
}

/// Dark-theme rendering instructions for a [`BrandMark`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum MarkDarkVariant {
    Drawing(MarkDrawing),
    Mode(String),
}

/// Server-supplied vendor mark for a harness or provider (`@usine/core/agent/mark`).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BrandMark {
    pub light: MarkDrawing,
    pub dark: MarkDarkVariant,
}

impl BrandMark {
    /// Returns the drawing to render in a dark theme and whether it needs a light pill tile.
    pub fn dark_drawing(&self) -> (&MarkDrawing, bool) {
        match &self.dark {
            MarkDarkVariant::Drawing(d) => (d, false),
            MarkDarkVariant::Mode(m) if m == "light-on-tile" => (&self.light, true),
            MarkDarkVariant::Mode(_) => (&self.light, false),
        }
    }
}

/// Terminal resume command metadata for a harness returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeCommandView {
    pub command: String,
    #[serde(rename = "homeVariable", default)]
    pub home_variable: Option<String>,
    #[serde(default)]
    pub gateway: bool,
}

/// Billing pool descriptor declared by the harness catalog.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoolDescriptorView {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub billing: Option<String>,
    #[serde(default, deserialize_with = "deserialize_pool_windows")]
    pub windows: Vec<String>,
}

fn deserialize_pool_windows<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(s)) => {
            if s.is_empty() || s == "none" {
                Ok(Vec::new())
            } else {
                Ok(vec![s])
            }
        }
        Some(Value::Array(items)) => Ok(items
            .into_iter()
            .filter_map(|v| v.as_str().map(ToOwned::to_owned))
            .collect()),
        Some(other) => Err(serde::de::Error::custom(format!(
            "expected string or array for pool windows, got {other}"
        ))),
    }
}

/// Presentation metadata for one harness returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPresentationView {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub mark: Option<BrandMark>,
    #[serde(default)]
    pub handoff: Option<ResumeCommandView>,
    #[serde(default)]
    pub own_tools: Option<String>,
}

/// Model provider that a worker's API-key variables can name (`KeyedProviderView`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyedProviderView {
    pub id: String,
    pub label: String,
}

/// Descriptor for one loop trigger stream returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StreamCapabilityView {
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub condition: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub labels: bool,
    #[serde(default)]
    pub pull_request: bool,
    #[serde(default)]
    pub backfill: bool,
    #[serde(default)]
    pub loop_keys: Vec<String>,
}

/// Capabilities returned by `GET /api/configuration/capabilities`: supported harnesses,
/// supervisor-capable harnesses, reasoning efforts, harness marks/handoffs, billing pools,
/// form kinds, registered loop streams, worker kinds, and API-key providers.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationCapabilitiesView {
    #[serde(default)]
    pub harnesses: Vec<String>,
    #[serde(default)]
    pub harness_details: Vec<HarnessPresentationView>,
    #[serde(default)]
    pub supervisor_harnesses: Vec<String>,
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default)]
    pub pools: Vec<PoolDescriptorView>,
    #[serde(default)]
    pub form_kinds: Vec<String>,
    #[serde(default)]
    pub streams: Vec<StreamCapabilityView>,
    #[serde(default)]
    pub worker_kinds: Vec<String>,
    #[serde(default)]
    pub keyed_providers: Vec<KeyedProviderView>,
}

impl ConfigurationCapabilitiesView {
    pub fn harness(&self, id: &str) -> Option<&HarnessPresentationView> {
        self.harness_details.iter().find(|h| h.id == id)
    }

    pub fn pool(&self, id: &str) -> Option<&PoolDescriptorView> {
        self.pools.iter().find(|p| p.id == id)
    }

    pub fn pool_label<'a>(&'a self, id: &'a str) -> &'a str {
        self.pool(id).map_or(id, |p| p.label.as_str())
    }

    /// Returns the registered stream descriptor named `name`, if advertised by the server.
    pub fn stream(&self, name: &str) -> Option<&StreamCapabilityView> {
        self.streams.iter().find(|s| s.name == name)
    }

    /// Returns the server's registered issue item stream name (e.g. `"github.issue"`).
    pub fn issue_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "item" && !s.pull_request)
            .map(|s| s.name.as_str())
    }

    /// Returns the server's registered pull-request item stream name (e.g. `"github.pr"`).
    pub fn pr_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "item" && s.pull_request)
            .map(|s| s.name.as_str())
    }

    /// Returns the server's registered schedule stream name (e.g. `"schedule"`).
    pub fn schedule_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "none")
            .map(|s| s.name.as_str())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn capabilities_deserialize_pools_and_handoff_from_wire() {
        let caps: ConfigurationCapabilitiesView = serde_json::from_value(json!({
            "harnesses": ["harness-a"],
            "harnessDetails": [{
                "id": "harness-a",
                "label": "Harness A",
                "mark": null,
                "handoff": {
                    "command": "harness-a --resume",
                    "homeVariable": "HARNESS_A_HOME",
                    "gateway": true
                }
            }],
            "pools": [
                { "id": "apiKeys", "label": "API keys", "billing": "metered", "windows": "none" },
                { "id": "planA", "label": "Plan A", "billing": "plan", "windows": "together" },
                { "id": "planB", "label": "Plan B", "billing": "plan", "windows": ["primary", "secondary"] }
            ]
        }))
        .expect("deserialize capabilities");

        assert_eq!(caps.pools.len(), 3);
        assert!(caps.pools[0].windows.is_empty());
        assert_eq!(caps.pools[1].windows, vec!["together".to_owned()]);
        assert_eq!(
            caps.pools[2].windows,
            vec!["primary".to_owned(), "secondary".to_owned()]
        );
        assert_eq!(caps.pool_label("apiKeys"), "API keys");
        assert_eq!(caps.pool_label("unknownPool"), "unknownPool");

        let handoff = caps
            .harness("harness-a")
            .and_then(|h| h.handoff.as_ref())
            .expect("handoff");
        assert_eq!(handoff.command, "harness-a --resume");
        assert_eq!(handoff.home_variable.as_deref(), Some("HARNESS_A_HOME"));
        assert!(handoff.gateway);
    }

    #[test]
    fn full_configuration_workers_settings_and_history_deserialize_from_wire() {
        let cfg: ConfigurationView = serde_json::from_value(json!({
            "projects": [],
            "bindings": [{
                "name": "ada-admin",
                "member": 7,
                "role": "admin",
                "scope": { "_tag": "Instance" }
            }],
            "loops": [],
            "quarantinedLoops": [],
            "agents": [],
            "invalidAgents": [{
                "name": "broken",
                "file": "agents/broken.md",
                "error": { "_tag": "ConfigFileError", "file": "agents/broken.md", "stage": "parse", "message": "bad yaml" }
            }],
            "workers": [{
                "name": "build-1",
                "kind": "ssh",
                "maxConcurrentAttempts": 2,
                "paused": false,
                "destination": "usine@build-1",
                "port": 2222,
                "identityFile": "/keys/id_ed25519",
                "root": "/srv/usine",
                "gateway": {
                    "domain": "gw.internal",
                    "destination": "gw@gw.internal",
                    "adminPort": 7070,
                    "adminTokenEnv": "GW_TOKEN",
                    "llmProviders": ["primary"]
                },
                "container": {
                    "image": "ghcr.io/example/worker:latest",
                    "cpus": 1.5,
                    "memoryMib": 2048,
                    "pids": 256,
                    "shmSizeMib": 512,
                    "tmpfsSizeMib": 512
                },
                "containerLimits": {
                    "cpus": 1.5,
                    "memoryMib": 2048,
                    "pids": 256
                },
                "provisioner": null,
                "machines": [],
                "provisioning": null,
                "slots": { "capacity": 2, "leased": 1 },
                "prerequisites": { "_tag": "Passed", "checkedAt": "2026-12-10T00:00:00Z" },
                "preflightRunning": false,
                "harnesses": [{
                    "harness": "harness-a",
                    "check": { "_tag": "Passed", "checkedAt": "2026-12-10T00:00:00Z" }
                }],
                "findings": ["dmesg unreadable"]
            }],
            "removedWorkers": [{ "name": "old-worker", "running": 1 }],
            "repositories": [],
            "settings": {
                "pollInterval": 60,
                "maxChildren": 4,
                "maxAttemptMinutes": 30,
                "maxAttemptTokens": null,
                "maxBackgroundWaitMinutes": 5,
                "allowUsageCredits": true,
                "outputRetentionDays": 14,
                "webPages": "all",
                "supervisorPlacement": "container",
                "supervisor": {
                    "harness": "harness-a",
                    "model": "model-1",
                    "effort": "high",
                    "ownTools": "sandbox limits tools",
                    "unavailable": null
                },
                "operator": "ada",
                "webhooks": "off",
                "webhooksPublicUrl": null,
                "lastHintAt": null,
                "tracing": { "otlpUrl": "http://127.0.0.1:4318", "serviceName": "usine" }
            }
        }))
        .expect("deserialize full configuration");

        assert_eq!(cfg.bindings.len(), 1);
        assert_eq!(cfg.bindings[0].member, 7);
        assert_eq!(cfg.invalid_agents.len(), 1);
        assert_eq!(cfg.workers.len(), 1);
        assert_eq!(cfg.workers[0].port, Some(2222));
        assert_eq!(cfg.workers[0].harnesses[0].harness, "harness-a");
        assert_eq!(
            cfg.workers[0].container_limits.as_ref().map(|l| l.cpus),
            Some(1.5)
        );
        assert_eq!(cfg.removed_workers.len(), 1);
        let settings = cfg.settings.expect("settings");
        assert_eq!(settings.web_pages, "all");
        assert_eq!(
            settings.supervisor.as_ref().and_then(|s| s.own_tools.as_deref()),
            Some("sandbox limits tools")
        );
        assert_eq!(
            settings.tracing.as_ref().map(|t| t.service_name.as_str()),
            Some("usine")
        );

        let page: ConfigurationRevisionPage = serde_json::from_value(json!({
            "revisions": [{
                "number": 9,
                "actor": "ada",
                "time": "2026-12-10T10:00:00Z",
                "message": "Adjust worker",
                "entities": [{ "kind": "worker", "identifier": "build-1" }]
            }],
            "nextBefore": 8
        }))
        .expect("revision page");
        assert_eq!(page.revisions.len(), 1);
        assert_eq!(page.next_before, Some(8));

        let write_progress: ConfigurationWriteProgress = serde_json::from_value(json!({
            "save": "save-12345678",
            "expected": 9,
            "step": "worker-preflight"
        }))
        .expect("write progress");
        assert_eq!(write_progress.step, "worker-preflight");

        let label: RepositoryLabelView = serde_json::from_value(json!({
            "name": "ready",
            "color": "0e8a16",
            "description": null
        }))
        .expect("repo label");
        assert_eq!(label.color, "0e8a16");
        assert_eq!(label.description, None);
    }

    #[test]
    fn capabilities_streams_and_loop_settings_deserialize_from_plugin_wire() {
        let caps: ConfigurationCapabilitiesView = serde_json::from_value(json!({
            "harnesses": ["harness-a"],
            "streams": [
                {
                    "name": "github.issue",
                    "label": "issue",
                    "condition": "unless-labels",
                    "subject": "item",
                    "labels": true,
                    "pullRequest": false,
                    "backfill": true,
                    "loopKeys": ["labels", "ci"]
                },
                {
                    "name": "github.pr",
                    "label": "pull request",
                    "condition": "unless-labels",
                    "subject": "item",
                    "labels": true,
                    "pullRequest": true,
                    "backfill": true,
                    "loopKeys": ["labels", "ci", "check"]
                },
                {
                    "name": "schedule",
                    "label": "schedule",
                    "condition": "required",
                    "subject": "none",
                    "labels": false,
                    "pullRequest": false,
                    "backfill": false,
                    "loopKeys": ["ci"]
                }
            ]
        }))
        .expect("deserialize capabilities with streams");
        assert_eq!(caps.issue_stream_name(), Some("github.issue"));
        assert_eq!(caps.pr_stream_name(), Some("github.pr"));
        assert_eq!(caps.schedule_stream_name(), Some("schedule"));

        let lp: LoopFileView = serde_json::from_value(json!({
            "name": "usine/nightly",
            "file": "projects/usine/loops/nightly.md",
            "stream": "schedule",
            "condition": "true",
            "label": [],
            "without": [],
            "settings": { "cron": "0 4 * * *", "tz": "Europe/Paris" },
            "backfill": false,
            "approval": "none",
            "maxCycles": 1,
            "permissions": "read",
            "step": "audit",
            "agent": "reviewer",
            "prompt": "Audit nightly.",
            "paused": false
        }))
        .expect("deserialize LoopFileView with settings");
        assert_eq!(lp.effective_cron(), Some("0 4 * * *"));
        assert_eq!(lp.effective_time_zone(), Some("Europe/Paris"));
        assert_eq!(lp.backfill, Some(false));
    }
}
