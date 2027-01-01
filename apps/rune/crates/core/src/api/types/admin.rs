//! Members, GitHub identity, upgrades, standing grants, supervisor actions, and instance tokens DTOs.

use std::fmt;

use serde::{Deserialize, Serialize};

use super::{PermissionGrant, PermissionRequestView, RequestActorView};

/// An enrolled instance member from `GET /api/members`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub id: u64,
    pub login: String,
    pub added_at: i64,
    pub added_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_identity: Option<bool>,
}

/// How the instance acts on GitHub, returned by `GET /api/github`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GitHubIdentityView {
    App { login: String, app: String },
    Personal { login: String, source: String },
}

fn default_failure_stage() -> String {
    "unknown".to_owned()
}

/// Durable outcome recorded by the upgrade helper inside [`UpgradeView`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum UpgradeOutcomeView {
    Installing {
        previous: String,
        target: String,
    },
    Good {
        previous: String,
        target: String,
    },
    #[serde(rename = "rolled-back", rename_all = "camelCase")]
    RolledBack {
        previous: String,
        target: String,
        reason: String,
        #[serde(default = "default_failure_stage")]
        failure_stage: String,
    },
    Failed {
        previous: String,
        target: String,
        reason: String,
    },
}

/// Running release, channel policy, availability, progress, and last result from `GET /api/upgrade`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeView {
    pub running: String,
    pub channel: String,
    pub mode: String,
    pub supported: bool,
    #[serde(default)]
    pub available: Option<String>,
    pub phase: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub outcome: Option<UpgradeOutcomeView>,
    #[serde(default)]
    pub effect: Option<UpgradeEffectView>,
    /// One entry for each run with an attempt, or `None` from a server that doesn't tell.
    #[serde(default)]
    pub attempts: Option<Vec<RestartEffectView>>,
}

impl UpgradeView {
    /// Whether an upgrade waits for the running attempts or installs.
    pub fn is_under_way(&self) -> bool {
        matches!(self.phase.as_str(), "waiting" | "installing")
    }

    /// How many runs a stop of the server waits for, while each finishes a short step.
    pub fn runs_in_short_step(&self) -> Option<usize> {
        let attempts = self.attempts.as_ref()?;
        Some(attempts.iter().filter(|it| it.effect == "waits").count())
    }
}

/// What a restart does to the attempt of one run: it `resumes` after it, or the restart `waits`
/// for it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct RestartEffectView {
    pub run: String,
    pub effect: String,
    pub reason: String,
}

/// The server's sentences about what each upgrade timing does to the running attempts.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct UpgradeEffectView {
    pub now: String,
    pub idle: String,
}

/// The fields of `GET /api/upgrade` that an instance of any release has, for an app that is too new
/// to read the rest.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct UpgradeProgressView {
    #[serde(default)]
    pub running: Option<String>,
    #[serde(default)]
    pub available: Option<String>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub effect: Option<UpgradeNowEffectView>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct UpgradeNowEffectView {
    #[serde(default)]
    pub now: Option<String>,
}

/// Who revoked a standing grant and when.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct GrantRevocationView {
    pub by: String,
    pub at: String,
}

/// A standing permission grant allowing supervisor turns to invoke an operation in a project.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StandingGrantView {
    pub id: String,
    pub operation: String,
    pub summary: String,
    pub project: String,
    pub member: RequestActorView,
    pub request: String,
    pub created_at: String,
    #[serde(default)]
    pub last_used_at: Option<String>,
    #[serde(default)]
    pub revoked: Option<GrantRevocationView>,
    #[serde(default)]
    pub applies: bool,
    #[serde(default)]
    pub revocable: bool,
}

/// Response from `GET /api/supervisor/grants`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct StandingGrantsView {
    #[serde(default)]
    pub grants: Vec<StandingGrantView>,
}

/// Response from `GET /api/supervisor/actions`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct SupervisorActionsView {
    #[serde(default)]
    pub actions: Vec<PermissionRequestView>,
}

/// One device token or browser session listed by `GET /api/tokens`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstanceTokenView {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: Option<i64>,
    pub kind: String,
    #[serde(default)]
    pub scopes: Vec<PermissionGrant>,
    #[serde(default)]
    pub operations: Option<Vec<String>>,
    #[serde(default)]
    pub plugin_operations: Vec<String>,
    #[serde(default)]
    pub unknown_operations: Option<Vec<String>>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

/// One-time secret token returned by `POST /api/tokens`.
///
/// Implements a redacted [`fmt::Debug`] so the bearer secret never leaks into logs.
#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct CreatedTokenResponse {
    pub token: String,
}

impl fmt::Debug for CreatedTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedTokenResponse")
            .field("token", &"[REDACTED]")
            .finish()
    }
}

// ---------------------------------------------------------------------------
// Strict request payloads (`onExcessProperty: "error"` on server)
// ---------------------------------------------------------------------------

/// Request payload for `POST /api/members`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AddMemberRequest {
    pub login: String,
}

/// Request payload for `POST /api/upgrade`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpgradeRequest {
    pub timing: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// Request payload for `POST /api/tokens`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateTokenRequest {
    pub name: String,
    pub scopes: Vec<PermissionGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operations: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_operations: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// Three-state update for a device token's operation ceiling in `PUT /api/tokens/:id/scopes`:
/// - `Keep`: omits the `"operations"` key so the server preserves the existing ceiling.
/// - `Clear`: serializes `"operations": null` to remove the ceiling.
/// - `Replace(ops)`: serializes `"operations": [...]` to replace the ceiling.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum TokenOperationsUpdate {
    #[default]
    Keep,
    Clear,
    Replace(Vec<String>),
}

impl TokenOperationsUpdate {
    pub fn is_keep(&self) -> bool {
        matches!(self, Self::Keep)
    }
}

impl Serialize for TokenOperationsUpdate {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Keep | Self::Clear => serializer.serialize_none(),
            Self::Replace(ops) => ops.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for TokenOperationsUpdate {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        match Option::<Vec<String>>::deserialize(deserializer)? {
            None => Ok(Self::Clear),
            Some(ops) => Ok(Self::Replace(ops)),
        }
    }
}

/// Request payload for `PUT /api/tokens/:id/scopes`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetTokenScopesRequest {
    pub scopes: Vec<PermissionGrant>,
    #[serde(default, skip_serializing_if = "TokenOperationsUpdate::is_keep")]
    pub operations: TokenOperationsUpdate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_operations: Option<Vec<String>>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::api::types::PermissionScope;

    #[test]
    fn strict_request_payloads_serialize_exact_wire_json() {
        let add_member = AddMemberRequest {
            login: "octocat".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&add_member).expect("add member"),
            json!({ "login": "octocat" })
        );

        let upgrade_idle = UpgradeRequest {
            timing: "idle".to_owned(),
            version: None,
        };
        assert_eq!(
            serde_json::to_value(&upgrade_idle).expect("upgrade idle"),
            json!({ "timing": "idle" })
        );
        let upgrade_pinned = UpgradeRequest {
            timing: "now".to_owned(),
            version: Some("1.2.3".to_owned()),
        };
        assert_eq!(
            serde_json::to_value(&upgrade_pinned).expect("upgrade pinned"),
            json!({ "timing": "now", "version": "1.2.3" })
        );

        let grant = PermissionGrant {
            permission: "operate".to_owned(),
            scope: PermissionScope::Project {
                project: "core".to_owned(),
            },
        };

        let create_minimal = CreateTokenRequest {
            name: "cli".to_owned(),
            scopes: vec![grant.clone()],
            operations: None,
            plugin_operations: None,
            expires_at: None,
        };
        assert_eq!(
            serde_json::to_value(&create_minimal).expect("create minimal"),
            json!({
                "name": "cli",
                "scopes": [{
                    "permission": "operate",
                    "scope": { "_tag": "Project", "project": "core" }
                }]
            })
        );

        let create_full = CreateTokenRequest {
            name: "ci".to_owned(),
            scopes: vec![grant.clone()],
            operations: Some(vec!["operator.approve".to_owned()]),
            plugin_operations: Some(vec!["github.poll".to_owned()]),
            expires_at: Some(1_900_000_000_000),
        };
        assert_eq!(
            serde_json::to_value(&create_full).expect("create full"),
            json!({
                "name": "ci",
                "scopes": [{
                    "permission": "operate",
                    "scope": { "_tag": "Project", "project": "core" }
                }],
                "operations": ["operator.approve"],
                "pluginOperations": ["github.poll"],
                "expiresAt": 1_900_000_000_000i64
            })
        );

        // 3-state SetTokenScopesRequest: Keep omits key, Clear writes null, Replace writes array.
        let keep = SetTokenScopesRequest {
            scopes: vec![grant.clone()],
            operations: TokenOperationsUpdate::Keep,
            plugin_operations: None,
        };
        let keep_str = serde_json::to_string(&keep).expect("keep");
        assert!(
            !keep_str.contains("operations"),
            "Keep must omit operations key: {keep_str}"
        );
        assert!(
            !keep_str.contains("pluginOperations"),
            "None must omit pluginOperations key: {keep_str}"
        );
        assert_eq!(
            serde_json::from_str::<SetTokenScopesRequest>(&keep_str).expect("round-trip keep"),
            keep
        );

        let clear = SetTokenScopesRequest {
            scopes: vec![grant.clone()],
            operations: TokenOperationsUpdate::Clear,
            plugin_operations: Some(vec!["github.poll".to_owned()]),
        };
        let clear_val = serde_json::to_value(&clear).expect("clear");
        assert_eq!(clear_val.get("operations"), Some(&serde_json::Value::Null));
        assert_eq!(
            clear_val.get("pluginOperations"),
            Some(&json!(["github.poll"]))
        );
        assert_eq!(
            serde_json::from_value::<SetTokenScopesRequest>(clear_val).expect("round-trip clear"),
            clear
        );

        let replace = SetTokenScopesRequest {
            scopes: vec![grant],
            operations: TokenOperationsUpdate::Replace(vec!["operator.retry".to_owned()]),
            plugin_operations: None,
        };
        let replace_val = serde_json::to_value(&replace).expect("replace");
        assert_eq!(
            replace_val.get("operations"),
            Some(&json!(["operator.retry"]))
        );
        assert_eq!(
            serde_json::from_value::<SetTokenScopesRequest>(replace_val)
                .expect("round-trip replace"),
            replace
        );
    }

    #[test]
    fn created_token_response_redacts_secret_in_debug() {
        let resp = CreatedTokenResponse {
            token: "usine_secret_token_value_12345".to_owned(),
        };
        let debug = format!("{resp:?}");
        assert!(!debug.contains("usine_secret_token_value_12345"));
        assert!(debug.contains("[REDACTED]"));
    }

    #[test]
    fn admin_responses_deserialize_wire_variants() {
        let app: GitHubIdentityView = serde_json::from_value(json!({
            "kind": "app",
            "login": "usine-bot[bot]",
            "app": "usine-bot"
        }))
        .expect("app identity");
        assert_eq!(
            app,
            GitHubIdentityView::App {
                login: "usine-bot[bot]".to_owned(),
                app: "usine-bot".to_owned(),
            }
        );

        let personal: GitHubIdentityView = serde_json::from_value(json!({
            "kind": "personal",
            "login": "ada",
            "source": "gh"
        }))
        .expect("personal identity");
        assert_eq!(
            personal,
            GitHubIdentityView::Personal {
                login: "ada".to_owned(),
                source: "gh".to_owned(),
            }
        );

        let upgrade: UpgradeView = serde_json::from_value(json!({
            "running": "0.7.0",
            "channel": "latest",
            "mode": "propose",
            "supported": true,
            "available": "0.8.0",
            "phase": "idle",
            "target": null,
            "message": null,
            "outcome": {
                "status": "rolled-back",
                "previous": "0.6.0",
                "target": "0.7.0",
                "reason": "Health check failed",
                "failureStage": "health-check"
            },
            "attempts": [
                { "run": "run-1", "effect": "resumes", "reason": "Its agent runs." }
            ],
            "effect": {
                "now": "1 attempt stops its current command and resumes.",
                "idle": "The upgrade waits until 1 attempt finishes."
            }
        }))
        .expect("upgrade view");
        assert_eq!(
            upgrade.effect.as_ref().map(|effect| effect.now.as_str()),
            Some("1 attempt stops its current command and resumes.")
        );
        assert_eq!(
            upgrade.outcome,
            Some(UpgradeOutcomeView::RolledBack {
                previous: "0.6.0".to_owned(),
                target: "0.7.0".to_owned(),
                reason: "Health check failed".to_owned(),
                failure_stage: "health-check".to_owned(),
            })
        );

        let grants: StandingGrantsView = serde_json::from_value(json!({
            "grants": [{
                "id": "grant-1",
                "operation": "retry",
                "summary": "Retry a failed run",
                "project": "core",
                "member": { "id": 7, "login": "ada" },
                "request": "req-1",
                "createdAt": "2026-12-10T10:00:00Z",
                "lastUsedAt": null,
                "revoked": null,
                "applies": true,
                "revocable": true
            }]
        }))
        .expect("standing grants");
        assert_eq!(grants.grants.len(), 1);
        assert_eq!(grants.grants[0].member.id, "7");
        assert_eq!(grants.grants[0].member.login, "ada");
    }
}
