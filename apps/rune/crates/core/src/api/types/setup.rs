//! Setup onboarding state and dynamic provider connection DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::BrandMark;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct SetupStateView {
    pub raw: Value,
}

impl SetupStateView {
    pub fn tag(&self) -> &str {
        self.raw
            .get("_tag")
            .and_then(Value::as_str)
            .unwrap_or("Unknown")
    }

    pub fn personal(&self) -> Option<&Value> {
        if matches!(self.tag(), "PersonalReady" | "PersonalUnavailable") {
            Some(&self.raw)
        } else {
            self.raw.get("personal")
        }
    }

    pub fn personal_login(&self) -> Option<&str> {
        self.personal()?.get("login")?.as_str()
    }

    pub fn personal_source(&self) -> Option<&str> {
        self.personal()?.get("source")?.as_str()
    }

    pub fn personal_unavailable_message(&self) -> Option<&str> {
        let p = self.personal()?;
        if p.get("_tag")?.as_str()? == "PersonalUnavailable" {
            p.get("message")?.as_str()
        } else {
            None
        }
    }

    pub fn can_use_personal(&self) -> bool {
        self.personal()
            .and_then(|p| p.get("_tag"))
            .and_then(Value::as_str)
            == Some("PersonalReady")
    }

    /// Matches `apps/server/src/setup/control.ts` and `apps/web`:
    /// - `"Ready"` is activatable.
    /// - `"Repositories"` is activatable when `signIn != true` (fresh essential instances have
    ///   `repos: []`, so saving personal identity transitions to `"Repositories"` with `signIn: false`).
    /// - `"PersonalReady"` still requires clicking "Use personal GitHub account" (`POST /api/setup/identity`)
    ///   to enroll the sole member before activation.
    pub fn can_activate(&self) -> bool {
        match self.tag() {
            "Ready" => true,
            "Repositories" => self.raw.get("signIn").and_then(Value::as_bool) != Some(true),
            _ => false,
        }
    }

    pub fn is_repositories_state(&self) -> bool {
        self.tag() == "Repositories"
    }

    pub fn problem_messages(&self) -> Vec<String> {
        self.raw
            .get("problems")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| {
                        p.get("message")
                            .and_then(Value::as_str)
                            .or_else(|| p.get("_tag").and_then(Value::as_str))
                            .map(ToOwned::to_owned)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum SetupIdentityOutcome {
    Saved,
    AccessRefused {
        #[serde(default)]
        repositories: Vec<SetupRepoRefusal>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SetupRepoRefusal {
    pub repository: String,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct SetupRuntimeResponse {
    pub ready: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ProviderStatusView {
    #[serde(default)]
    pub targets: Vec<ProviderTargetView>,
    #[serde(default)]
    pub logins: Vec<ProviderLoginView>,
}

impl ProviderStatusView {
    /// Returns whether any provider subscription login is actively starting or awaiting authorization.
    pub fn has_in_progress_login(&self) -> bool {
        self.logins.iter().any(ProviderLoginView::is_in_progress)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ProviderTargetView {
    pub target: String,
    pub label: String,
    #[serde(default)]
    pub providers: Vec<ProviderEntryView>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderEntryView {
    pub provider: String,
    pub id: String,
    pub label: String,
    pub accepts: ProviderAccepts,
    #[serde(default)]
    pub mark: Option<BrandMark>,
    #[serde(default)]
    pub credential: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub last_refresh: Option<String>,
    #[serde(default)]
    pub refreshable: Option<bool>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderAccepts {
    pub api_key: bool,
    pub login: Option<String>,
}

/// Wire `ProviderLoginView` whose `state` uses `{ status: "starting" | "authorizing" | "connected" | "failed" | "cancelled", ... }`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ProviderLoginView {
    pub id: String,
    pub target: String,
    pub provider: String,
    pub state: Value,
}

impl ProviderLoginView {
    pub fn status(&self) -> &str {
        self.state
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("starting")
    }

    pub fn is_in_progress(&self) -> bool {
        matches!(self.status(), "starting" | "authorizing")
    }

    pub fn url(&self) -> Option<&str> {
        self.state.get("url").and_then(Value::as_str)
    }

    pub fn code(&self) -> Option<&str> {
        self.state.get("code").and_then(Value::as_str)
    }

    pub fn failure_message(&self) -> Option<&str> {
        if self.status() == "failed" {
            self.state.get("message").and_then(Value::as_str)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn setup_activation_allows_ready_and_signed_in_repositories_not_personal_ready() {
        let personal_ready = SetupStateView {
            raw: json!({ "_tag": "PersonalReady", "login": "alice", "source": "gh", "workflows": "granted" }),
        };
        assert!(!personal_ready.can_activate());
        assert!(personal_ready.can_use_personal());

        let repos_empty = SetupStateView {
            raw: json!({ "_tag": "Repositories", "signIn": false, "github": true, "problems": [] }),
        };
        assert!(repos_empty.can_activate());

        let repos_needs_signin = SetupStateView {
            raw: json!({ "_tag": "Repositories", "signIn": true, "github": true, "problems": [] }),
        };
        assert!(!repos_needs_signin.can_activate());

        let ready = SetupStateView {
            raw: json!({ "_tag": "Ready", "problems": [] }),
        };
        assert!(ready.can_activate());
    }

    #[test]
    fn provider_login_decodes_wire_status_url_code_and_failure() {
        let auth = ProviderLoginView {
            id: "login-1".to_owned(),
            target: "local".to_owned(),
            provider: "subscription".to_owned(),
            state: json!({
                "status": "authorizing",
                "url": "https://example.invalid/auth",
                "code": "ABCD-1234"
            }),
        };
        assert!(auth.is_in_progress());
        assert_eq!(auth.status(), "authorizing");
        assert_eq!(auth.url(), Some("https://example.invalid/auth"));
        assert_eq!(auth.code(), Some("ABCD-1234"));
        assert_eq!(auth.failure_message(), None);

        let failed = ProviderLoginView {
            id: "login-2".to_owned(),
            target: "local".to_owned(),
            provider: "subscription".to_owned(),
            state: json!({ "status": "failed", "message": "Timed out" }),
        };
        assert!(!failed.is_in_progress());
        assert_eq!(failed.failure_message(), Some("Timed out"));
    }
}
