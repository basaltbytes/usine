use super::{Can, Deserialize, Map, Message, Serialize, Value, default_json_object, plain_text};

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
