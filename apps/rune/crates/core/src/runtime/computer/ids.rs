//! The IDs that this installation of the app has on its instances.

use std::collections::BTreeMap;
use std::error::Error;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use tracing::{info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, MovedConnection, atomic_write};

mod unsaved;

pub(super) use unsaved::Unsaved;

/// The later IDs, by connection.
type Ids = BTreeMap<String, String>;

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
        if self.unsaved.has(connection) {
            return None;
        }
        Some(saved.renewed.get(connection).unwrap_or(&saved.first))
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
        let id = new_id();
        info!(connection_id = %connection, "This computer gets a new ID on an instance that removed it");
        self.unsaved.renew(connection, id, &saved.renewed);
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
            self.unsaved.rename_later(renames);
            return;
        };
        self.unsaved.rename(&renames, &saved.renewed);
        self.save();
    }

    /// Reads the files again if the app couldn't use them, and finds the IDs of the connections that
    /// were renamed meanwhile. A caller stores [`Self::unsaved`] before it saves them, since a swap
    /// of two names can't be made twice.
    pub(super) fn read(&mut self) {
        if let Err(file) = &self.saved {
            info!(file = %file.display(), "Reading the ID of this computer again");
            // The member can have deleted a replacement that the app couldn't use, as Settings says.
            if file.ends_with(REPLACEMENT_ID) && !self.file().exists() {
                prepare_replacement(file);
            }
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
        if self.unsaved.is_empty() {
            return;
        }
        match write(&file, &saved.renewed, &self.unsaved) {
            Ok((ids, conflicting)) => {
                if conflicting != self.unsaved {
                    info!(file = %file.display(), "Saved the new IDs of this computer");
                }
                saved.renewed = ids;
                self.unsaved = conflicting;
            }
            Err(error) => {
                warn!(file = %file.display(), %error, "The new IDs of this computer can't be saved, so their connections get no link");
            }
        }
    }

    /// Uses the ID that the file has for `connection` if it conflicts with the unsaved change, and
    /// keeps the changes of other connections for [`Self::save`]. Returns whether it did.
    pub(super) fn settle_conflict(&mut self, connection: &str) -> bool {
        let Ok(Some(found)) = read(&self.file(), renewed_ids) else {
            return false;
        };
        if !self.unsaved.settle(connection, &found) {
            return false;
        }
        info!(connection_id = %connection, "Using the computer ID in the file instead of the unsaved one");
        self.saved = read_ids(&self.data_dir);
        true
    }

    /// The file that has the later IDs.
    fn file(&self) -> PathBuf {
        self.data_dir.join(LATER_IDS)
    }
}

const FIRST_ID: &str = "computer-id";
const LATER_IDS: &str = "computer-ids.json";
/// The ID that replaces the first one once a member deletes a damaged [`LATER_IDS`]. It is on disk,
/// since they can also do that while the app is closed.
const REPLACEMENT_ID: &str = "computer-id.new";

fn read_ids(data_dir: &Path) -> Result<SavedIds, PathBuf> {
    let (first, later) = (data_dir.join(FIRST_ID), data_dir.join(LATER_IDS));
    let replacement = data_dir.join(REPLACEMENT_ID);
    let renewed = match read(&later, renewed_ids) {
        Ok(Some(renewed)) => {
            if remove_replacement(&replacement)? {
                info!("The app can read the IDs of this computer again, so it keeps them");
            }
            renewed
        }
        Ok(None) => {
            use_replacement(&replacement, &first)?;
            Ids::default()
        }
        Err(file) => {
            // A file in a folder that the app can't open may never have been there.
            if file.exists() {
                prepare_replacement(&replacement);
            }
            return Err(file);
        }
    };
    Ok(SavedIds {
        first: first_id(first)?,
        renewed,
    })
}

fn prepare_replacement(replacement: &Path) {
    if replacement.exists() {
        info!("This computer already has the new ID for when its damaged file is deleted");
        return;
    }
    match atomic_write(replacement, new_id().as_bytes()) {
        Ok(()) => info!("This computer gets a new ID once its damaged file is deleted"),
        Err(error) => {
            warn!(%error, "This computer keeps its first ID if its damaged file is deleted");
        }
    }
}

/// Deletes `replacement`, and returns whether there was one. Fails with the file when it stays, since
/// it would replace the first ID later.
fn remove_replacement(replacement: &Path) -> Result<bool, PathBuf> {
    match std::fs::remove_file(replacement) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => {
            warn!(file = %replacement.display(), %error, "The new ID of this computer can't be deleted");
            Err(replacement.to_owned())
        }
    }
}

/// Makes `replacement` the first ID, if there is one. The later IDs are lost with their file, and an
/// instance can have removed the first one. Fails with the file that the app can't use or change, and
/// leaves `first` as it is then.
fn use_replacement(replacement: &Path, first: &Path) -> Result<(), PathBuf> {
    let pending = read(replacement, parse_id);
    if matches!(pending, Ok(None)) {
        return Ok(());
    }
    read(first, parse_id)?;
    if pending.is_err() {
        // No instance knows the ID in this file yet, so another one can take its place.
        if let Err(error) = atomic_write(replacement, new_id().as_bytes()) {
            warn!(file = %replacement.display(), %error, "The new ID of this computer can't be saved");
            return Err(replacement.to_owned());
        }
        info!("This computer gets another new ID, since the app can't use the one that it saved");
    }
    if let Err(error) = std::fs::rename(replacement, first) {
        warn!(file = %first.display(), %error, "The new ID of this computer can't take the place of the first one");
        return Err(first.to_owned());
    }
    info!("This computer gets a new ID, since its damaged file was deleted");
    Ok(())
}

/// Makes the unsaved changes in the file, and returns what the file has then. `known` is what it had
/// when the app last read it. Leaves out and returns the changes for which the file has another ID,
/// since a member can restore it at any time, also while the app is closed. Fails when the app can't
/// use the file.
fn write(file: &Path, known: &Ids, unsaved: &Unsaved) -> Result<(Ids, Unsaved), String> {
    let found = read(file, renewed_ids).map_err(|_| "the app can't use the file".to_owned())?;
    let mut unsaved = unsaved.clone();
    let mut conflicting = Unsaved::default();
    if let Some(found) = &found {
        let (changes, connections) = unsaved.split_conflicts(found);
        conflicting = changes;
        for connection in connections {
            warn!(file = %file.display(), connection_id = %connection, "The file has another computer ID for a connection, so that and the ones that it exchanged names with get no link");
        }
        if unsaved.is_empty() {
            return Ok((known.clone(), conflicting));
        }
    }
    let mut ids = found.as_ref().unwrap_or(known).clone();
    unsaved.apply_to(&mut ids);
    if found.unwrap_or_default() != ids {
        let text = serde_json::to_vec(&ids).map_err(|error| error.to_string())?;
        atomic_write(file, &text).map_err(|error| error.to_string())?;
    }
    Ok((ids, conflicting))
}

fn renewed_ids(text: &str) -> Result<Ids, Box<dyn Error>> {
    let mut ids: Ids = serde_json::from_str(text)?;
    for id in ids.values_mut() {
        *id = Uuid::parse_str(id)?.to_string();
    }
    Ok(ids)
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn parse_id(text: &str) -> Result<String, uuid::Error> {
    Uuid::parse_str(text.trim()).map(|id| id.to_string())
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
    if let Some(id) = read(&file, parse_id)? {
        return Ok(id);
    }
    let id = new_id();
    match atomic_write(&file, id.as_bytes()) {
        Ok(()) => Ok(id),
        Err(error) => {
            warn!(%error, "The ID of this computer can't be saved");
            Err(file)
        }
    }
}
