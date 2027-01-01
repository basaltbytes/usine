//! What `config.json` says about running conversations on this computer.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use tracing::warn;

use super::PersistedConfig;
use crate::api::types::Effort;

/// The most characters of a computer's name on an instance.
const MAX_COMPUTER_NAME: usize = 100;

/// The member's choices for the conversations of one connection.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ComputerSettings {
    /// Whether this computer runs the member's conversations.
    #[serde(default)]
    pub enabled: bool,
    /// What the member calls this computer, or `None` for its host name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The agent and model of new conversations, each `None` for the first that fits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The effort of new conversations, or `None` for the default one of the agent.
    #[serde(
        default,
        deserialize_with = "read_effort",
        skip_serializing_if = "Option::is_none"
    )]
    pub effort: Option<Effort>,
    /// Whether the member answered the app's offer to use this computer, which it makes once.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub answered: bool,
    #[serde(flatten)]
    other: Map<String, Value>,
}

/// Reads a value that an instance refuses, such as a number, as no effort.
fn read_effort<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Effort>, D::Error> {
    let value = Value::deserialize(deserializer)?;
    let effort = value.as_str().and_then(Effort::new);
    if effort.is_none() && !value.is_null() {
        warn!(%value, "Not an effort. Using the default one of the agent");
    }
    Ok(effort)
}

/// The operator's own binary of an agent.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HarnessSettings {
    /// `None` runs the binary on the login shell's `PATH`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

/// The settings of each agent, by its ID.
pub type Harnesses = BTreeMap<String, HarnessSettings>;

/// Returns the name that this computer has until its member renames it.
pub fn default_computer_name() -> String {
    let host = gethostname::gethostname().to_string_lossy().into_owned();
    let host = host.strip_suffix(".local").unwrap_or(&host);
    clean_computer_name(host).unwrap_or_else(|| "Computer".to_owned())
}

/// Returns `name` as an instance accepts it, or `None` for a blank one.
pub(crate) fn clean_computer_name(name: &str) -> Option<String> {
    let name: String = name.trim().chars().take(MAX_COMPUTER_NAME).collect();
    let name = name.trim_end();
    (!name.is_empty()).then(|| name.to_owned())
}

impl PersistedConfig {
    /// Returns what the member chose for connection `id`.
    pub fn computer_settings(&self, id: &str) -> ComputerSettings {
        self.connection_by_id(id)
            .and_then(|connection| connection.computer.clone())
            .unwrap_or_default()
    }

    /// Applies `change` to the settings of connection `id`, if the file still has it.
    pub(crate) fn change_computer(&mut self, id: &str, change: impl Fn(&mut ComputerSettings)) {
        if let Some(connection) = self.connections.iter_mut().find(|conn| conn.id == id) {
            change(connection.computer.get_or_insert_default());
        }
    }

    /// Returns the operator's own binary of `harness`, if there is one.
    pub fn harness_path(&self, harness: &str) -> Option<&PathBuf> {
        self.harnesses.get(harness)?.path.as_ref()
    }

    pub(crate) fn set_harness_path(&mut self, harness: &str, path: Option<PathBuf>) {
        let settings = self.harnesses.entry(harness.to_owned()).or_default();
        settings.path = path;
        if *settings == HarnessSettings::default() {
            self.harnesses.remove(harness);
        }
    }
}
