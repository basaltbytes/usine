//! The IDs that this installation of the app has on its instances.

use std::collections::BTreeMap;
use std::error::Error;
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
    /// What `renewed` becomes once it's saved, after a save that failed.
    unsaved: Option<BTreeMap<String, String>>,
    /// The file that has `renewed`.
    pub(super) file: PathBuf,
}

impl ComputerIds {
    /// Reads the IDs, and creates the first one when there is no file. Returns the file that the app
    /// can't use, which it leaves as it is: another ID would undo a removal.
    pub(super) fn open(paths: &DesktopPaths) -> Result<Self, PathBuf> {
        let file = paths.data_dir.join("computer-ids.json");
        let renewed = read(&file, renewed_ids)?;
        Ok(Self {
            first: first_id(paths.data_dir.join("computer-id"))?,
            renewed: renewed.unwrap_or_default(),
            unsaved: None,
            file,
        })
    }

    /// Returns the ID of this computer for `connection`, or `None` while a change of it isn't saved.
    /// Conversations would stay with an ID that is gone after the next start.
    pub(super) fn of(&self, connection: &str) -> Option<&str> {
        let saved = self.renewed.get(connection);
        let unsaved = self.unsaved.as_ref();
        if unsaved.is_some_and(|ids| ids.get(connection) != saved) {
            return None;
        }
        Some(saved.unwrap_or(&self.first))
    }

    /// Returns the ID that this installation has for a connection until it gets another one there.
    pub(super) fn first(&self) -> &str {
        &self.first
    }

    /// Gives this computer a new ID for `connection`, whose instance removed the current one.
    pub(super) fn renew(&mut self, connection: &str) {
        let id = Uuid::new_v4().to_string();
        info!(connection_id = %connection, "This computer gets a new ID on an instance that removed it");
        let mut ids = self.latest();
        ids.insert(connection.to_owned(), id);
        self.save(ids);
    }

    /// Keeps the IDs of connections that got another ID in `config.json`.
    pub(super) fn follow(&mut self, moved: &[MovedConnection]) {
        let mut ids = self.latest();
        // Two connections can swap their IDs, so this takes every computer ID before it puts one back.
        let taken: Vec<_> = moved
            .iter()
            .filter_map(|conn| Some((conn.to.clone(), ids.remove(&conn.id)?)))
            .collect();
        if !taken.is_empty() {
            ids.extend(taken);
            self.save(ids);
        }
    }

    /// Tries a save that failed again. Returns whether there was one.
    pub(super) fn retry_save(&mut self) -> bool {
        let Some(ids) = self.unsaved.take() else {
            return false;
        };
        info!(file = %self.file.display(), "Saving the new IDs of this computer again");
        self.save(ids);
        true
    }

    fn latest(&self) -> BTreeMap<String, String> {
        self.unsaved.as_ref().unwrap_or(&self.renewed).clone()
    }

    /// Uses `ids` once they are in the file, and keeps them for [`Self::retry_save`] until then.
    fn save(&mut self, ids: BTreeMap<String, String>) {
        let saved = serde_json::to_vec(&ids)
            .map_err(|error| error.to_string())
            .and_then(|text| atomic_write(&self.file, &text).map_err(|error| error.to_string()));
        match saved {
            Ok(()) => {
                self.renewed = ids;
                self.unsaved = None;
            }
            Err(error) => {
                warn!(file = %self.file.display(), %error, "The new IDs of this computer can't be saved, so their connections get no link");
                self.unsaved = Some(ids);
            }
        }
    }
}

fn renewed_ids(text: &str) -> Result<BTreeMap<String, String>, Box<dyn Error>> {
    let mut ids: BTreeMap<String, String> = serde_json::from_str(text)?;
    for id in ids.values_mut() {
        *id = Uuid::parse_str(id)?.to_string();
    }
    Ok(ids)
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
