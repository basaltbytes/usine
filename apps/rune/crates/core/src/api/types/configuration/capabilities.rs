use super::{Deserialize, Serialize, Value};

// ---------------------------------------------------------------------------
// Configuration capabilities & dynamic harness brand marks
// ---------------------------------------------------------------------------

/// A gradient stop in a server-supplied brand mark drawing.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MarkGradientStop {
    pub offset: f32,
    pub color: String,
}

/// Linear gradient fill in a brand mark drawing's `viewBox` coordinate space.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct MarkLinearGradient {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub stops: Vec<MarkGradientStop>,
}

/// Fill style of one SVG path inside a [`MarkDrawing`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum MarkFill {
    Color(String),
    LinearGradient(MarkLinearGradient),
}

fn default_mark_opacity() -> f32 {
    1.0
}

fn default_mark_fill_rule() -> String {
    "nonzero".to_owned()
}

/// One filled SVG path inside a [`MarkDrawing`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkPath {
    pub d: String,
    pub fill: MarkFill,
    #[serde(default = "default_mark_opacity")]
    pub opacity: f32,
    #[serde(default = "default_mark_fill_rule")]
    pub fill_rule: String,
}

/// Vector artwork for one theme variant of a [`BrandMark`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkDrawing {
    pub view_box: [f32; 4],
    pub paths: Vec<MarkPath>,
}

/// Dark-theme rendering instructions for a [`BrandMark`].
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum MarkDarkVariant {
    Drawing(MarkDrawing),
    Mode(String),
}

/// Server-supplied vendor mark for a harness or provider (`@usine/core/agent/mark`).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BrandMark {
    pub light: MarkDrawing,
    pub dark: MarkDarkVariant,
}

impl BrandMark {
    /// Returns the drawing to render in a dark theme and whether it needs a light pill tile.
    pub fn dark_drawing(&self) -> (&MarkDrawing, bool) {
        match &self.dark {
            MarkDarkVariant::Drawing(d) => (d, false),
            MarkDarkVariant::Mode(m) if m == "light-on-tile" => (&self.light, true),
            MarkDarkVariant::Mode(_) => (&self.light, false),
        }
    }
}

/// Terminal resume command metadata for a harness returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResumeCommandView {
    pub command: String,
    #[serde(rename = "homeVariable", default)]
    pub home_variable: Option<String>,
    #[serde(default)]
    pub gateway: bool,
}

/// Billing pool descriptor declared by the harness catalog.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PoolDescriptorView {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub billing: Option<String>,
    #[serde(default, deserialize_with = "deserialize_pool_windows")]
    pub windows: Vec<String>,
}

fn deserialize_pool_windows<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(s)) => {
            if s.is_empty() || s == "none" {
                Ok(Vec::new())
            } else {
                Ok(vec![s])
            }
        }
        Some(Value::Array(items)) => Ok(items
            .into_iter()
            .filter_map(|v| v.as_str().map(ToOwned::to_owned))
            .collect()),
        Some(other) => Err(serde::de::Error::custom(format!(
            "expected string or array for pool windows, got {other}"
        ))),
    }
}

/// Presentation metadata for one harness returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessPresentationView {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub mark: Option<BrandMark>,
    #[serde(default)]
    pub handoff: Option<ResumeCommandView>,
    #[serde(default)]
    pub own_tools: Option<String>,
}

/// Model provider that a worker's API-key variables can name (`KeyedProviderView`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyedProviderView {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct StreamSettingField {
    pub key: String,
    pub label: String,
    pub default: Value,
}

/// The CEL variables and object types available to a loop on a stream.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct StreamEnvironment {
    pub variables: Vec<CelVariable>,
    pub types: Vec<CelObjectType>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct CelVariable {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct CelObjectType {
    pub name: String,
    pub fields: Vec<CelObjectField>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct CelObjectField {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub nullable: bool,
}

/// Descriptor for one loop trigger stream returned by `GET /api/configuration/capabilities`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StreamCapabilityView {
    pub name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub condition: String,
    #[serde(default)]
    pub subject: String,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub labels: bool,
    #[serde(default)]
    pub pull_request: bool,
    #[serde(default)]
    pub backfill: bool,
    #[serde(default)]
    pub loop_keys: Vec<String>,
    #[serde(default)]
    pub setting_fields: Vec<StreamSettingField>,
    #[serde(default)]
    pub environment: Option<StreamEnvironment>,
}

/// Capabilities returned by `GET /api/configuration/capabilities`: supported harnesses,
/// supervisor-capable harnesses, reasoning efforts, harness marks/handoffs, billing pools,
/// form kinds, registered loop streams, worker kinds, and API-key providers.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigurationCapabilitiesView {
    #[serde(default)]
    pub harnesses: Vec<String>,
    #[serde(default)]
    pub harness_details: Vec<HarnessPresentationView>,
    #[serde(default)]
    pub supervisor_harnesses: Vec<String>,
    #[serde(default)]
    pub efforts: Vec<String>,
    #[serde(default)]
    pub pools: Vec<PoolDescriptorView>,
    #[serde(default)]
    pub form_kinds: Vec<String>,
    #[serde(default)]
    pub streams: Vec<StreamCapabilityView>,
    #[serde(default)]
    pub worker_kinds: Vec<String>,
    #[serde(default)]
    pub keyed_providers: Vec<KeyedProviderView>,
}

impl ConfigurationCapabilitiesView {
    pub fn harness(&self, id: &str) -> Option<&HarnessPresentationView> {
        self.harness_details.iter().find(|h| h.id == id)
    }

    pub fn pool(&self, id: &str) -> Option<&PoolDescriptorView> {
        self.pools.iter().find(|p| p.id == id)
    }

    pub fn pool_label<'a>(&'a self, id: &'a str) -> &'a str {
        self.pool(id).map_or(id, |p| p.label.as_str())
    }

    /// Returns the registered stream descriptor named `name`, if advertised by the server.
    pub fn stream(&self, name: &str) -> Option<&StreamCapabilityView> {
        self.streams.iter().find(|s| s.name == name)
    }

    /// Returns the server's registered issue item stream name (e.g. `"github.issue"`).
    pub fn issue_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "item" && !s.pull_request)
            .map(|s| s.name.as_str())
    }

    /// Returns the server's registered pull-request item stream name (e.g. `"github.pr"`).
    pub fn pr_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "item" && s.pull_request)
            .map(|s| s.name.as_str())
    }

    /// Returns the server's registered schedule stream name (e.g. `"schedule"`).
    pub fn schedule_stream_name(&self) -> Option<&str> {
        self.streams
            .iter()
            .find(|s| s.subject == "none")
            .map(|s| s.name.as_str())
    }
}
