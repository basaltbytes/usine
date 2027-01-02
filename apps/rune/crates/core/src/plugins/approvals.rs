//! The hosts that the user approved for each plugin, in `approvals.json`.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tracing::warn;

use super::{Permissions, PluginId};
use crate::config::{ConfigError, atomic_write};

/// What `approvals.json` holds: the approved hosts by place, and there by plugin.
#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Approvals {
    /// Those of the plugins folder.
    #[serde(default)]
    user: BTreeMap<PluginId, Permissions>,
    /// The places that only a later version of the app knows.
    #[serde(flatten)]
    others: Map<String, Value>,
}

impl Approvals {
    /// Reads the file at `path`. Nothing is approved without it, or when it has another form.
    pub(crate) fn read(path: &Path) -> Self {
        let read = match fs::read_to_string(path) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Self::default(),
            read => read.and_then(|text| serde_json::from_str(&text).map_err(io::Error::from)),
        };
        read.unwrap_or_else(|error| {
            warn!(path = %path.display(), %error, "No plugin is approved: the approvals can't be read");
            Self::default()
        })
    }

    /// The approved hosts of each plugin in the plugins folder.
    pub(crate) fn of_user(&self) -> &BTreeMap<PluginId, Permissions> {
        &self.user
    }

    /// Replaces the approved hosts of plugin `id`, and writes the file at `path`. After an error,
    /// the approval is only in `self`.
    pub(crate) fn approve(
        &mut self,
        path: &Path,
        id: PluginId,
        permissions: Permissions,
    ) -> Result<(), ConfigError> {
        self.user.insert(id, permissions);
        let json = serde_json::to_vec_pretty(self).map_err(|source| ConfigError::Json {
            path: path.to_path_buf(),
            source,
        })?;
        atomic_write(path, &json)
    }
}
