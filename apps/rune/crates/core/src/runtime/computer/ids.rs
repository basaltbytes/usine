//! The IDs that this installation of the app has on its instances.

use std::collections::{BTreeMap, BTreeSet};
use std::error::Error;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, MovedConnection, atomic_write};

/// The later IDs, by connection.
type Ids = BTreeMap<String, String>;

/// A change of the entry of one connection in `computer-ids.json`, where `None` is no entry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct IdChange {
    before: Option<String>,
    after: Option<String>,
}

/// What the app couldn't save yet. The parts depend on each other, so they stay together until the
/// file has all of them: a rename takes the ID from the old name and gives it to the new one.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Unsaved {
    changes: BTreeMap<String, IdChange>,
    /// The new names of connections by their old ones, for each edit of `config.json` since the app
    /// can't read the IDs, oldest first.
    renames: Vec<BTreeMap<String, String>>,
}

impl Unsaved {
    pub(super) fn is_empty(&self) -> bool {
        self.changes.is_empty() && self.renames.is_empty()
    }

    /// Returns `saved` with the changes.
    fn apply_to(&self, saved: &Ids) -> Ids {
        let mut ids = saved.clone();
        for (connection, change) in &self.changes {
            match &change.after {
                Some(id) => ids.insert(connection.clone(), id.clone()),
                None => ids.remove(connection),
            };
        }
        ids
    }

    /// Changes the IDs to `ids`. A connection that changes again before a save keeps what the file
    /// is expected to have.
    fn change_to(&mut self, ids: &Ids, saved: &Ids) {
        let latest = self.apply_to(saved);
        let names: BTreeSet<_> = latest.keys().chain(ids.keys()).collect();
        for name in names {
            let after = ids.get(name);
            if latest.get(name) == after {
                continue;
            }
            let before = match self.changes.remove(name) {
                Some(earlier) => earlier.before,
                None => saved.get(name).cloned(),
            };
            if before.as_ref() != after {
                let after = after.cloned();
                self.changes
                    .insert(name.clone(), IdChange { before, after });
            }
        }
    }

    /// Makes changes of the renames, now that the app knows the `saved` IDs. An ID that is already
    /// there for a new name is one that the app never saw, so it is a conflict.
    fn resolve_renames(&mut self, saved: &Ids) {
        let mut ids = self.apply_to(saved);
        let mut unexpected = BTreeSet::new();
        for renames in std::mem::take(&mut self.renames) {
            unexpected.extend(rename(&mut ids, &renames));
        }
        self.change_to(&ids, saved);
        for name in unexpected {
            let after = ids.get(&name).cloned();
            let before = None;
            self.changes.insert(name, IdChange { before, after });
        }
    }

    /// Returns a connection for which `found` has neither the ID from before its change nor the one
    /// after it.
    fn conflict(&self, found: &Ids) -> Option<&str> {
        let mut changes = self.changes.iter();
        let conflict = changes.find(|(connection, change)| {
            let there = found.get(*connection);
            there.is_some() && there != change.before.as_ref() && there != change.after.as_ref()
        });
        conflict.map(|(connection, _)| connection.as_str())
    }
}

/// Gives the connections their new names, and returns the ones that replaced another ID.
fn rename(ids: &mut Ids, renames: &BTreeMap<String, String>) -> Vec<String> {
    // Two connections can swap their names, so this takes every ID before it puts one back.
    let taken: Vec<_> = renames
        .iter()
        .filter_map(|(from, to)| Some((to.clone(), ids.remove(from)?)))
        .collect();
    let replaced = taken.into_iter().filter_map(|(to, id)| {
        let earlier = ids.insert(to.clone(), id);
        earlier.map(|_| to)
    });
    replaced.collect()
}

/// This installation has one ID, and another one for each connection that it was added to again after
/// a removal, since an instance never takes a removed ID back from the same member. The IDs aren't in
/// `config.json`, which a member can copy to another computer.
pub(super) struct ComputerIds {
    data_dir: PathBuf,
    /// What the files have, or the file that the app can't use. It leaves that file as it is:
    /// another ID would undo a removal.
    saved: Result<SavedIds, PathBuf>,
    unsaved: Unsaved,
}

struct SavedIds {
    first: String,
    /// Two connections can sign two members in to one instance.
    renewed: Ids,
}

impl ComputerIds {
    /// Reads the IDs, and creates the first one when there is no file.
    pub(super) fn open(paths: &DesktopPaths) -> Self {
        Self {
            data_dir: paths.data_dir.clone(),
            saved: read_ids(&paths.data_dir),
            unsaved: Unsaved::default(),
        }
    }

    /// Returns the ID of this computer for `connection`, or `None` when the app can't use the files
    /// or a change of it isn't saved. Conversations would stay with an ID that is gone after the
    /// next start.
    pub(super) fn of(&self, connection: &str) -> Option<&str> {
        let saved = self.saved.as_ref().ok()?;
        let renewed = saved.renewed.get(connection);
        let change = self.unsaved.changes.get(connection);
        if change.is_some_and(|change| change.after.as_ref() != renewed) {
            return None;
        }
        Some(renewed.unwrap_or(&saved.first))
    }

    /// Returns the ID that this installation has for a connection until it gets another one there.
    pub(super) fn first(&self) -> Option<&str> {
        self.saved.as_ref().ok().map(|saved| saved.first.as_str())
    }

    /// Returns the file that keeps this computer from having an ID for `connection`.
    pub(super) fn unusable_file(&self, connection: &str) -> Option<PathBuf> {
        match &self.saved {
            Ok(_) => self.of(connection).is_none().then(|| self.file()),
            Err(file) => Some(file.clone()),
        }
    }

    pub(super) fn unsaved(&self) -> &Unsaved {
        &self.unsaved
    }

    /// Takes over what an earlier start of the app couldn't save, unless this one has changes that
    /// are newer. [`Self::read`] and [`Self::save`] finish it.
    pub(super) fn take_over(&mut self, unsaved: Unsaved) {
        if self.unsaved.is_empty() {
            self.unsaved = unsaved;
        }
    }

    /// Gives this computer a new ID for `connection`, whose instance removed the current one.
    pub(super) fn renew(&mut self, connection: &str) {
        let Ok(saved) = &self.saved else {
            return;
        };
        let id = Uuid::new_v4().to_string();
        info!(connection_id = %connection, "This computer gets a new ID on an instance that removed it");
        let mut ids = self.unsaved.apply_to(&saved.renewed);
        ids.insert(connection.to_owned(), id);
        self.unsaved.change_to(&ids, &saved.renewed);
        self.save();
    }

    /// Keeps the IDs of connections that got another ID in `config.json`.
    pub(super) fn follow(&mut self, moved: &[MovedConnection]) {
        let renames = moved.iter().map(|conn| (conn.id.clone(), conn.to.clone()));
        let renames = renames.collect();
        let Ok(saved) = &self.saved else {
            info!(
                ?renames,
                "Keeping the new names of connections until the app can read their IDs"
            );
            self.unsaved.renames.push(renames);
            return;
        };
        let mut ids = self.unsaved.apply_to(&saved.renewed);
        rename(&mut ids, &renames);
        self.unsaved.change_to(&ids, &saved.renewed);
        self.save();
    }

    /// Reads the files again if the app couldn't use them, and finds the IDs of the connections that
    /// were renamed meanwhile. A caller stores [`Self::unsaved`] before it saves them, since a swap
    /// of two names can't be made twice.
    pub(super) fn read(&mut self) {
        if let Err(file) = &self.saved {
            info!(file = %file.display(), "Reading the ID of this computer again");
            self.saved = read_ids(&self.data_dir);
        }
        if let Ok(saved) = &self.saved {
            self.unsaved.resolve_renames(&saved.renewed);
        }
    }

    /// Uses the changes once they are in the file, and keeps them for the next try until then.
    pub(super) fn save(&mut self) {
        let file = self.file();
        let Ok(saved) = &mut self.saved else {
            return;
        };
        if self.unsaved.changes.is_empty() {
            return;
        }
        match write(&file, &saved.renewed, &self.unsaved) {
            Ok(ids) => {
                info!(file = %file.display(), "Saved the new IDs of this computer");
                saved.renewed = ids;
                self.unsaved.changes.clear();
            }
            Err(error) => {
                warn!(file = %file.display(), %error, "The new IDs of this computer can't be saved, so their connections get no link");
            }
        }
    }

    /// Gives up the unsaved changes if one is for `connection` and the file conflicts with them, and
    /// uses the IDs in the file. Returns whether it did.
    pub(super) fn settle_conflict(&mut self, connection: &str) -> bool {
        if !self.unsaved.changes.contains_key(connection) {
            return false;
        }
        let Ok(Some(found)) = read(&self.file(), renewed_ids) else {
            return false;
        };
        let Some(other) = self.unsaved.conflict(&found) else {
            return false;
        };
        info!(connection_id = %connection, conflict = %other, "Using the computer IDs in the file instead of the unsaved ones");
        self.unsaved = Unsaved::default();
        self.saved = read_ids(&self.data_dir);
        true
    }

    /// The file that has the later IDs.
    fn file(&self) -> PathBuf {
        self.data_dir.join(LATER_IDS)
    }
}

const LATER_IDS: &str = "computer-ids.json";

fn read_ids(data_dir: &Path) -> Result<SavedIds, PathBuf> {
    let renewed = read(&data_dir.join(LATER_IDS), renewed_ids)?;
    Ok(SavedIds {
        first: first_id(data_dir.join("computer-id"))?,
        renewed: renewed.unwrap_or_default(),
    })
}

/// Makes only the unsaved changes in the file, and returns what the file has then. `known` is what it
/// had when the app last read it. Fails when the app can't read the file, or when the file has
/// another ID in the place of a change: a member can restore it at any time, also while the app is
/// closed.
fn write(file: &Path, known: &Ids, unsaved: &Unsaved) -> Result<Ids, String> {
    let found = read(file, renewed_ids).map_err(|_| "the app can't use the file".to_owned())?;
    if let Some(connection) = found.as_ref().and_then(|found| unsaved.conflict(found)) {
        return Err(format!("the file has another ID for {connection}"));
    }
    let ids = unsaved.apply_to(found.as_ref().unwrap_or(known));
    if found.as_ref() != Some(&ids) {
        let text = serde_json::to_vec(&ids).map_err(|error| error.to_string())?;
        atomic_write(file, &text).map_err(|error| error.to_string())?;
    }
    Ok(ids)
}

fn renewed_ids(text: &str) -> Result<Ids, Box<dyn Error>> {
    let mut ids: Ids = serde_json::from_str(text)?;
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
