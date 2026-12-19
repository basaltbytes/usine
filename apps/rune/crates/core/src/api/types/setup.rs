//! Setup onboarding state and dynamic provider connection DTOs.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{BrandMark, Notice, plain_text};

/// One GitHub access problem paired with its rendered [`Notice`] (`@usine/api/AccessProblemEntry`).
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
pub struct AccessProblemEntry {
    #[serde(default)]
    pub problem: Value,
    #[serde(default)]
    pub notice: Notice,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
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

    /// Returns whether a `Repositories` setup state still requires the first member to sign in.
    pub fn needs_sign_in(&self) -> bool {
        self.raw.get("signIn").and_then(Value::as_bool) == Some(true)
    }

    /// Returns whether GitHub sign-in is configured on a `Repositories` setup state.
    pub fn github_available(&self) -> bool {
        self.raw.get("github").and_then(Value::as_bool) == Some(true)
    }

    /// Returns whether a `NoApp` setup state has previously replaced GitHub App credentials.
    pub fn replaced(&self) -> bool {
        self.raw.get("replaced").and_then(Value::as_bool) == Some(true)
    }

    /// Returns registry repository names (`owner/repo`) listed on `NoApp` or `MissingKey` states.
    pub fn repositories(&self) -> Vec<String> {
        self.raw
            .get("repositories")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Returns distinct GitHub account owners listed on `NoApp` or `MissingKey` states.
    pub fn owners(&self) -> Vec<SetupGitHubAccount> {
        self.raw
            .get("owners")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| serde_json::from_value::<SetupGitHubAccount>(v.clone()).ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn suggested_organization(&self) -> Option<String> {
        match self.owners().as_slice() {
            [owner] if owner.account_type == "Organization" => Some(owner.login.clone()),
            _ => None,
        }
    }

    /// Decodes `problems` entries from setup state, supporting both `{ problem, notice }` entries
    /// (`#1664`) and legacy flat problem objects.
    pub fn problems(&self) -> Vec<AccessProblemEntry> {
        let Some(arr) = self.raw.get("problems").and_then(Value::as_array) else {
            return Vec::new();
        };
        arr.iter()
            .map(|entry| {
                if entry.get("notice").is_some()
                    && let Ok(parsed) = serde_json::from_value::<AccessProblemEntry>(entry.clone())
                {
                    return parsed;
                }
                let title = entry
                    .get("_tag")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                let message = entry
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                AccessProblemEntry {
                    problem: entry.clone(),
                    notice: Notice {
                        title,
                        message,
                        ..Notice::default()
                    },
                }
            })
            .collect()
    }

    /// Returns the rendered [`Notice`] for each access problem reported on the setup state.
    pub fn problem_notices(&self) -> Vec<Notice> {
        self.problems()
            .into_iter()
            .map(|entry| entry.notice)
            .collect()
    }

    /// Returns plain-text descriptions of each access problem from its [`Notice`] title and message.
    pub fn problem_messages(&self) -> Vec<String> {
        self.problems()
            .into_iter()
            .filter_map(|entry| {
                let title = entry.notice.title_plain();
                let msg = entry.notice.message_plain();
                let title_trimmed = title.trim();
                let msg_trimmed = msg.trim();
                match (!title_trimmed.is_empty(), !msg_trimmed.is_empty()) {
                    (true, true) if title_trimmed != msg_trimmed => {
                        Some(format!("{title_trimmed}: {msg_trimmed}"))
                    }
                    (_, true) => Some(msg_trimmed.to_owned()),
                    (true, false) => Some(title_trimmed.to_owned()),
                    (false, false) => entry
                        .problem
                        .get("message")
                        .and_then(Value::as_str)
                        .or_else(|| entry.problem.get("_tag").and_then(Value::as_str))
                        .map(plain_text),
                }
            })
            .collect()
    }
}

/// GitHub user or organization account returned in `NoApp` and `MissingKey` setup states.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct SetupGitHubAccount {
    pub login: String,
    #[serde(rename = "type", default)]
    pub account_type: String,
}

/// Response returned by `POST /api/setup/manifest`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct SetupManifestResponse {
    pub action: String,
    pub manifest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
}

/// Result of choosing how the instance acts on GitHub (`POST /api/setup/identity`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum SetupIdentityOutcome {
    Saved,
    AccessRefused {
        #[serde(default)]
        repositories: Vec<SetupIdentityRefusedRepo>,
    },
}

/// Registry repository that the operator's personal identity cannot access during setup.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct SetupIdentityRefusedRepo {
    pub repository: String,
    pub message: String,
}

/// Compatibility alias for [`SetupIdentityRefusedRepo`].
pub type SetupRepoRefusal = SetupIdentityRefusedRepo;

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
    fn only_a_single_organization_prefills_the_app_owner() {
        let suggestion = |owners| {
            SetupStateView {
                raw: json!({"_tag": "NoApp", "owners": owners}),
            }
            .suggested_organization()
        };
        let humans = json!({"login": "Humans-Connexion", "type": "Organization"});
        assert_eq!(
            suggestion(json!([humans])).as_deref(),
            Some("Humans-Connexion")
        );
        assert_eq!(
            suggestion(json!([{"login":"andril-huco","type":"User"}])),
            None
        );
        assert_eq!(suggestion(json!([{"login":"acme","type":"Unknown"}])), None);
        assert_eq!(
            suggestion(json!([humans, {"login":"acme","type":"Organization"}])),
            None
        );
        assert_eq!(suggestion(json!([])), None);
    }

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
        assert!(repos_needs_signin.needs_sign_in());
        assert!(repos_needs_signin.github_available());

        let no_app = SetupStateView {
            raw: json!({
                "_tag": "NoApp",
                "owners": [{ "login": "acme", "type": "Organization" }],
                "repositories": ["acme/core", "acme/web"],
                "replaced": true,
                "personal": { "_tag": "PersonalUnavailable", "message": "gh not signed in" }
            }),
        };
        assert!(no_app.replaced());
        assert_eq!(no_app.repositories(), vec!["acme/core", "acme/web"]);
        assert_eq!(
            no_app.owners(),
            vec![SetupGitHubAccount {
                login: "acme".to_owned(),
                account_type: "Organization".to_owned(),
            }]
        );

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

    #[test]
    fn setup_problems_decode_access_problem_entries_and_unescape_notice_text() {
        let state = SetupStateView {
            raw: json!({
                "_tag": "Repositories",
                "signIn": false,
                "problems": [
                    {
                        "problem": { "_tag": "RepositoryNotFound", "repository": "acme/missing" },
                        "notice": {
                            "code": "github.repo_missing",
                            "data": { "repository": "acme/missing" },
                            "severity": "error",
                            "title": "Repository acme\\/missing unavailable",
                            "message": "Check access to acme\\_missing\\.",
                            "actions": [{
                                "_tag": "Open",
                                "label": "Open settings",
                                "url": "https://github.com/settings/installations"
                            }]
                        }
                    },
                    {
                        "_tag": "LegacyFlatProblem",
                        "message": "Legacy error"
                    }
                ]
            }),
        };

        let entries = state.problems();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].notice.code, "github.repo_missing");
        assert_eq!(entries[0].notice.actions.len(), 1);
        assert_eq!(entries[1].notice.title, "LegacyFlatProblem");

        let notices = state.problem_notices();
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[0].severity, "error");

        let messages = state.problem_messages();
        assert_eq!(
            messages,
            vec![
                "Repository acme\\/missing unavailable: Check access to acme_missing.",
                "LegacyFlatProblem: Legacy error",
            ]
        );
    }
}
