//! The IDs that this installation of the app has on its instances.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, MovedConnection, atomic_write};

/// A change of the entry of one connection in `computer-ids.json`, where `None` is no entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(in crate::runtime) struct IdChange {
    before: Option<String>,
    after: Option<String>,
}

/// The changes that aren't in the file yet, by connection. A rename is two of them: one takes the ID
/// from the old name, and the other gives it to the new one.
pub(in crate::runtime) type IdChanges = BTreeMap<String, IdChange>;

/// This installation has one ID, and another one for each connection that it was added to again after
/// a removal, since an instance never takes a removed ID back from the same member. The IDs aren't in
/// `config.json`, which a member can copy to another computer.
pub(super) struct ComputerIds {
    first: String,
    /// The later IDs, by connection. Two connections can sign two members in to one instance.
    renewed: BTreeMap<String, String>,
    /// What changes in `renewed` once it's saved, after a save that failed.
    unsaved: IdChanges,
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
            unsaved: IdChanges::new(),
            file,
        })
    }

    /// Returns the ID of this computer for `connection`, or `None` while a change of it isn't saved.
    /// Conversations would stay with an ID that is gone after the next start.
    pub(super) fn of(&self, connection: &str) -> Option<&str> {
        if self.unsaved.contains_key(connection) {
            return None;
        }
        Some(self.renewed.get(connection).unwrap_or(&self.first))
    }

    /// Returns every change that waits for a save, or `None` when none is for `connection`. The
    /// changes of one edit depend on each other.
    pub(super) fn unsaved(&self, connection: &str) -> Option<&IdChanges> {
        self.unsaved
            .contains_key(connection)
            .then_some(&self.unsaved)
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
        self.change(&ids);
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
            self.change(&ids);
        }
    }

    /// Makes the `changes` that an earlier start of the app couldn't save, which the sign-in of
    /// `connection` kept. Returns whether the change of `connection` is in the file.
    pub(super) fn restore(&mut self, connection: &str, changes: &IdChanges) -> bool {
        // What this start changed is newer than what the sign-in has.
        if self.unsaved.contains_key(connection) {
            return false;
        }
        let waits = |(name, change): &(&String, &IdChange)| {
            self.renewed.get(*name) != change.after.as_ref()
        };
        let waiting: IdChanges = changes
            .iter()
            .filter(waits)
            .map(|(name, change)| (name.clone(), change.clone()))
            .collect();
        // Another sign-in of the same edit can have made them, and its connection can have got a
        // later ID since.
        if !waiting.contains_key(connection) {
            return true;
        }
        info!(connection_id = %connection, "Saving the computer IDs that an earlier start couldn't save");
        for (name, change) in waiting {
            self.unsaved.entry(name).or_insert(change);
        }
        self.save();
        !self.unsaved.contains_key(connection)
    }

    /// Tries a save that failed again. Returns whether there was one.
    pub(super) fn retry_save(&mut self) -> bool {
        if self.unsaved.is_empty() {
            return false;
        }
        info!(file = %self.file.display(), "Saving the new IDs of this computer again");
        self.save();
        true
    }

    /// Returns the later IDs with the changes that aren't saved.
    fn latest(&self) -> BTreeMap<String, String> {
        let mut ids = self.renewed.clone();
        apply(&mut ids, &self.unsaved);
        ids
    }

    /// Changes the later IDs to `ids`. A connection that changes again before a save keeps what the
    /// file is expected to have.
    fn change(&mut self, ids: &BTreeMap<String, String>) {
        let latest = self.latest();
        let names: BTreeSet<_> = latest.keys().chain(ids.keys()).collect();
        for name in names {
            let after = ids.get(name);
            if latest.get(name) == after {
                continue;
            }
            let before = match self.unsaved.remove(name) {
                Some(earlier) => earlier.before,
                None => self.renewed.get(name).cloned(),
            };
            if before.as_ref() != after {
                let after = after.cloned();
                self.unsaved
                    .insert(name.clone(), IdChange { before, after });
            }
        }
        self.save();
    }

    /// Uses the changes once they are in the file, and keeps them for [`Self::retry_save`] until then.
    fn save(&mut self) {
        match self.write() {
            Ok(saved) => {
                self.renewed = saved;
                self.unsaved.clear();
            }
            Err(error) => {
                warn!(file = %self.file.display(), %error, "The new IDs of this computer can't be saved, so their connections get no link");
            }
        }
    }

    /// Makes only the changes in the file, and returns what the file has then. Fails when the app
    /// can't read the file, or when the file has another ID in the place of a change: a member can
    /// restore it at any time, also while the app is closed.
    fn write(&self) -> Result<BTreeMap<String, String>, String> {
        let found =
            read(&self.file, renewed_ids).map_err(|_| "the app can't use the file".to_owned())?;
        for (connection, IdChange { before, after }) in &self.unsaved {
            let there = found.as_ref().and_then(|ids| ids.get(connection));
            if there.is_some() && there != before.as_ref() && there != after.as_ref() {
                return Err(format!("the file has another ID for {connection}"));
            }
        }
        let mut ids = found.unwrap_or_else(|| self.renewed.clone());
        apply(&mut ids, &self.unsaved);
        let text = serde_json::to_vec(&ids).map_err(|error| error.to_string())?;
        atomic_write(&self.file, &text).map_err(|error| error.to_string())?;
        Ok(ids)
    }
}

fn apply(ids: &mut BTreeMap<String, String>, changes: &IdChanges) {
    for (connection, change) in changes {
        match &change.after {
            Some(id) => ids.insert(connection.clone(), id.clone()),
            None => ids.remove(connection),
        };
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
