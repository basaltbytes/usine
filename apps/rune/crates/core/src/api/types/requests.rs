//! Strict request payloads for `@usine/server` (`onExcessProperty: "error"`).
//!
//! Secret-bearing payloads implement custom redacted `Debug` so credentials never leak into logs.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::{MessageBody, PermissionGrant, PlaceChoice, Uploads};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateIssuePayload {
    pub repository: String,
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_lane: Option<String>,
}

/// Request payload for `POST /api/auth/link/consume`.
#[derive(Clone, Serialize)]
pub struct ConsumeLinkRequest {
    pub token: String,
    #[serde(rename = "as", skip_serializing_if = "Option::is_none")]
    pub as_mode: Option<String>,
}

impl fmt::Debug for ConsumeLinkRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsumeLinkRequest")
            .field("token", &"[REDACTED]")
            .field("as_mode", &self.as_mode)
            .finish()
    }
}

/// Request payload for `POST /api/auth/app/requests`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppAuthRequestPayload {
    pub name: String,
    pub challenge: String,
    pub return_to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<PermissionGrant>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// Request payload for `POST /api/auth/app/token`.
#[derive(Clone, Serialize)]
pub struct AppAuthTokenPayload {
    pub code: String,
    pub verifier: String,
}

impl fmt::Debug for AppAuthTokenPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppAuthTokenPayload")
            .field("code", &"[REDACTED]")
            .field("verifier", &"[REDACTED]")
            .finish()
    }
}

/// Request payload for `POST /api/setup/manifest`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupManifestRequest {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_to: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct AttentionKeyRequest {
    pub id: String,
    pub revision: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneMoveRequest {
    pub to_lane: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct MergePullRequest {
    pub head: String,
    /// The method that the operator confirmed. The server refuses to merge with another one.
    pub method: String,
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

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum InterventionTarget {
    Parent,
    #[serde(rename_all = "camelCase")]
    Child {
        session_id: String,
    },
}

/// Its `Debug` leaves out the text of the operator.
#[derive(Clone, Serialize)]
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
    ReturnAnswer,
}

impl std::fmt::Debug for OperatorActionPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Steer { .. } => "Steer",
            Self::OperatorMessage { .. } => "OperatorMessage",
            Self::Interrupt => "Interrupt",
            Self::Release => "Release",
            Self::ReturnAnswer => "ReturnAnswer",
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ConversationAnchorPayload {
    pub kind: String,
    pub reference: String,
}

impl ConversationAnchorPayload {
    pub fn task_review(repository: &str, number: u64) -> Self {
        Self {
            kind: "task-review".into(),
            reference: format!("{repository}#{number}"),
        }
    }

    /// Matches the compact JSON pair hashed by Conversation.anchorOf.
    pub fn key(&self) -> String {
        let pair = serde_json::json!([self.kind, self.reference]);
        crate::updater::sha256_hex(pair.to_string().as_bytes())
    }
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
    #[serde(skip_serializing_if = "Uploads::is_empty")]
    pub uploads: Uploads,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "_tag")]
pub enum ConversationScopePayload {
    Instance,
    Project { project: String },
}

#[derive(Clone, Debug, Serialize)]
pub struct SendMessageRequest {
    pub body: MessageBody,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<ReplyFormatPayload>,
    /// Where this message's turn and the later ones run. Without it, the place stays.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<PlaceChoice>,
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
mod tests {
    use super::*;

    #[test]
    fn task_review_anchor_matches_server_key() {
        assert_eq!(
            ConversationAnchorPayload::task_review("acme/core", 142).key(),
            "3871cd5e0ab431489da89529fb9a93497b347988d9daec3a42b744ca227172f4"
        );
    }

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
            as_mode: Some("token".to_owned()),
        };
        assert!(!format!("{link_req:?}").contains("secret-one-time-token"));

        let app_tok_req = AppAuthTokenPayload {
            code: "secret-exchange-code".to_owned(),
            verifier: "secret-pkce-verifier".to_owned(),
        };
        let app_tok_dbg = format!("{app_tok_req:?}");
        assert!(!app_tok_dbg.contains("secret-exchange-code"));
        assert!(!app_tok_dbg.contains("secret-pkce-verifier"));
    }

    #[test]
    fn desktop_auth_and_setup_payloads_omit_none_optional_fields() {
        let consume_cookie = ConsumeLinkRequest {
            token: "tok".to_owned(),
            as_mode: None,
        };
        assert_eq!(
            serde_json::to_string(&consume_cookie).expect("serialize"),
            r#"{"token":"tok"}"#
        );

        let consume_token = ConsumeLinkRequest {
            token: "tok".to_owned(),
            as_mode: Some("token".to_owned()),
        };
        assert_eq!(
            serde_json::to_string(&consume_token).expect("serialize"),
            r#"{"token":"tok","as":"token"}"#
        );

        let app_req = AppAuthRequestPayload {
            name: "usine desktop on dev".to_owned(),
            challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".to_owned(),
            return_to: "usine-desktop://auth".to_owned(),
            scopes: None,
            expires_at: None,
        };
        let encoded_app = serde_json::to_string(&app_req).expect("serialize app req");
        assert!(!encoded_app.contains("scopes"));
        assert!(!encoded_app.contains("expiresAt"));
        assert!(encoded_app.contains(r#""returnTo":"usine-desktop://auth""#));

        let manifest_req = SetupManifestRequest {
            name: "usine-local".to_owned(),
            organization: None,
            return_to: Some("usine-desktop://setup".to_owned()),
        };
        let encoded_manifest = serde_json::to_string(&manifest_req).expect("serialize manifest");
        assert!(!encoded_manifest.contains("organization"));
        assert!(encoded_manifest.contains(r#""returnTo":"usine-desktop://setup""#));
    }

    #[test]
    fn conversation_requests_omit_none_optional_fields() {
        let minimal = CreateConversationRequest {
            scope: ConversationScopePayload::Instance,
            anchor: None,
            title: None,
            uploads: Uploads::default(),
            message: SendMessageRequest {
                body: MessageBody::Text("Hello".to_owned()),
                format: None,
                reply: None,
                place: None,
            },
        };
        let encoded = serde_json::to_string(&minimal).expect("serialize");
        assert!(!encoded.contains("uploads"));
        assert!(!encoded.contains("anchor"));
        assert!(!encoded.contains("title"));
        assert!(!encoded.contains("format"));
        assert!(!encoded.contains("reply"));
        assert!(!encoded.contains("place"));

        let full = CreateConversationRequest {
            scope: ConversationScopePayload::Project {
                project: "core".to_owned(),
            },
            anchor: Some(ConversationAnchorPayload {
                kind: "run".to_owned(),
                reference: "run-1".to_owned(),
            }),
            title: Some("core/implement run on #42".to_owned()),
            uploads: Uploads::default(),
            message: SendMessageRequest {
                body: MessageBody::Text("Check this run".to_owned()),
                format: Some("markdown".to_owned()),
                reply: Some(ReplyFormatPayload {
                    format: "markdown".to_owned(),
                }),
                place: Some(PlaceChoice::Computer {
                    computer: "laptop".to_owned(),
                    brain: crate::api::types::BrainSpec {
                        harness: "claude".to_owned(),
                        model: "opus".to_owned(),
                        effort: crate::api::types::Effort::new("high"),
                    },
                }),
            },
        };
        let encoded_full = serde_json::to_value(&full).expect("serialize full");
        assert_eq!(
            encoded_full,
            serde_json::json!({
                "scope": { "_tag": "Project", "project": "core" },
                "anchor": { "kind": "run", "reference": "run-1" },
                "title": "core/implement run on #42",
                "message": {
                    "body": "Check this run",
                    "format": "markdown",
                    "reply": { "format": "markdown" },
                    "place": {
                        "_tag": "Computer",
                        "computer": "laptop",
                        "brain": { "harness": "claude", "model": "opus", "effort": "high" },
                    },
                },
            })
        );
    }
}
