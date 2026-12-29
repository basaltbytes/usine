use super::{
    ConfigFileError, ConfigurationEntityCan, ConfigurationRevisionCan, Deserialize, Serialize,
    Value,
};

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

/// A changed entity that the stored configuration still has, in a revision of the history.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ExistingEntityView {
    pub key: ConfigurationEntityKey,
    /// The project that the entity belongs to, or `None` for one of the whole instance.
    #[serde(default)]
    pub project: Option<String>,
}

/// One configuration entity read from `GET /api/configuration/entities/:kind/:identifier`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ConfigurationEntityView {
    pub key: ConfigurationEntityKey,
    pub value: Value,
    pub text: String,
    pub number: u64,
    #[serde(default)]
    pub quarantine: Option<ConfigFileError>,
    #[serde(default)]
    pub can: Option<ConfigurationEntityCan>,
}

/// One side of a form or source edit sent to the server for conversion.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(untagged)]
pub enum ConfigurationDraft {
    Form { value: Value },
    Source { text: String },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ConfigurationDraftView {
    pub key: ConfigurationEntityKey,
    pub value: Value,
    pub text: String,
    pub problems: Vec<ConfigProblem>,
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
