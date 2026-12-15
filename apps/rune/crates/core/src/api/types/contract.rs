//! Shared API contract primitives matching `@usine/core` and `@usine/api` (`#1659`, `#1664`, `#1670`).

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

use super::NeedView;

fn default_json_object() -> Value {
    Value::Object(Map::new())
}

/// Removes Markdown backslash escapes inserted by `@usine/core`'s `escapeMarkdown`, matching
/// `packages/core/src/message.ts::plainText` (`/\\([\\`*_~[\]()<>!|#&:.])/gu`).
pub fn plain_text(markdown_escaped: &str) -> String {
    let mut out = String::with_capacity(markdown_escaped.len());
    let mut chars = markdown_escaped.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && let Some(&next) = chars.peek()
            && matches!(
                next,
                '\\' | '`'
                    | '*'
                    | '_'
                    | '~'
                    | '['
                    | ']'
                    | '('
                    | ')'
                    | '<'
                    | '>'
                    | '!'
                    | '|'
                    | '#'
                    | '&'
                    | ':'
                    | '.'
            )
        {
            out.push(next);
            let _ = chars.next();
            continue;
        }
        out.push(ch);
    }
    out
}

/// Server-rendered human message with its catalog code and structured template values.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Message {
    #[serde(default)]
    pub code: String,
    #[serde(default = "default_json_object")]
    pub data: Value,
    #[serde(default)]
    pub message: String,
}

impl Default for Message {
    fn default() -> Self {
        Self {
            code: String::new(),
            data: default_json_object(),
            message: String::new(),
        }
    }
}

impl Message {
    /// Returns the sentence with Markdown escapes removed for plain-text display.
    pub fn plain(&self) -> String {
        plain_text(&self.message)
    }
}

/// Whether one action on a resource is allowed now, and the structured reason when refused.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Can {
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Box<Message>>,
}

impl Default for Can {
    fn default() -> Self {
        Self::allowed()
    }
}

impl Can {
    /// Returns an allowed capability entry (`{ "allowed": true }`).
    pub fn allowed() -> Self {
        Self {
            allowed: true,
            reason: None,
        }
    }

    /// Returns a refused capability entry with no reason message.
    pub fn denied() -> Self {
        Self {
            allowed: false,
            reason: None,
        }
    }

    /// Returns a refused capability entry carrying `reason`.
    pub fn refused(reason: Message) -> Self {
        Self {
            allowed: false,
            reason: Some(Box::new(reason)),
        }
    }

    /// Returns the plain-text refusal sentence when refused and non-empty.
    pub fn reason_plain(&self) -> Option<String> {
        if self.allowed {
            return None;
        }
        self.reason
            .as_deref()
            .map(Message::plain)
            .filter(|s| !s.trim().is_empty())
    }
}

/// Interactive button attached to a [`Notice`] or stalled item.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(tag = "_tag")]
pub enum Action {
    Open {
        label: String,
        url: String,
    },
    Operation {
        label: String,
        operation: String,
        #[serde(default)]
        parameters: Map<String, Value>,
        #[serde(default)]
        repository: Option<String>,
        #[serde(default)]
        confirm: bool,
        #[serde(default)]
        can: Can,
    },
    #[serde(other)]
    Unknown,
}

/// Structured operator notice carrying severity, title, sentence, and repair actions.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    #[serde(default)]
    pub code: String,
    #[serde(default = "default_json_object")]
    pub data: Value,
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub actions: Vec<Action>,
}

impl Default for Notice {
    fn default() -> Self {
        Self {
            code: String::new(),
            data: default_json_object(),
            severity: String::new(),
            title: String::new(),
            message: String::new(),
            actions: Vec::new(),
        }
    }
}

impl Notice {
    /// Returns the plain-text heading with Markdown escapes removed.
    pub fn title_plain(&self) -> String {
        plain_text(&self.title)
    }

    /// Returns the plain-text sentence with Markdown escapes removed.
    pub fn message_plain(&self) -> String {
        plain_text(&self.message)
    }
}

/// Source-provided identity, display label, and optional external URL for a run's item.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ItemRef {
    pub key: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub stream: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub url: Option<String>,
}

/// Verified issue opened by an agent in the run's work repository (`StepResult/Issue`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedIssueView {
    #[serde(rename = "_tag", default)]
    pub tag: String,
    pub number: u64,
    pub url: String,
    pub title: String,
    pub at: String,
}

/// Run lifecycle state carrying its discriminant tag and server-rendered label message.
///
/// Deserializes both the `#1664` tagged object (`{ "_tag": "Running", "label": { ... } }`) and
/// legacy bare strings (`"Running"`), and serializes as `{ "_tag": ..., "label": ... }`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunStateView {
    pub tag: String,
    pub label: Message,
}

impl RunStateView {
    /// Creates a [`RunStateView`] with the given state tag and an empty label message.
    pub fn new(tag: impl Into<String>) -> Self {
        Self {
            tag: tag.into(),
            label: Message::default(),
        }
    }

    /// Returns the run state discriminant tag, such as `"Running"` or `"AwaitingCi"`.
    pub fn as_str(&self) -> &str {
        self.tag.as_str()
    }

    /// Returns the plain-text state label if non-empty, otherwise falls back to the tag.
    pub fn label_text(&self) -> String {
        let plain = self.label.plain();
        if plain.trim().is_empty() {
            self.tag.clone()
        } else {
            plain
        }
    }
}

impl From<&str> for RunStateView {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl From<String> for RunStateView {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

impl AsRef<str> for RunStateView {
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Display for RunStateView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.tag)
    }
}

impl PartialEq<&str> for RunStateView {
    fn eq(&self, other: &&str) -> bool {
        self.tag == *other
    }
}

impl PartialEq<str> for RunStateView {
    fn eq(&self, other: &str) -> bool {
        self.tag == other
    }
}

impl PartialEq<String> for RunStateView {
    fn eq(&self, other: &String) -> bool {
        self.tag == *other
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RunStateWire {
    Legacy(String),
    Tagged {
        #[serde(rename = "_tag")]
        tag: String,
        #[serde(rename = "tag", default)]
        unknown_tag: Option<String>,
        #[serde(default)]
        label: Message,
    },
}

impl<'de> Deserialize<'de> for RunStateView {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match RunStateWire::deserialize(deserializer)? {
            RunStateWire::Legacy(tag) => Ok(Self::new(tag)),
            RunStateWire::Tagged {
                tag,
                unknown_tag,
                label,
            } => {
                let effective_tag = if tag == "Unknown" {
                    unknown_tag.filter(|t| !t.is_empty()).unwrap_or(tag)
                } else {
                    tag
                };
                Ok(Self {
                    tag: effective_tag,
                    label,
                })
            }
        }
    }
}

impl Serialize for RunStateView {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        #[derive(Serialize)]
        struct Wire<'a> {
            #[serde(rename = "_tag")]
            tag: &'a str,
            label: &'a Message,
        }
        Wire {
            tag: &self.tag,
            label: &self.label,
        }
        .serialize(serializer)
    }
}

/// Server-computed capabilities for every operator action on a run.
///
/// Missing fields default to refused (`allowed: false`) so omitted `can` blocks never grant actions.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCan {
    #[serde(default = "Can::denied")]
    pub approve: Can,
    #[serde(default = "Can::denied")]
    pub retry: Can,
    #[serde(default = "Can::denied")]
    pub retry_with_current_agent: Can,
    #[serde(default = "Can::denied")]
    pub edit_and_retry: Can,
    #[serde(default = "Can::denied")]
    pub resolve_failure: Can,
    #[serde(default = "Can::denied")]
    pub apply_ci_labels: Can,
    #[serde(default = "Can::denied")]
    pub pick_outcome: Can,
    #[serde(default = "Can::denied")]
    pub cancel: Can,
    #[serde(default = "Can::denied")]
    pub run_again: Can,
    #[serde(default = "Can::denied")]
    pub intervene: Can,
}

impl Default for RunCan {
    fn default() -> Self {
        Self {
            approve: Can::denied(),
            retry: Can::denied(),
            retry_with_current_agent: Can::denied(),
            edit_and_retry: Can::denied(),
            resolve_failure: Can::denied(),
            apply_ci_labels: Can::denied(),
            pick_outcome: Can::denied(),
            cancel: Can::denied(),
            run_again: Can::denied(),
            intervene: Can::denied(),
        }
    }
}

/// Server-computed merge capability returned on [`super::PullRequestMergeCheckView`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeCan {
    #[serde(default = "Can::denied")]
    pub merge: Can,
}

impl Default for MergeCan {
    fn default() -> Self {
        Self {
            merge: Can::denied(),
        }
    }
}

/// Entity creation capabilities scoped to a single project.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCreateEntityCan {
    #[serde(rename = "loop", default)]
    pub loop_entity: Can,
    #[serde(default)]
    pub label: Can,
}

/// Server-computed capabilities on a [`super::ProjectView`].
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCan {
    #[serde(default)]
    pub create_entity: ProjectCreateEntityCan,
    #[serde(default)]
    pub converse: Can,
}

/// Server-computed capabilities on a [`super::BoardTaskView`].
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardTaskCan {
    #[serde(rename = "move", default)]
    pub move_lane: Can,
}

/// Server-computed capabilities on a [`super::LoopView`] or [`super::LoopFileView`].
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopCan {
    #[serde(default)]
    pub pause: Can,
    #[serde(default)]
    pub unpause: Can,
}

/// Server-computed capabilities on a [`super::WorkerConfigurationView`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCan {
    #[serde(default = "Can::denied")]
    pub run_preflight: Can,
}

impl Default for WorkerCan {
    fn default() -> Self {
        Self {
            run_preflight: Can::denied(),
        }
    }
}

/// Server-computed capabilities on a [`super::ConfigurationEntityView`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationEntityCan {
    #[serde(default = "Can::denied")]
    pub replace_configuration_entity: Can,
    #[serde(default = "Can::denied")]
    pub delete_configuration_entity: Can,
}

impl Default for ConfigurationEntityCan {
    fn default() -> Self {
        Self {
            replace_configuration_entity: Can::denied(),
            delete_configuration_entity: Can::denied(),
        }
    }
}

/// Server-computed capabilities on a [`super::ConfigurationRevisionView`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationRevisionCan {
    #[serde(default = "Can::denied")]
    pub revert_configuration_revision: Can,
}

impl Default for ConfigurationRevisionCan {
    fn default() -> Self {
        Self {
            revert_configuration_revision: Can::denied(),
        }
    }
}

/// Entity creation capabilities on [`InstanceCan`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceCreateEntityCan {
    #[serde(default = "Can::denied")]
    pub settings: Can,
    #[serde(default = "Can::denied")]
    pub worker: Can,
    #[serde(default = "Can::denied")]
    pub repository: Can,
    #[serde(default = "Can::denied")]
    pub project: Can,
    #[serde(default = "Can::denied")]
    pub label: Can,
    #[serde(rename = "loop", default = "Can::denied")]
    pub loop_entity: Can,
    #[serde(default = "Can::denied")]
    pub agent: Can,
    #[serde(default = "Can::denied")]
    pub binding: Can,
    #[serde(default = "Can::denied")]
    pub plugin: Can,
}

impl Default for InstanceCreateEntityCan {
    fn default() -> Self {
        Self {
            settings: Can::denied(),
            worker: Can::denied(),
            repository: Can::denied(),
            project: Can::denied(),
            label: Can::denied(),
            loop_entity: Can::denied(),
            agent: Can::denied(),
            binding: Can::denied(),
            plugin: Can::denied(),
        }
    }
}

/// Server-computed instance-level capabilities returned on `GET /api/auth/session`.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceCan {
    #[serde(default = "Can::denied")]
    pub members: Can,
    #[serde(default = "Can::denied")]
    pub add_member: Can,
    #[serde(default = "Can::denied")]
    pub remove_member: Can,
    #[serde(default = "Can::denied")]
    pub tokens: Can,
    #[serde(default = "Can::denied")]
    pub create_token: Can,
    #[serde(default = "Can::denied")]
    pub set_scopes: Can,
    #[serde(default = "Can::denied")]
    pub revoke_token: Can,
    #[serde(default = "Can::denied")]
    pub upgrade_status: Can,
    #[serde(default = "Can::denied")]
    pub request_upgrade: Can,
    #[serde(default = "Can::denied")]
    pub cancel_upgrade: Can,
    #[serde(rename = "checkGitHubAccess", default = "Can::denied")]
    pub check_github_access: Can,
    #[serde(rename = "githubAccess", default = "Can::denied")]
    pub github_access: Can,
    #[serde(default = "Can::denied")]
    pub workers: Can,
    #[serde(default = "Can::denied")]
    pub configuration_repositories: Can,
    #[serde(default = "Can::denied")]
    pub setup: Can,
    #[serde(default)]
    pub create_entity: InstanceCreateEntityCan,
    #[serde(default = "Can::denied")]
    pub converse: Can,
}

impl Default for InstanceCan {
    fn default() -> Self {
        Self {
            members: Can::denied(),
            add_member: Can::denied(),
            remove_member: Can::denied(),
            tokens: Can::denied(),
            create_token: Can::denied(),
            set_scopes: Can::denied(),
            revoke_token: Can::denied(),
            upgrade_status: Can::denied(),
            request_upgrade: Can::denied(),
            cancel_upgrade: Can::denied(),
            check_github_access: Can::denied(),
            github_access: Can::denied(),
            workers: Can::denied(),
            configuration_repositories: Can::denied(),
            setup: Can::denied(),
            create_entity: InstanceCreateEntityCan::default(),
            converse: Can::denied(),
        }
    }
}

/// Server-computed attention dismissal identity and revision attached to every [`NeedView`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct AttentionRef {
    pub id: String,
    pub revision: String,
}

/// Response returned by `GET /api/views/attention`.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttentionView {
    #[serde(default)]
    pub needs_you: Vec<NeedView>,
    #[serde(default)]
    pub dismissed_needs: Vec<NeedView>,
}

/// Server release and API contract versions returned by `GET /api/versions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiVersions {
    pub release: String,
    pub api: String,
    #[serde(default)]
    pub contract: Option<String>,
    #[serde(default)]
    pub major: Option<u64>,
    #[serde(default)]
    pub revision: Option<u64>,
    #[serde(default)]
    pub minimum_client_revision: Option<u64>,
}

/// Operation declared by a loaded plugin, returned by `GET /api/operations` and inside
/// [`PluginManifestView`].
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginOperationView {
    pub name: String,
    #[serde(default)]
    pub plugin: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub permission: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub confirm: bool,
    #[serde(default)]
    pub parameters: Map<String, Value>,
}

/// Environment-variable secret declared by a plugin manifest.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSecretView {
    pub id: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub variable: Option<String>,
    #[serde(default)]
    pub set: bool,
}

/// Trigger stream contributed by a plugin manifest.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStreamView {
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default = "default_json_object")]
    pub settings: Value,
}

/// Optional host service declared in a plugin manifest's `uses` list.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUseView {
    pub service: String,
    #[serde(default)]
    pub sentence: Message,
}

/// Factory event kind received by a plugin manifest.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginFactoryEventView {
    pub event: String,
    #[serde(default)]
    pub sentence: Message,
}

/// Parsed plugin manifest exposed on [`PluginView`].
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifestView {
    #[serde(default = "default_json_object")]
    pub settings: Value,
    #[serde(default)]
    pub secrets: Vec<PluginSecretView>,
    #[serde(default)]
    pub egress: Vec<String>,
    #[serde(default)]
    pub streams: Vec<PluginStreamView>,
    #[serde(default)]
    pub webhook: bool,
    #[serde(default)]
    pub uses: Vec<PluginUseView>,
    #[serde(default)]
    pub factory_events: Vec<PluginFactoryEventView>,
    #[serde(default)]
    pub operations: Vec<PluginOperationView>,
}

/// One diagnostic finding produced by a plugin's preflight check.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPreflightFindingView {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub message: String,
}

impl PluginPreflightFindingView {
    /// Returns the finding's message with Markdown escapes removed.
    pub fn message_plain(&self) -> String {
        plain_text(&self.message)
    }
}

/// Latest preflight check result for one plugin (`GET /api/configuration/plugins` and
/// `POST /api/plugins/:name/preflight`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginPreflightView {
    pub plugin: String,
    pub outcome: String,
    #[serde(default)]
    pub findings: Vec<PluginPreflightFindingView>,
    #[serde(default)]
    pub at: String,
}

/// Server-computed capabilities on a [`PluginView`].
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCan {
    #[serde(default = "Can::denied")]
    pub run_preflight: Can,
}

impl Default for PluginCan {
    fn default() -> Self {
        Self {
            run_preflight: Can::denied(),
        }
    }
}

/// One bundled or configured plugin returned by `GET /api/configuration/plugins`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginView {
    pub name: String,
    #[serde(default)]
    pub bundled: bool,
    #[serde(default)]
    pub package: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub adapter: Option<String>,
    #[serde(default)]
    pub load: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub preflight: Option<PluginPreflightView>,
    #[serde(default)]
    pub manifest: Option<PluginManifestView>,
    #[serde(default)]
    pub can: PluginCan,
}

/// Response returned by `GET /api/configuration/plugins`.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginsView {
    #[serde(default)]
    pub trust: Message,
    #[serde(default)]
    pub agent_operations: Message,
    #[serde(default)]
    pub plugins: Vec<PluginView>,
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn plain_text_unescapes_all_markdown_characters_matching_core() {
        assert_eq!(
            plain_text(r"Failed in acme\_repo\*1\`code\`\~tilde\~ \[a\]\(b\) \<c\> \!\|#\&"),
            "Failed in acme_repo*1`code`~tilde~ [a](b) <c> !|#&"
        );
        assert_eq!(
            plain_text(r"Open https\://example.com and www\.example.com"),
            "Open https://example.com and www.example.com"
        );
        assert_eq!(plain_text(r"literal \\*star"), r"literal \*star");
        assert_eq!(plain_text(r"keep \n and \q intact"), r"keep \n and \q intact");
        assert_eq!(plain_text(r"trailing \"), r"trailing \");
    }

    #[test]
    fn can_and_run_can_enforce_safe_defaults_and_round_trip() {
        let allowed = Can::default();
        assert!(allowed.allowed);
        assert_eq!(allowed.reason_plain(), None);
        assert_eq!(serde_json::to_value(&allowed).expect("ser"), json!({ "allowed": true }));

        let refused: Can = serde_json::from_value(json!({
            "allowed": false,
            "reason": {
                "code": "access.denied",
                "data": { "permission": "operate" },
                "message": "Need operate on acme\\_core."
            }
        }))
        .expect("de refused");
        assert!(!refused.allowed);
        assert_eq!(
            refused.reason_plain().as_deref(),
            Some("Need operate on acme_core.")
        );

        let default_run_can: RunCan = serde_json::from_value(json!({})).expect("empty RunCan");
        assert!(!default_run_can.approve.allowed);
        assert!(!default_run_can.retry.allowed);
        assert!(!default_run_can.retry_with_current_agent.allowed);
        assert!(!default_run_can.edit_and_retry.allowed);
        assert!(!default_run_can.resolve_failure.allowed);
        assert!(!default_run_can.apply_ci_labels.allowed);
        assert!(!default_run_can.pick_outcome.allowed);
        assert!(!default_run_can.cancel.allowed);
        assert!(!default_run_can.run_again.allowed);
        assert!(!default_run_can.intervene.allowed);

        let default_merge_can: MergeCan =
            serde_json::from_value(json!({})).expect("empty MergeCan");
        assert!(!default_merge_can.merge.allowed);
    }

    #[test]
    fn run_state_view_decodes_tagged_unknown_and_legacy_string() {
        let tagged: RunStateView = serde_json::from_value(json!({
            "_tag": "AwaitingCi",
            "label": {
                "code": "run.state.awaiting_ci",
                "data": { "head": "abc123" },
                "message": "Waiting for CI"
            }
        }))
        .expect("tagged state");
        assert_eq!(tagged, "AwaitingCi");
        assert_eq!(tagged.as_str(), "AwaitingCi");
        assert_eq!(tagged.label_text(), "Waiting for CI");
        assert_eq!(tagged.to_string(), "AwaitingCi");

        let reserialized = serde_json::to_value(&tagged).expect("ser");
        assert_eq!(reserialized["_tag"], json!("AwaitingCi"));
        assert_eq!(reserialized["label"]["message"], json!("Waiting for CI"));

        let legacy: RunStateView = serde_json::from_value(json!("Running")).expect("legacy state");
        assert_eq!(legacy, "Running");
        assert_eq!(legacy.label_text(), "Running");

        let future: RunStateView = serde_json::from_value(json!({
            "_tag": "FutureState",
            "label": {
                "code": "run.state.future",
                "data": {},
                "message": r"Waiting on external\_gate"
            }
        }))
        .expect("future state");
        assert_eq!(future.as_str(), "FutureState");
        assert_eq!(future.label_text(), "Waiting on external_gate");
    }

    #[test]
    fn action_notice_and_plugins_deserialize_wire_shapes() {
        let notice: Notice = serde_json::from_value(json!({
            "code": "sentry.token_expired",
            "data": { "plugin": "sentry" },
            "severity": "error",
            "title": "Sentry token expired",
            "message": "Update `SENTRY\\_TOKEN` and check again.",
            "actions": [
                {
                    "_tag": "Open",
                    "label": "Open Sentry",
                    "url": "https://sentry.io/settings/auth-tokens/"
                },
                {
                    "_tag": "Operation",
                    "label": "Check again now",
                    "operation": "sentry.recheck",
                    "parameters": { "force": true },
                    "repository": null,
                    "confirm": false,
                    "can": { "allowed": true }
                },
                {
                    "_tag": "FutureAction",
                    "label": "Ignored"
                }
            ]
        }))
        .expect("notice");
        assert_eq!(notice.title_plain(), "Sentry token expired");
        assert_eq!(
            notice.message_plain(),
            "Update `SENTRY_TOKEN` and check again."
        );
        assert_eq!(notice.actions.len(), 3);
        assert!(matches!(notice.actions[0], Action::Open { .. }));
        assert!(matches!(
            notice.actions[1],
            Action::Operation {
                ref operation,
                confirm: false,
                ..
            } if operation == "sentry.recheck"
        ));
        assert_eq!(notice.actions[2], Action::Unknown);

        let plugins: PluginsView = serde_json::from_value(json!({
            "trust": { "code": "plugins.trust", "data": {}, "message": "Plugins run in process." },
            "agentOperations": { "code": "plugins.ops", "data": {}, "message": "Grant per token." },
            "plugins": [{
                "name": "github",
                "bundled": true,
                "package": "@usine/plugin-github",
                "version": "0.14.0",
                "level": "0.4",
                "adapter": null,
                "load": "Loaded",
                "reason": null,
                "running": true,
                "preflight": {
                    "plugin": "github",
                    "outcome": "Passed",
                    "findings": [],
                    "at": "2026-12-12T00:00:00Z"
                },
                "manifest": {
                    "settings": {},
                    "secrets": [],
                    "egress": ["api.github.com"],
                    "streams": [{ "name": "github.issue", "label": "Issue", "settings": {} }],
                    "webhook": true,
                    "uses": [],
                    "factoryEvents": [],
                    "operations": [{
                        "name": "github.poll",
                        "label": "Poll now",
                        "permission": "operate",
                        "scope": "repository",
                        "confirm": false
                    }]
                },
                "can": { "runPreflight": { "allowed": true } }
            }]
        }))
        .expect("plugins");
        assert_eq!(plugins.plugins.len(), 1);
        assert!(plugins.plugins[0].can.run_preflight.allowed);
        let manifest = plugins.plugins[0].manifest.as_ref().expect("manifest");
        assert_eq!(manifest.operations[0].name, "github.poll");
    }
}
