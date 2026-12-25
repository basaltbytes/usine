//! Supervisor conversation, turn, permission request, and live event DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Attachment, AuthMember, Message, Place, RanOn};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ConversationStatusView {
    pub state: String,
    pub reason: Option<String>,
    pub placement: Option<String>,
    pub tools: Option<String>,
    pub refusal: Option<String>,
}

impl ConversationStatusView {
    pub fn is_ready(&self) -> bool {
        self.state == "ready"
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ConversationListResponse {
    #[serde(default)]
    pub conversations: Vec<ConversationListEntry>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationListEntry {
    pub conversation: ConversationRecord,
    pub last_turn: Option<TurnView>,
    /// Whether any turn runs. An instance from before this field leaves it out.
    #[serde(default)]
    pub running: bool,
    pub last_message: u64,
    pub last_activity: String,
    pub preview: String,
    pub unread: Option<bool>,
    /// `None` for a credential without a member, which has no archive. The server always sends the
    /// field, so a response without it doesn't decode.
    #[serde(deserialize_with = "Option::deserialize")]
    pub archived: Option<bool>,
}

impl ConversationListEntry {
    /// Whether the supervisor answers now, also while a later message waits. A turn that waits in a
    /// queue or for a computer doesn't count.
    pub fn is_running(&self) -> bool {
        let turn = self.last_turn.as_ref();
        self.running || turn.is_some_and(|turn| turn.parsed_state().is_running())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRecord {
    pub id: String,
    pub title: String,
    pub scope: Value,
    pub anchor: Option<Value>,
    pub created_by: String,
    pub created_at: String,
    /// Where the conversation's next turns run.
    #[serde(default)]
    pub place: Place,
}

impl ConversationRecord {
    /// Returns the project slug when this conversation is project-scoped, or `None` for instance scope.
    pub fn project_scope(&self) -> Option<&str> {
        if self.scope.get("_tag").and_then(Value::as_str) == Some("Project") {
            self.scope.get("project").and_then(Value::as_str)
        } else {
            None
        }
    }

    /// Returns `true` when this conversation is scoped to the whole instance.
    pub fn is_instance_scope(&self) -> bool {
        self.project_scope().is_none()
    }

    /// Returns the anchor's opaque `kind` when an anchor is attached.
    pub fn anchor_kind(&self) -> Option<&str> {
        self.anchor
            .as_ref()
            .and_then(|a| a.get("kind"))
            .and_then(Value::as_str)
    }

    /// Returns the anchor's opaque `reference` when an anchor is attached.
    pub fn anchor_reference(&self) -> Option<&str> {
        self.anchor
            .as_ref()
            .and_then(|a| a.get("reference"))
            .and_then(Value::as_str)
    }
}

/// A repository whose source a supervisor turn read, at the commit SHA it read.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct TurnSourceView {
    pub repository: String,
    pub revision: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ConversationView {
    pub conversation: ConversationRecord,
    #[serde(default)]
    pub messages: Vec<ConversationMessageView>,
    #[serde(default)]
    pub turns: Vec<TurnView>,
    #[serde(default)]
    pub requests: Vec<PermissionRequestView>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessageView {
    pub conversation: String,
    pub sequence: u64,
    pub turn: String,
    pub format: String,
    pub body: Value,
    pub created_at: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automatic: Option<bool>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub sources: Vec<TurnSourceView>,
    #[serde(default)]
    pub reports: Option<String>,
}

impl ConversationMessageView {
    pub fn body_text(&self) -> String {
        self.caption()
            .map(str::to_owned)
            .unwrap_or_else(|| serde_json::to_string_pretty(&self.body).unwrap_or_default())
    }

    fn caption(&self) -> Option<&str> {
        self.body.as_str().or_else(|| {
            self.body.get("attachments")?.as_array()?;
            self.body.get("text")?.as_str()
        })
    }

    pub fn attachments(&self) -> Vec<Attachment> {
        self.body
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|file| Attachment::deserialize(file).ok())
            .collect()
    }

    /// Returns the Markdown text or caption.
    pub fn markdown_body(&self) -> Option<&str> {
        if self.format == "markdown" {
            self.caption()
        } else {
            None
        }
    }
}

/// Typed failure payload recorded on a failed supervisor turn (`@usine/core/conversation::TurnFailure`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TurnFailureView {
    Interrupted,
    TurnError {
        message: String,
    },
    /// The harness's usage limit, and when it resets if the harness said so.
    LimitReached {
        message: String,
        resets_at: Option<String>,
    },
    Unknown(String),
}

impl TurnFailureView {
    pub fn from_value(value: &Value) -> Self {
        let tag = value
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown");
        match tag {
            "Interrupted" => Self::Interrupted,
            "TurnError" => Self::TurnError {
                message: str_field(value, "message"),
            },
            "LimitReached" => Self::LimitReached {
                message: str_field(value, "message"),
                resets_at: value
                    .get("resetsAt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            },
            other => Self::Unknown(other.to_owned()),
        }
    }

    pub fn tag(&self) -> &str {
        match self {
            Self::Interrupted => "Interrupted",
            Self::TurnError { .. } => "TurnError",
            Self::LimitReached { .. } => "LimitReached",
            Self::Unknown(tag) => tag.as_str(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    pub total_tokens: u64,
    pub cost_usd: Option<f64>,
    pub breakdown: Option<TokenBreakdown>,
    pub context: Option<ContextUsage>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenBreakdown {
    pub input: u64,
    pub cached_input: u64,
    pub cache_write: u64,
    pub output: u64,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ContextUsage {
    pub used: u64,
    pub window: u64,
}

/// Typed state machine for a supervisor conversation turn (`@usine/core/conversation::TurnState`).
#[derive(Clone, Debug, PartialEq)]
pub enum TurnStateView {
    Queued,
    /// The turn hasn't started: its member's computer can't take it yet.
    Waiting {
        computer: String,
        name: String,
        since: String,
        /// Whether the computer is connected and has no place for another turn.
        full: bool,
    },
    Running {
        started_at: String,
    },
    Succeeded {
        usage: Option<TurnUsage>,
        started_at: String,
        ended_at: String,
        session: Option<Value>,
    },
    Failed {
        usage: Option<TurnUsage>,
        started_at: String,
        ended_at: String,
        failure: TurnFailureView,
    },
    Canceled {
        usage: Option<TurnUsage>,
        started_at: Option<String>,
        ended_at: String,
        by: String,
    },
    Unknown(String),
}

impl TurnStateView {
    pub fn usage(self) -> Option<TurnUsage> {
        match self {
            Self::Succeeded { usage, .. }
            | Self::Failed { usage, .. }
            | Self::Canceled { usage, .. } => usage,
            _ => None,
        }
    }

    pub fn from_value(value: &Value) -> Self {
        let tag = value
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown");
        let usage = || TurnUsage::deserialize(value.get("usage")?).ok();
        match tag {
            "Queued" => Self::Queued,
            "Waiting" => Self::Waiting {
                computer: str_field(value, "computer"),
                name: str_field(value, "name"),
                since: str_field(value, "since"),
                full: value.get("full").and_then(Value::as_bool).unwrap_or(false),
            },
            "Running" => Self::Running {
                started_at: str_field(value, "startedAt"),
            },
            "Succeeded" => Self::Succeeded {
                usage: usage(),
                started_at: str_field(value, "startedAt"),
                ended_at: str_field(value, "endedAt"),
                session: value.get("session").filter(|v| !v.is_null()).cloned(),
            },
            "Failed" => Self::Failed {
                usage: usage(),
                started_at: str_field(value, "startedAt"),
                ended_at: str_field(value, "endedAt"),
                failure: value
                    .get("failure")
                    .map(TurnFailureView::from_value)
                    .unwrap_or_else(|| TurnFailureView::Unknown("Unknown".to_owned())),
            },
            "Canceled" => Self::Canceled {
                usage: usage(),
                started_at: value
                    .get("startedAt")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                ended_at: str_field(value, "endedAt"),
                by: str_field(value, "by"),
            },
            other => Self::Unknown(other.to_owned()),
        }
    }

    pub fn tag(&self) -> &str {
        match self {
            Self::Queued => "Queued",
            Self::Waiting { .. } => "Waiting",
            Self::Running { .. } => "Running",
            Self::Succeeded { .. } => "Succeeded",
            Self::Failed { .. } => "Failed",
            Self::Canceled { .. } => "Canceled",
            Self::Unknown(tag) => tag.as_str(),
        }
    }

    pub fn is_queued(&self) -> bool {
        matches!(self, Self::Queued)
    }

    pub fn is_running(&self) -> bool {
        matches!(self, Self::Running { .. })
    }

    pub fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Queued | Self::Waiting { .. } | Self::Running { .. }
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnView {
    pub id: String,
    pub conversation: String,
    pub member: AuthMember,
    pub message: u64,
    pub reply: String,
    pub queued_at: String,
    pub state: Value,
    /// The sentence shown above the turn, such as that the supervisor started a new session.
    #[serde(default)]
    pub notice: Option<Message>,
    /// Where the turn runs.
    #[serde(default)]
    pub place: Place,
    /// `None` before the turn starts, and in records from before places.
    #[serde(default)]
    pub ran_on: Option<RanOn>,
}

impl TurnView {
    pub fn state_tag(&self) -> &str {
        self.state
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown")
    }

    pub fn is_active(&self) -> bool {
        matches!(self.state_tag(), "Queued" | "Waiting" | "Running")
    }

    pub fn parsed_state(&self) -> TurnStateView {
        TurnStateView::from_value(&self.state)
    }
}

/// Member who answered a permission request or owned the covering standing grant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RequestActorView {
    pub id: String,
    pub login: String,
}

impl<'de> Deserialize<'de> for RequestActorView {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        Ok(Self::from_value(&value))
    }
}

impl RequestActorView {
    pub fn from_value(value: &Value) -> Self {
        let id = match value.get("id") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        };
        let login = str_field(value, "login");
        Self { id, login }
    }
}

/// How an allowed permission request was authorized (`@usine/core/permission-request::Allowance`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RequestAllowanceView {
    AllowedOnce {
        by: RequestActorView,
        at: String,
    },
    AllowedAlways {
        by: RequestActorView,
        at: String,
        grant: String,
    },
    CoveredByGrant {
        by: RequestActorView,
        at: String,
        grant: String,
    },
    Unknown(String),
}

impl RequestAllowanceView {
    pub fn from_value(value: &Value) -> Self {
        let tag = value
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown");
        let by = value
            .get("by")
            .map(RequestActorView::from_value)
            .unwrap_or(RequestActorView {
                id: String::new(),
                login: String::new(),
            });
        let at = str_field(value, "at");
        match tag {
            "AllowedOnce" => Self::AllowedOnce { by, at },
            "AllowedAlways" => Self::AllowedAlways {
                by,
                at,
                grant: str_field(value, "grant"),
            },
            "CoveredByGrant" => Self::CoveredByGrant {
                by,
                at,
                grant: str_field(value, "grant"),
            },
            other => Self::Unknown(other.to_owned()),
        }
    }

    pub fn tag(&self) -> &str {
        match self {
            Self::AllowedOnce { .. } => "AllowedOnce",
            Self::AllowedAlways { .. } => "AllowedAlways",
            Self::CoveredByGrant { .. } => "CoveredByGrant",
            Self::Unknown(tag) => tag.as_str(),
        }
    }
}

/// Typed state machine for a supervisor permission request (`@usine/core/permission-request::RequestState`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RequestStateView {
    Waiting,
    Denied {
        by: RequestActorView,
        at: String,
    },
    Allowed {
        allowance: RequestAllowanceView,
    },
    Ran {
        allowance: RequestAllowanceView,
        ended_at: String,
        result: String,
    },
    Failed {
        allowance: RequestAllowanceView,
        ended_at: String,
        error: String,
    },
    Interrupted {
        allowance: RequestAllowanceView,
        ended_at: String,
    },
    Unknown(String),
}

impl RequestStateView {
    pub fn from_value(value: &Value) -> Self {
        let tag = value
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown");
        let parse_allowance = || {
            value
                .get("allowance")
                .map(RequestAllowanceView::from_value)
                .unwrap_or_else(|| RequestAllowanceView::Unknown("Unknown".to_owned()))
        };
        match tag {
            "Waiting" => Self::Waiting,
            "Denied" => Self::Denied {
                by: value
                    .get("by")
                    .map(RequestActorView::from_value)
                    .unwrap_or(RequestActorView {
                        id: String::new(),
                        login: String::new(),
                    }),
                at: str_field(value, "at"),
            },
            "Allowed" => Self::Allowed {
                allowance: parse_allowance(),
            },
            "Ran" => Self::Ran {
                allowance: parse_allowance(),
                ended_at: str_field(value, "endedAt"),
                result: str_field(value, "result"),
            },
            "Failed" => Self::Failed {
                allowance: parse_allowance(),
                ended_at: str_field(value, "endedAt"),
                error: str_field(value, "error"),
            },
            "Interrupted" => Self::Interrupted {
                allowance: parse_allowance(),
                ended_at: str_field(value, "endedAt"),
            },
            other => Self::Unknown(other.to_owned()),
        }
    }

    pub fn tag(&self) -> &str {
        match self {
            Self::Waiting => "Waiting",
            Self::Denied { .. } => "Denied",
            Self::Allowed { .. } => "Allowed",
            Self::Ran { .. } => "Ran",
            Self::Failed { .. } => "Failed",
            Self::Interrupted { .. } => "Interrupted",
            Self::Unknown(tag) => tag.as_str(),
        }
    }

    pub fn is_waiting(&self) -> bool {
        matches!(self, Self::Waiting)
    }

    pub fn allowance(&self) -> Option<&RequestAllowanceView> {
        match self {
            Self::Allowed { allowance }
            | Self::Ran { allowance, .. }
            | Self::Failed { allowance, .. }
            | Self::Interrupted { allowance, .. } => Some(allowance),
            Self::Waiting | Self::Denied { .. } | Self::Unknown(_) => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestView {
    pub id: String,
    pub conversation: String,
    pub turn: String,
    pub tool_call: Option<String>,
    pub operation: String,
    pub summary: String,
    #[serde(default)]
    pub arguments: Value,
    pub target: String,
    pub project: Option<String>,
    pub permission: String,
    #[serde(default)]
    pub grantable: bool,
    pub requested_at: String,
    pub state: Value,
    pub reported_in: Option<String>,
    #[serde(default)]
    pub answerable: bool,
}

impl PermissionRequestView {
    pub fn state_tag(&self) -> &str {
        self.state
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown")
    }

    pub fn is_waiting(&self) -> bool {
        self.state_tag() == "Waiting"
    }

    pub fn parsed_state(&self) -> RequestStateView {
        RequestStateView::from_value(&self.state)
    }
}

/// Typed session event payload inside a conversation turn event (`@usine/core/agent/session::AgentSessionEvent`).
#[derive(Clone, Debug, PartialEq)]
pub enum TurnEventPayload {
    ReasoningOutput {
        text: String,
    },
    TextOutput {
        text: String,
    },
    ToolStarted {
        call_id: String,
        tool: String,
        input: Value,
    },
    ToolFinished {
        call_id: String,
        tool: String,
        output: Value,
        is_error: bool,
    },
    Other,
}

impl TurnEventPayload {
    pub fn from_value(value: &Value) -> Self {
        match value.get("_tag").and_then(Value::as_str) {
            Some("ReasoningOutput") => Self::ReasoningOutput {
                text: str_field(value, "text"),
            },
            Some("TextOutput") => Self::TextOutput {
                text: str_field(value, "text"),
            },
            Some("ToolStarted") => Self::ToolStarted {
                call_id: str_field(value, "callId"),
                tool: str_field(value, "tool"),
                input: value.get("input").cloned().unwrap_or(Value::Null),
            },
            Some("ToolFinished") => Self::ToolFinished {
                call_id: str_field(value, "callId"),
                tool: str_field(value, "tool"),
                output: value.get("output").cloned().unwrap_or(Value::Null),
                is_error: value
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            },
            _ => Self::Other,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ConversationEventsResponse {
    #[serde(default)]
    pub events: Vec<ConversationEventEntry>,
    pub next: u64,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct ConversationEventEntry {
    pub conversation: String,
    pub sequence: u64,
    pub turn: String,
    pub event: Value,
}

impl ConversationEventEntry {
    pub fn parsed_event(&self) -> TurnEventPayload {
        TurnEventPayload::from_value(&self.event)
    }
}

/// Alias matching `@usine/core/conversation::TurnEvent`.
pub type ConversationTurnEventView = ConversationEventEntry;

fn str_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn conversation_message_deserializes_sources_and_reports_with_defaults() {
        let supervisor_msg: ConversationMessageView = serde_json::from_value(json!({
            "conversation": "c-1",
            "sequence": 2,
            "turn": "t-1",
            "format": "markdown",
            "body": "See `basaltbytes/usine/src/main.ts:10`.",
            "createdAt": "2026-12-10T10:00:00Z",
            "role": "supervisor",
            "sources": [
                { "repository": "basaltbytes/usine", "revision": "0123456789abcdef0123456789abcdef01234567" }
            ]
        }))
        .expect("supervisor message");
        assert_eq!(supervisor_msg.sources.len(), 1);
        assert_eq!(supervisor_msg.sources[0].repository, "basaltbytes/usine");
        assert_eq!(supervisor_msg.reports, None);
        assert_eq!(
            supervisor_msg.markdown_body(),
            Some("See `basaltbytes/usine/src/main.ts:10`.")
        );

        let outcomes_msg: ConversationMessageView = serde_json::from_value(json!({
            "conversation": "c-1",
            "sequence": 3,
            "turn": "t-1:outcomes",
            "format": "markdown",
            "body": "- Retry run: Ran.",
            "createdAt": "2026-12-10T10:01:00Z",
            "role": "usine",
            "reports": "t-1"
        }))
        .expect("outcomes message");
        assert!(outcomes_msg.sources.is_empty());
        assert_eq!(outcomes_msg.reports.as_deref(), Some("t-1"));
    }

    #[test]
    fn turn_state_view_parses_every_wire_variant_and_unknown_tag() {
        assert_eq!(
            TurnStateView::from_value(&json!({ "_tag": "Queued" })),
            TurnStateView::Queued
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Running",
                "startedAt": "2026-12-10T10:00:00Z"
            })),
            TurnStateView::Running {
                started_at: "2026-12-10T10:00:00Z".to_owned()
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Succeeded",
                "startedAt": "2026-12-10T10:00:00Z",
                "endedAt": "2026-12-10T10:01:00Z",
                "session": { "id": "sess-1", "cwd": "/conversation" }
            })),
            TurnStateView::Succeeded {
                usage: None,
                started_at: "2026-12-10T10:00:00Z".to_owned(),
                ended_at: "2026-12-10T10:01:00Z".to_owned(),
                session: Some(json!({ "id": "sess-1", "cwd": "/conversation" })),
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Failed",
                "startedAt": "2026-12-10T10:00:00Z",
                "endedAt": "2026-12-10T10:01:00Z",
                "failure": { "_tag": "Interrupted" }
            })),
            TurnStateView::Failed {
                usage: None,
                started_at: "2026-12-10T10:00:00Z".to_owned(),
                ended_at: "2026-12-10T10:01:00Z".to_owned(),
                failure: TurnFailureView::Interrupted,
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Failed",
                "startedAt": "2026-12-10T10:00:00Z",
                "endedAt": "2026-12-10T10:01:00Z",
                "failure": { "_tag": "TurnError", "message": "model refused" }
            })),
            TurnStateView::Failed {
                usage: None,
                started_at: "2026-12-10T10:00:00Z".to_owned(),
                ended_at: "2026-12-10T10:01:00Z".to_owned(),
                failure: TurnFailureView::TurnError {
                    message: "model refused".to_owned()
                },
            }
        );
        assert_eq!(
            TurnFailureView::from_value(&json!({
                "_tag": "LimitReached",
                "message": "usage limit reached",
                "resetsAt": "2026-12-10T15:45:00.000Z"
            })),
            TurnFailureView::LimitReached {
                message: "usage limit reached".to_owned(),
                resets_at: Some("2026-12-10T15:45:00.000Z".to_owned()),
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Waiting",
                "computer": "laptop",
                "name": "MacBook Pro",
                "since": "2026-12-10T10:00:00Z"
            })),
            TurnStateView::Waiting {
                computer: "laptop".to_owned(),
                name: "MacBook Pro".to_owned(),
                since: "2026-12-10T10:00:00Z".to_owned(),
                full: false,
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({
                "_tag": "Canceled",
                "startedAt": null,
                "endedAt": "2026-12-10T10:01:00Z",
                "by": "ada"
            })),
            TurnStateView::Canceled {
                usage: None,
                started_at: None,
                ended_at: "2026-12-10T10:01:00Z".to_owned(),
                by: "ada".to_owned(),
            }
        );
        assert_eq!(
            TurnStateView::from_value(&json!({ "_tag": "FutureState" })),
            TurnStateView::Unknown("FutureState".to_owned())
        );
    }

    #[test]
    fn request_state_and_turn_event_payload_parse_wire_json() {
        let ran = RequestStateView::from_value(&json!({
            "_tag": "Ran",
            "allowance": {
                "_tag": "AllowedOnce",
                "by": { "id": 7, "login": "ada" },
                "at": "2026-12-10T10:01:00Z"
            },
            "endedAt": "2026-12-10T10:01:02Z",
            "result": "{\"ok\":true}"
        }));
        assert_eq!(
            ran,
            RequestStateView::Ran {
                allowance: RequestAllowanceView::AllowedOnce {
                    by: RequestActorView {
                        id: "7".to_owned(),
                        login: "ada".to_owned(),
                    },
                    at: "2026-12-10T10:01:00Z".to_owned(),
                },
                ended_at: "2026-12-10T10:01:02Z".to_owned(),
                result: "{\"ok\":true}".to_owned(),
            }
        );

        let covered_failed = RequestStateView::from_value(&json!({
            "_tag": "Failed",
            "allowance": {
                "_tag": "CoveredByGrant",
                "by": { "id": 8, "login": "grace" },
                "at": "2026-12-10T10:02:00Z",
                "grant": "g-1"
            },
            "endedAt": "2026-12-10T10:02:01Z",
            "error": "HTTP 409 Conflict"
        }));
        assert!(matches!(
            covered_failed,
            RequestStateView::Failed {
                allowance: RequestAllowanceView::CoveredByGrant { ref grant, .. },
                ..
            } if grant == "g-1"
        ));

        let ev = ConversationTurnEventView {
            conversation: "c-1".to_owned(),
            sequence: 5,
            turn: "t-1".to_owned(),
            event: json!({
                "_tag": "ToolFinished",
                "callId": "call-1",
                "tool": "Read",
                "output": "contents",
                "isError": false
            }),
        };
        assert_eq!(
            ev.parsed_event(),
            TurnEventPayload::ToolFinished {
                call_id: "call-1".to_owned(),
                tool: "Read".to_owned(),
                output: json!("contents"),
                is_error: false,
            }
        );

        let other = ConversationTurnEventView {
            conversation: "c-1".to_owned(),
            sequence: 6,
            turn: "t-1".to_owned(),
            event: json!({ "_tag": "SessionTokensUpdated", "totalTokens": 1200 }),
        };
        assert_eq!(other.parsed_event(), TurnEventPayload::Other);
    }
}
