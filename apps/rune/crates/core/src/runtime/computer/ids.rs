//! The IDs that this installation of the app has on its instances.

use std::collections::BTreeMap;
use std::path::PathBuf;

use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, atomic_write, normalize_origin};

/// This installation has one ID, and another one on each instance that a member removed it from,
/// since an instance never takes a removed ID back. The IDs aren't in `config.json`, which a member
/// can copy to another computer.
pub(super) struct ComputerIds {
    first: String,
    /// The later IDs, by the origin of their instance.
    renewed: BTreeMap<String, String>,
    file: PathBuf,
}

impl ComputerIds {
    pub(super) fn open(paths: &DesktopPaths) -> Self {
        let file = paths.data_dir.join("computer-ids.json");
        let renewed = std::fs::read_to_string(&file).ok().and_then(|text| {
            serde_json::from_str(&text)
                .inspect_err(
                    |error| warn!(%error, "The renewed IDs of this computer can't be read"),
                )
                .ok()
        });
        Self {
            first: first_id(paths),
            renewed: renewed.unwrap_or_default(),
            file,
        }
    }

    /// Returns the ID of this computer on the instance at `origin`.
    pub(super) fn of(&self, origin: &str) -> &str {
        let renewed = self.renewed.get(&normalize_origin(origin));
        renewed.unwrap_or(&self.first)
    }

    /// Returns the ID that no instance has a removed computer for yet.
    pub(super) fn first(&self) -> &str {
        &self.first
    }

    /// Gives this computer a new ID on the instance at `origin`, which removed the current one.
    pub(super) fn renew(&mut self, origin: &str) {
        let id = Uuid::new_v4().to_string();
        info!(%origin, "This computer gets a new ID on an instance that removed it");
        self.renewed.insert(normalize_origin(origin), id);
        let saved = serde_json::to_vec(&self.renewed)
            .map_err(|error| error.to_string())
            .and_then(|text| atomic_write(&self.file, &text).map_err(|error| error.to_string()));
        if let Err(error) = saved {
            warn!(%error, "The new ID of this computer can't be saved, so it lasts until the app quits");
        }
    }
}

/// Returns the ID that this installation created first, and creates it once.
fn first_id(paths: &DesktopPaths) -> String {
    let file = paths.data_dir.join("computer-id");
    if let Ok(text) = std::fs::read_to_string(&file)
        && let Ok(id) = Uuid::parse_str(text.trim())
    {
        return id.to_string();
    }
    let id = Uuid::new_v4().to_string();
    if let Err(error) = atomic_write(&file, id.as_bytes()) {
        warn!(%error, "The ID of this computer can't be saved, so it lasts until the app quits");
    }
    id
}
