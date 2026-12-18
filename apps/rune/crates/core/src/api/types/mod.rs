//! Exact HTTP and SSE wire DTOs for `@usine/server`.
//!
//! Request payloads omit optional fields (`skip_serializing_if = "Option::is_none"`) because
//! `@usine/server` parses JSON bodies with `onExcessProperty: "error"`.

mod admin;
mod attachments;
mod board;
mod configuration;
mod contract;
mod conversations;
mod overview;
mod requests;
mod run;
mod setup;
mod statistics;

pub use admin::*;
pub use attachments::*;
pub use board::*;
pub use configuration::*;
pub use contract::*;
pub use conversations::*;
pub use overview::*;
pub use requests::*;
pub use run::*;
pub use setup::*;
pub use statistics::*;

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OkResponse {
    pub ok: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ApiErrorBody {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
}

/// Sign-in availability and optional public web UI origin returned by `GET /api/auth/info`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthInfoView {
    pub github: bool,
    #[serde(default)]
    pub ui_url: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AuthLinkResponse {
    pub url: String,
}

/// Response returned by `POST /api/auth/link/consume`.
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ConsumeLinkResponse {
    pub ok: bool,
    #[serde(default)]
    pub bootstrap: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl fmt::Debug for ConsumeLinkResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConsumeLinkResponse")
            .field("ok", &self.ok)
            .field("bootstrap", &self.bootstrap)
            .field("token", &self.token.as_ref().map(|_| "[REDACTED]"))
            .finish()
    }
}

/// Response returned by `POST /api/auth/app/requests`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct AppAuthRequestResponse {
    pub request: String,
}

/// Response returned by `POST /api/auth/app/token`.
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct AppAuthTokenResponse {
    pub token: String,
}

impl fmt::Debug for AppAuthTokenResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppAuthTokenResponse")
            .field("token", &"[REDACTED]")
            .finish()
    }
}

/// Access scope attached to a [`PermissionGrant`] or [`RoleBindingView`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(tag = "_tag")]
pub enum PermissionScope {
    Instance,
    Project { project: String },
}

/// One effective permission grant returned on `GET /api/auth/session` and token scopes.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct PermissionGrant {
    pub permission: String,
    pub scope: PermissionScope,
}

/// Checks an explicit permission grant or the instance admin grant, matching
/// `packages/core/src/access.ts` and `apps/web/src/lib/permissions.tsx`.
pub fn permits(grants: &[PermissionGrant], permission: &str, project: Option<&str>) -> bool {
    let target_project = project.filter(|p| !p.trim().is_empty());
    grants.iter().any(|grant| {
        grant.permission == "admin"
            || (grant.permission == permission
                && match (&grant.scope, target_project) {
                    (PermissionScope::Instance, _) => true,
                    (PermissionScope::Project { project: granted }, Some(wanted)) => {
                        granted == wanted
                    }
                    (PermissionScope::Project { .. }, None) => false,
                })
    })
}

/// Returns whether the caller's grants allow reading the instance overview.
pub fn can_read_overview(grants: &[PermissionGrant]) -> bool {
    grants
        .iter()
        .any(|grant| grant.permission == "read" || grant.permission == "admin")
}

/// Returns whether the caller holds instance administrator permission.
pub fn is_admin(grants: &[PermissionGrant]) -> bool {
    permits(grants, "admin", None)
}

/// Returns whether the caller can edit a configuration entity of `kind` scoped to `project`.
///
/// Projects, loops, and labels require `maintain` on their project (or instance when unqualified);
/// every other entity kind requires instance `admin`.
pub fn can_edit_entity(grants: &[PermissionGrant], kind: &str, project: Option<&str>) -> bool {
    match kind {
        "project" | "loop" | "label" => permits(grants, "maintain", project),
        _ => permits(grants, "admin", None),
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthSessionResponse {
    pub member: Option<AuthMember>,
    #[serde(default)]
    pub permissions: Vec<PermissionGrant>,
    #[serde(default)]
    pub operations: Option<Vec<String>>,
    #[serde(default)]
    pub plugin_operations: Vec<String>,
    #[serde(default)]
    pub can: Option<InstanceCan>,
    #[serde(default)]
    pub grantable: Vec<PermissionGrant>,
    #[serde(default)]
    pub csrf: Option<String>,
    #[serde(default)]
    pub refusal: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AuthMember {
    pub id: u64,
    pub login: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ChangeNotice {
    pub revision: u64,
    pub reset: bool,
    #[serde(default)]
    pub changes: Vec<ChangeTarget>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ChangeTarget {
    pub kind: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use serde_json::json;

    use super::*;

    fn grant(permission: &str, scope: PermissionScope) -> PermissionGrant {
        PermissionGrant {
            permission: permission.to_owned(),
            scope,
        }
    }

    #[test]
    fn permission_helpers_match_server_and_web_rules() {
        let admin = vec![grant("admin", PermissionScope::Instance)];
        assert!(is_admin(&admin));
        assert!(can_read_overview(&admin));
        assert!(permits(&admin, "read", None));
        assert!(permits(&admin, "operate", Some("alpha")));
        assert!(permits(&admin, "maintain", Some("beta")));
        assert!(can_edit_entity(&admin, "agent", None));
        assert!(can_edit_entity(&admin, "worker", None));
        assert!(can_edit_entity(&admin, "settings", None));
        assert!(can_edit_entity(&admin, "project", Some("alpha")));

        let maintainer = vec![
            grant(
                "read",
                PermissionScope::Project {
                    project: "alpha".to_owned(),
                },
            ),
            grant(
                "operate",
                PermissionScope::Project {
                    project: "alpha".to_owned(),
                },
            ),
            grant(
                "maintain",
                PermissionScope::Project {
                    project: "alpha".to_owned(),
                },
            ),
        ];
        assert!(!is_admin(&maintainer));
        assert!(can_read_overview(&maintainer));
        assert!(permits(&maintainer, "read", Some("alpha")));
        assert!(!permits(&maintainer, "read", Some("beta")));
        assert!(!permits(&maintainer, "read", None));
        assert!(permits(&maintainer, "maintain", Some("alpha")));
        assert!(!permits(&maintainer, "maintain", Some("beta")));
        assert!(!permits(&maintainer, "maintain", None));
        assert!(can_edit_entity(&maintainer, "project", Some("alpha")));
        assert!(can_edit_entity(&maintainer, "loop", Some("alpha")));
        assert!(can_edit_entity(&maintainer, "label", Some("alpha")));
        assert!(!can_edit_entity(&maintainer, "project", Some("beta")));
        assert!(!can_edit_entity(&maintainer, "project", None));
        assert!(!can_edit_entity(&maintainer, "agent", Some("alpha")));
        assert!(!can_edit_entity(&maintainer, "worker", Some("alpha")));
        assert!(!can_edit_entity(&maintainer, "repository", Some("alpha")));
        assert!(!can_edit_entity(&maintainer, "settings", None));

        let instance_reader = vec![grant("read", PermissionScope::Instance)];
        assert!(can_read_overview(&instance_reader));
        assert!(permits(&instance_reader, "read", None));
        assert!(permits(&instance_reader, "read", Some("any-project")));
        assert!(!permits(&instance_reader, "operate", Some("any-project")));

        let empty: Vec<PermissionGrant> = Vec::new();
        assert!(!is_admin(&empty));
        assert!(!can_read_overview(&empty));
        assert!(!permits(&empty, "read", None));
    }

    #[test]
    fn permission_grant_and_auth_session_round_trip_wire_json() {
        let session: AuthSessionResponse = serde_json::from_value(json!({
            "member": { "id": 7, "login": "octocat", "addedAt": 1700000000000i64, "addedBy": "local" },
            "permissions": [
                { "permission": "read", "scope": { "_tag": "Project", "project": "core" } },
                { "permission": "admin", "scope": { "_tag": "Instance" } }
            ],
            "operations": ["operator.approve", "operator.retry"],
            "csrf": "csrf-tok"
        }))
        .expect("deserialize session");
        assert_eq!(
            session.member.as_ref().map(|m| m.login.as_str()),
            Some("octocat")
        );
        assert_eq!(session.permissions.len(), 2);
        assert_eq!(
            session.permissions[0].scope,
            PermissionScope::Project {
                project: "core".to_owned(),
            }
        );
        assert_eq!(session.permissions[1].scope, PermissionScope::Instance);
        assert_eq!(
            session.operations,
            Some(vec![
                "operator.approve".to_owned(),
                "operator.retry".to_owned(),
            ])
        );

        let serialized_grant = serde_json::to_value(&session.permissions[0]).expect("serialize");
        assert_eq!(
            serialized_grant,
            json!({
                "permission": "read",
                "scope": { "_tag": "Project", "project": "core" }
            })
        );
        let serialized_inst = serde_json::to_value(&session.permissions[1]).expect("serialize");
        assert_eq!(
            serialized_inst,
            json!({
                "permission": "admin",
                "scope": { "_tag": "Instance" }
            })
        );
    }
}
