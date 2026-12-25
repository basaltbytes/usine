//! The IDs that this installation of the app has on its instances.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, MovedConnection, atomic_write};

/// This installation has one ID, and another one for each connection that it was added to again after
/// a removal, since an instance never takes a removed ID back from the same member. The IDs aren't in
/// `config.json`, which a member can copy to another computer.
pub(super) struct ComputerIds {
    first: String,
    /// The later IDs, by connection. Two connections can sign two members in to one instance.
    renewed: BTreeMap<String, String>,
    file: PathBuf,
}

impl ComputerIds {
    /// Reads the IDs, and creates the first one when there is no file. Returns the file that the app
    /// can't use, which it leaves as it is: another ID would undo a removal.
    pub(super) fn open(paths: &DesktopPaths) -> Result<Self, PathBuf> {
        let file = paths.data_dir.join("computer-ids.json");
        let renewed = read(&file, |text| serde_json::from_str(text))?;
        Ok(Self {
            first: first_id(paths.data_dir.join("computer-id"))?,
            renewed: renewed.unwrap_or_default(),
            file,
        })
    }

    /// Returns the ID of this computer for `connection`.
    pub(super) fn of(&self, connection: &str) -> &str {
        self.renewed.get(connection).unwrap_or(&self.first)
    }

    /// Returns the ID that this installation has for a connection until it gets another one there.
    pub(super) fn first(&self) -> &str {
        &self.first
    }

    /// Gives this computer a new ID for `connection`, whose instance removed the current one.
    pub(super) fn renew(&mut self, connection: &str) {
        let id = Uuid::new_v4().to_string();
        info!(connection_id = %connection, "This computer gets a new ID on an instance that removed it");
        self.renewed.insert(connection.to_owned(), id);
        self.save();
    }

    /// Keeps the IDs of connections that got another ID in `config.json`.
    pub(super) fn follow(&mut self, moved: &[MovedConnection]) {
        // Two connections can swap their IDs, so this takes every computer ID before it puts one back.
        let ids: Vec<_> = moved
            .iter()
            .filter_map(|conn| Some((conn.to.clone(), self.renewed.remove(&conn.id)?)))
            .collect();
        if !ids.is_empty() {
            self.renewed.extend(ids);
            self.save();
        }
    }

    fn save(&self) {
        let saved = serde_json::to_vec(&self.renewed)
            .map_err(|error| error.to_string())
            .and_then(|text| atomic_write(&self.file, &text).map_err(|error| error.to_string()));
        if let Err(error) = saved {
            warn!(%error, "The new IDs of this computer can't be saved, so they last until the app quits");
        }
    }
}

/// Returns what `file` holds, `None` when there is no file, or the file when the app can't use it.
fn read<T, E: std::fmt::Display>(
    file: &Path,
    parse: impl FnOnce(&str) -> Result<T, E>,
) -> Result<Option<T>, PathBuf> {
    let unusable = |error: &dyn std::fmt::Display| {
        warn!(file = %file.display(), %error, "The ID of this computer can't be read");
        file.to_owned()
    };
    match std::fs::read_to_string(file) {
        Ok(text) => parse(&text).map(Some).map_err(|error| unusable(&error)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(unusable(&error)),
    }
}

/// Returns the ID that this installation created first, and creates it once. An ID that can't be
/// saved would be another one after each start.
fn first_id(file: PathBuf) -> Result<String, PathBuf> {
    let saved = read(&file, |text| Uuid::parse_str(text.trim()))?;
    if let Some(id) = saved {
        return Ok(id.to_string());
    }
    let id = Uuid::new_v4().to_string();
    match atomic_write(&file, id.as_bytes()) {
        Ok(()) => Ok(id),
        Err(error) => {
            warn!(%error, "The ID of this computer can't be saved");
            Err(file)
        }
    }
}
