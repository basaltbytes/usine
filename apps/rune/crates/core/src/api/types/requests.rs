//! Strict request payloads for `@usine/server` (`onExcessProperty: "error"`).
//!
//! Secret-bearing payloads implement custom redacted `Debug` so credentials never leak into logs.

use std::fmt;

use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Clone, Serialize)]
pub struct ConsumeLinkRequest {
    pub token: String,
}

impl fmt::Debug for ConsumeLinkRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsumeLinkRequest")
            .field("token", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct AttentionKeyRequest {
    pub id: String,
    pub revision: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleBudgetResetRequest {
    pub ask_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneMoveRequest {
    pub to_lane: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct MergePullRequest {
    pub head: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptPayloadRequest {
    pub attempt_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickOutcomeRequest {
    pub attempt_id: String,
    pub outcome: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct EditAndRetryRequest {
    pub task: String,
    pub agent: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterveneRequest {
    pub attempt_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<InterventionTarget>,
    pub action: OperatorActionPayload,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "_tag")]
pub enum InterventionTarget {
    Parent,
    #[serde(rename_all = "camelCase")]
    Child { session_id: String },
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum OperatorActionPayload {
    Steer {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    OperatorMessage {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    Interrupt,
    Release,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ConversationAnchorPayload {
    pub kind: String,
    pub reference: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ReplyFormatPayload {
    pub format: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct CreateConversationRequest {
    pub scope: ConversationScopePayload,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<ConversationAnchorPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: SendMessageRequest,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum ConversationScopePayload {
    Instance,
    Project { project: String },
}

#[derive(Clone, Debug, Serialize)]
pub struct SendMessageRequest {
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<ReplyFormatPayload>,
}

#[derive(Clone, Debug, Serialize)]
pub struct MarkReadRequest {
    pub through: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct AnswerPermissionRequest {
    pub answer: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct SaveSetupIdentityRequest {
    pub identity: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct StartProviderLoginRequest {
    pub target: String,
    pub provider: String,
}

#[derive(Clone, Serialize)]
pub struct SubmitProviderCodeRequest {
    pub id: String,
    pub code: String,
}

impl fmt::Debug for SubmitProviderCodeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SubmitProviderCodeRequest")
            .field("id", &self.id)
            .field("code", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Serialize)]
pub struct SaveProviderKeyRequest {
    pub target: String,
    pub provider: String,
    pub key: String,
}

impl fmt::Debug for SaveProviderKeyRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SaveProviderKeyRequest")
            .field("target", &self.target)
            .field("provider", &self.provider)
            .field("key", &"[REDACTED]")
            .finish()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct DisconnectProviderRequest {
    pub target: String,
    pub provider: String,
}

/// Request payload for `POST /api/operations/:operation`.
///
/// `repository` is always serialized (`null` for instance-scoped operations) to match
/// `OperationCallPayload` (`Schema.NullOr(RepositoryName)`).
#[derive(Clone, Debug, Serialize)]
pub struct OperationCallRequest {
    pub parameters: Map<String, Value>,
    pub repository: Option<String>,
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn intervene_request_omits_none_target() {
        let req = InterveneRequest {
            attempt_id: "att-1".to_owned(),
            target: None,
            action: OperatorActionPayload::Steer {
                message: "Focus on tests".to_owned(),
                id: None,
            },
        };
        let s = serde_json::to_string(&req).expect("serialize");
        assert!(!s.contains("target"));
        assert!(!s.contains("\"id\""));
        assert!(s.contains(r#""_tag":"Steer""#));
    }

    #[test]
    fn secret_requests_redact_debug_output() {
        let key_req = SaveProviderKeyRequest {
            target: "local".to_owned(),
            provider: "primary".to_owned(),
            key: "sk-super-secret-value".to_owned(),
        };
        assert!(!format!("{key_req:?}").contains("sk-super-secret-value"));

        let code_req = SubmitProviderCodeRequest {
            id: "login-1".to_owned(),
            code: "secret-auth-code".to_owned(),
        };
        assert!(!format!("{code_req:?}").contains("secret-auth-code"));

        let link_req = ConsumeLinkRequest {
            token: "secret-one-time-token".to_owned(),
        };
        assert!(!format!("{link_req:?}").contains("secret-one-time-token"));
    }

    #[test]
    fn conversation_requests_omit_none_optional_fields() {
        let minimal = CreateConversationRequest {
            scope: ConversationScopePayload::Instance,
            anchor: None,
            title: None,
            message: SendMessageRequest {
                body: "Hello".to_owned(),
                format: None,
                reply: None,
            },
        };
        let encoded = serde_json::to_string(&minimal).expect("serialize");
        assert!(!encoded.contains("anchor"));
        assert!(!encoded.contains("title"));
        assert!(!encoded.contains("format"));
        assert!(!encoded.contains("reply"));

        let full = CreateConversationRequest {
            scope: ConversationScopePayload::Project {
                project: "core".to_owned(),
            },
            anchor: Some(ConversationAnchorPayload {
                kind: "run".to_owned(),
                reference: "run-1".to_owned(),
            }),
            title: Some("core/implement run on #42".to_owned()),
            message: SendMessageRequest {
                body: "Check this run".to_owned(),
                format: Some("markdown".to_owned()),
                reply: Some(ReplyFormatPayload {
                    format: "markdown".to_owned(),
                }),
            },
        };
        let encoded_full = serde_json::to_string(&full).expect("serialize full");
        assert!(encoded_full.contains(r#""anchor":{"kind":"run","reference":"run-1"}"#));
        assert!(encoded_full.contains(r#""reply":{"format":"markdown"}"#));
    }
}
