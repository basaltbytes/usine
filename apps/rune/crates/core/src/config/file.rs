//! `config.json` on disk: the one place that writes it. The operator edits the same file by hand
//! while the app runs, so every write reads the file first and leaves alone what the app can't read.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use thiserror::Error;
use tracing::{info, warn};

use super::{
    ConfigError, MAX_FOLDED_LANES, MAX_RECENT_INSTANCES, OperatorConfig, PersistedConfig,
    SavedConnection, write_atomically,
};

/// The top-level keys that the app writes.
const APP_KEYS: [&str; 7] = [
    "instance_dir",
    "recent_instances",
    "folded_lanes",
    "folded_sidebar",
    CONNECTIONS,
    ACTIVE_CONNECTION,
    "update_channel",
];
const CONNECTIONS: &str = "connections";
const ACTIVE_CONNECTION: &str = "active_connection_id";

/// How long an editor may leave the file empty while it saves.
const EDITOR_WRITE: Duration = Duration::from_millis(50);

type Document = Map<String, Value>;
type Change = Box<dyn Fn(&mut PersistedConfig) + Send>;

/// Why a change is not in `config.json`.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub(crate) enum SaveError {
    #[error("config.json can't be read: {0}")]
    Read(String),
    #[error("config.json can't be written: {0}")]
    Write(String),
    #[error("`connections` in config.json isn't a list")]
    ConnectionsNotAList,
}

impl SaveError {
    pub(crate) fn is_read(&self) -> bool {
        matches!(self, Self::Read(_))
    }
}

/// What an edit made by hand changed, for the app to show.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct HandEdits {
    pub connections: bool,
    pub folds: bool,
    pub update_channel: bool,
    pub operator: bool,
}

/// What the file holds that the app can't use. A save writes it back as it is.
#[derive(Default)]
struct Unread {
    /// App keys whose value stays until the app sets another one.
    keys: Vec<&'static str>,
    connections: Vec<Value>,
}

/// The app's preferences and the file that holds them.
pub(crate) struct ConfigFile {
    path: PathBuf,
    /// The file as last read or written.
    document: Document,
    values: PersistedConfig,
    unread: Unread,
    /// Changes in `values` that are not in the file yet.
    unsaved: Vec<Change>,
    failure: Option<SaveError>,
    edits: HandEdits,
}

impl ConfigFile {
    /// Reads the file at `path`. When it can't be read, [`Self::failure`] says why, and the values
    /// are the defaults until it can.
    pub(crate) fn open(path: PathBuf) -> Self {
        let mut file = Self {
            path,
            document: Document::new(),
            values: PersistedConfig::default(),
            unread: Unread::default(),
            unsaved: Vec::new(),
            failure: None,
            edits: HandEdits::default(),
        };
        file.reload();
        file.edits = HandEdits::default();
        file
    }

    pub(crate) fn values(&self) -> &PersistedConfig {
        &self.values
    }

    /// Why changes are not being saved, or `None` while they are.
    pub(crate) fn failure(&self) -> Option<&SaveError> {
        self.failure.as_ref()
    }

    /// Returns what hand edits changed since the last call.
    pub(crate) fn take_edits(&mut self) -> HandEdits {
        std::mem::take(&mut self.edits)
    }

    /// Reads the file again, and saves the changes that wait for it.
    pub(crate) fn reload(&mut self) {
        let result = self.read().and_then(|found| {
            if !found {
                self.values.operator = OperatorConfig::default();
                self.document.shift_remove("keymap");
                self.document.shift_remove("layout");
            }
            if self.unsaved.is_empty() {
                return Ok(());
            }
            self.write(|_| ())
        });
        self.record(&result);
    }

    /// Applies `change` to what the file holds now, and saves it. On failure nothing changes.
    pub(crate) fn save<T>(
        &mut self,
        change: impl FnOnce(&mut PersistedConfig) -> T,
    ) -> Result<T, SaveError> {
        let result = self.write(change);
        self.record(&result);
        result
    }

    /// Applies `change` in the app even when it can't be saved. The file gets it with the next
    /// save that works.
    pub(crate) fn keep<T>(
        &mut self,
        change: impl Fn(&mut PersistedConfig) -> T + Send + 'static,
    ) -> T {
        self.save(&change).unwrap_or_else(|_| {
            let value = change(&mut self.values);
            self.unsaved.push(Box::new(move |values| {
                change(values);
            }));
            value
        })
    }

    fn record<T>(&mut self, result: &Result<T, SaveError>) {
        let path = self.path.display();
        match result {
            Ok(_) => info!(%path, "config.json is up to date"),
            Err(error) => warn!(%path, %error, "Changes are not saved to config.json"),
        }
        self.failure = match result {
            Err(error @ (SaveError::Read(_) | SaveError::Write(_))) => Some(error.clone()),
            Ok(_) | Err(SaveError::ConnectionsNotAList) => None,
        };
    }

    /// Adopts the file when it changed since the last read. Returns `false` when it is missing or
    /// empty: it then holds nothing to adopt, and the next save writes it again.
    fn read(&mut self) -> Result<bool, SaveError> {
        let read = read_document(&self.path).map_err(|error| SaveError::Read(reason(error)))?;
        let Some(document) = read else {
            return Ok(false);
        };
        if document != self.document {
            let (mut values, unread) = adopt(&document);
            for change in &self.unsaved {
                change(&mut values);
            }
            let old = &self.values;
            self.edits.connections |= values.connections != old.connections
                || values.active_connection_id != old.active_connection_id;
            self.edits.folds |= values.folded_lanes != old.folded_lanes
                || values.folded_sidebar != old.folded_sidebar;
            self.edits.update_channel |= values.update_channel != old.update_channel;
            self.edits.operator |= values.operator != old.operator;
            self.values = values;
            self.unread = unread;
        }
        self.document = document;
        Ok(true)
    }

    fn write<T>(&mut self, change: impl FnOnce(&mut PersistedConfig) -> T) -> Result<T, SaveError> {
        let found = self.read()?;
        let mut values = self.values.clone();
        let value = change(&mut values);
        let document = self.render(&values)?;
        if !found || document != self.document {
            replace(&self.path, &document).map_err(|error| SaveError::Write(reason(error)))?;
            self.unread = adopt(&document).1;
            self.document = document;
        }
        self.values = values;
        self.unsaved.clear();
        Ok(value)
    }

    /// Returns the file's document with the app's own keys set from `values`.
    fn render(&self, values: &PersistedConfig) -> Result<Document, SaveError> {
        let mut document = self.document.clone();
        let old = app_values(&self.values)?;
        let mut new = app_values(values)?;
        for key in APP_KEYS {
            let value = new.shift_remove(key);
            if self.unread.keys.contains(&key) {
                if value.as_ref() == old.get(key) {
                    continue;
                }
                if key == CONNECTIONS {
                    return Err(SaveError::ConnectionsNotAList);
                }
            }
            match value {
                Some(Value::Array(mut entries)) if key == CONNECTIONS => {
                    entries.extend(self.unread.connections.iter().cloned());
                    document.insert(key.to_owned(), Value::Array(entries));
                }
                Some(value) => {
                    document.insert(key.to_owned(), value);
                }
                None => {
                    document.shift_remove(key);
                }
            }
        }
        Ok(document)
    }
}

/// Reads the values that `path` holds, or the defaults when it is missing or empty.
pub(super) fn load(path: &Path) -> Result<PersistedConfig, ConfigError> {
    let document = read_document(path)?.unwrap_or_default();
    Ok(parse(&document).0)
}

fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

fn read_text(path: &Path) -> Result<Option<String>, ConfigError> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(ConfigError::Io {
            path: path.to_path_buf(),
            source,
        }),
    }
}

/// Returns `None` when the file is missing or empty. The last value of a repeated key counts.
fn read_document(path: &Path) -> Result<Option<Document>, ConfigError> {
    let mut text = read_text(path)?;
    if text.as_deref().is_some_and(is_blank) {
        // An editor empties the file just before it writes it.
        std::thread::sleep(EDITOR_WRITE);
        text = read_text(path)?;
    }
    let Some(text) = text.filter(|text| !is_blank(text)) else {
        return Ok(None);
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|source| ConfigError::Json {
            path: path.to_path_buf(),
            source,
        })
}

fn adopt(document: &Document) -> (PersistedConfig, Unread) {
    let (mut values, mut unread) = parse(document);
    migrate(&mut values, &mut unread);
    (values, unread)
}

/// Reads each key on its own, so that a wrong value costs only its key or its connection.
fn parse(document: &Document) -> (PersistedConfig, Unread) {
    let mut unread = Unread::default();
    let mut skipped = Vec::new();
    let mut connections = Vec::new();
    match document.get(CONNECTIONS) {
        None => {}
        Some(Value::Array(entries)) => {
            for (index, entry) in entries.iter().enumerate() {
                match SavedConnection::deserialize(entry) {
                    Ok(connection) => connections.push(connection),
                    Err(error) => {
                        skipped.push(format!("{CONNECTIONS}[{index}] ({error})"));
                        unread.connections.push(entry.clone());
                    }
                }
            }
        }
        Some(_) => {
            skipped.push(format!("{CONNECTIONS} (expected a list)"));
            unread.keys.push(CONNECTIONS);
        }
    }

    let mut reader = Reader {
        document,
        unread: &mut unread,
        skipped: &mut skipped,
    };
    let mut values = PersistedConfig {
        instance_dir: reader.key("instance_dir"),
        recent_instances: reader.key("recent_instances"),
        folded_lanes: reader.key("folded_lanes"),
        folded_sidebar: reader.key("folded_sidebar"),
        connections,
        active_connection_id: reader.key(ACTIVE_CONNECTION),
        update_channel: reader.key("update_channel"),
        operator: OperatorConfig::default(),
    };
    values.recent_instances.truncate(MAX_RECENT_INSTANCES);
    while values.folded_lanes.len() > MAX_FOLDED_LANES {
        values.folded_lanes.pop_first();
    }
    let operator = |key| document.get(key).cloned().unwrap_or_default();
    values.operator = OperatorConfig {
        keymap: operator("keymap"),
        layout: operator("layout"),
        skipped,
    };
    (values, unread)
}

struct Reader<'a> {
    document: &'a Document,
    unread: &'a mut Unread,
    skipped: &'a mut Vec<String>,
}

impl Reader<'_> {
    fn key<T: DeserializeOwned + Default>(&mut self, key: &'static str) -> T {
        let Some(value) = self.document.get(key) else {
            return T::default();
        };
        T::deserialize(value).unwrap_or_else(|error| {
            self.skipped.push(format!("{key} ({error})"));
            self.unread.keys.push(key);
            T::default()
        })
    }
}

/// Lists the instances of an older file as connections, and makes sure that one is active. While
/// some connection can't be read, neither replaces what the file says.
fn migrate(values: &mut PersistedConfig, unread: &mut Unread) {
    if !unread.connections.is_empty() || unread.keys.contains(&CONNECTIONS) {
        if values.active_connection().is_none() {
            unread.keys.push(ACTIVE_CONNECTION);
        }
        if values.connections.is_empty() {
            values.active_connection_id = None;
            return;
        }
    }
    values.ensure_migrated();
}

fn app_values(values: &PersistedConfig) -> Result<Document, SaveError> {
    match serde_json::to_value(values) {
        Ok(Value::Object(document)) => Ok(document),
        Ok(_) => Ok(Document::new()),
        Err(error) => Err(SaveError::Write(error.to_string())),
    }
}

/// Replaces the file at once, through the link when `path` is one, with the permissions it had.
fn replace(path: &Path, document: &Document) -> Result<(), ConfigError> {
    let bytes = serde_json::to_vec_pretty(document).map_err(|source| ConfigError::Json {
        path: path.to_path_buf(),
        source,
    })?;
    let target = link_target(path);
    let permissions = fs::metadata(&target).ok().map(|file| file.permissions());
    write_atomically(&target, &bytes, permissions)
}

fn link_target(path: &Path) -> PathBuf {
    if let Ok(target) = fs::canonicalize(path) {
        return target;
    }
    // A link to a file that does not exist yet.
    match (fs::read_link(path), path.parent()) {
        (Ok(link), Some(parent)) => parent.join(link),
        _ => path.to_path_buf(),
    }
}

/// The cause alone: the notice names the file.
fn reason(error: ConfigError) -> String {
    match error {
        ConfigError::Json { source, .. } => source.to_string(),
        ConfigError::Io { source, .. } => source.to_string(),
        error => error.to_string(),
    }
}
