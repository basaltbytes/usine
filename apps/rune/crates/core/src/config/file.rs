//! `config.json` on disk: the one place that writes it. The operator edits the same file by hand
//! while the app runs, so every write reads the file first and leaves alone what the app can't read.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde::de::{DeserializeOwned, Error as _};
use serde_json::{Map, Value};
use thiserror::Error;
use tracing::{info, warn};

use super::{
    ConfigError, MAX_FOLDED_LANES, MAX_RECENT_INSTANCES, OperatorConfig, PersistedConfig,
    SavedConnection, normalize_origin, write_atomically,
};

/// The top-level keys that the app writes.
const APP_KEYS: [&str; 7] = [
    "instance_dir",
    "recent_instances",
    FOLDED_LANES,
    "folded_sidebar",
    CONNECTIONS,
    ACTIVE_CONNECTION,
    "update_channel",
];
const CONNECTIONS: &str = "connections";
const FOLDED_LANES: &str = "folded_lanes";
const ACTIVE_CONNECTION: &str = "active_connection_id";

/// How long an editor may leave the file empty while it saves.
const EDITOR_WRITE: Duration = Duration::from_millis(50);

/// How many times a save starts over because another program wrote the file during it.
const WRITE_ATTEMPTS: usize = 5;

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
    #[error("config.json has no connection with this ID, so nothing was removed")]
    ConnectionNotFound,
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
#[derive(Clone, Default)]
struct Unread {
    /// App keys whose value stays until the app sets another one.
    keys: Vec<&'static str>,
    /// Entries of the lists, each with the key of its list.
    entries: Vec<(&'static str, Value)>,
    /// Lanes whose value stays until the app folds or unfolds them.
    folded_lanes: Document,
}

impl Unread {
    fn has_connections(&self) -> bool {
        self.entries.iter().any(|(key, _)| *key == CONNECTIONS)
    }

    /// Returns whether an entry for connection `id` was there.
    fn remove_connection(&mut self, id: &str) -> bool {
        let before = self.entries.len();
        self.entries
            .retain(|(key, entry)| *key != CONNECTIONS || entry["id"] != id);
        self.entries.len() < before
    }

    /// Adds what the app can't use under `key` to the app's own `value`.
    fn merge(&self, key: &str, value: Option<Value>) -> Option<Value> {
        let entries = self.entries.iter().filter(|(of, _)| *of == key);
        let entries: Vec<Value> = entries.map(|(_, entry)| entry.clone()).collect();
        match value {
            Some(Value::Array(mut list)) => {
                list.extend(entries);
                Some(Value::Array(list))
            }
            Some(Value::Object(mut lanes)) if key == FOLDED_LANES => {
                for (lane, value) in &self.folded_lanes {
                    if !lanes.contains_key(lane) {
                        lanes.insert(lane.clone(), value.clone());
                    }
                }
                Some(Value::Object(lanes))
            }
            None if !entries.is_empty() => Some(Value::Array(entries)),
            value => value,
        }
    }
}

/// The app's preferences and the file that holds them.
pub(crate) struct ConfigFile {
    path: PathBuf,
    /// The text as last read or written, or `None` when there was no file.
    text: Option<String>,
    /// The file as last read or written, except that a missing or empty file changes nothing here.
    document: Document,
    /// The values in `document`.
    saved: PersistedConfig,
    /// The values in `document`, with the changes in `unsaved`.
    values: PersistedConfig,
    unread: Unread,
    /// Whether the app has had a list of connections, which ends the use of the older folder keys.
    listed: bool,
    /// Whether another program emptied the file since the app last looked at it.
    emptied: bool,
    /// Whether the last write failed. Only a write that works shows that the problem is gone.
    write_failed: bool,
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
            text: None,
            document: Document::new(),
            saved: PersistedConfig::default(),
            values: PersistedConfig::default(),
            unread: Unread::default(),
            listed: false,
            emptied: false,
            write_failed: false,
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

    /// Returns whether the file has an entry with this ID, usable or not, for the server `origin`.
    pub(crate) fn has_remote_entry(&self, id: &str, origin: &str) -> bool {
        let entries = self.document.get(CONNECTIONS).and_then(Value::as_array);
        entries.into_iter().flatten().any(|entry| {
            let entry_origin = entry["origin"].as_str().map(normalize_origin);
            entry["id"] == id && entry_origin == Some(normalize_origin(origin))
        })
    }

    /// Reads the file again, and saves the changes that wait for it.
    pub(crate) fn reload(&mut self) {
        let result = self.read().and_then(|found| {
            if !found {
                self.values.operator = OperatorConfig::default();
                self.document.shift_remove("keymap");
                self.document.shift_remove("layout");
            }
            if self.unsaved.is_empty() && !self.write_failed {
                self.emptied = false;
                return Ok(());
            }
            self.write(|_, _| ())
        });
        self.record(&result);
    }

    /// Applies `change` to what the file holds now, and saves it. On failure nothing changes.
    /// `change` runs again each time that another program writes the file during the save.
    pub(crate) fn save<T>(
        &mut self,
        change: impl Fn(&mut PersistedConfig) -> T,
    ) -> Result<T, SaveError> {
        let result = self.write(|values, _| change(values));
        self.record(&result);
        result
    }

    /// Removes connection `id` from the file, also when the app can't use its entry.
    pub(crate) fn remove_connection(&mut self, id: &str) -> Result<(), SaveError> {
        let result = self.write(|values, unread| {
            values.remove_connection(id).is_some() || unread.remove_connection(id)
        });
        self.record(&result);
        if result? {
            Ok(())
        } else {
            Err(SaveError::ConnectionNotFound)
        }
    }

    /// Applies `change` in the app even when it can't be saved. The file gets it with the next
    /// save that works, so `change` runs more than once and must do the same each time.
    pub(crate) fn keep<T>(
        &mut self,
        change: impl Fn(&mut PersistedConfig) -> T + Send + 'static,
    ) -> T {
        self.save(&change).unwrap_or_else(|error| {
            let value = change(&mut self.values);
            self.unsaved.push(Box::new(move |values| {
                change(values);
            }));
            self.failure = Some(error);
            value
        })
    }

    fn record<T>(&mut self, result: &Result<T, SaveError>) {
        let path = self.path.display();
        match result {
            Ok(_) => info!(%path, "config.json is up to date"),
            Err(error) => warn!(%path, %error, "Changes are not saved to config.json"),
        }
        self.write_failed |= matches!(result, Err(SaveError::Write(_)));
        self.failure = match result {
            Err(error @ (SaveError::Read(_) | SaveError::Write(_))) => Some(error.clone()),
            // The file is fine for every other change, so this lasts only while a change waits.
            Err(error) if !self.unsaved.is_empty() => Some(error.clone()),
            Ok(_) | Err(_) => None,
        };
    }

    /// Adopts the file when it changed since the last read. Returns `false` when it is missing or
    /// empty: it then holds nothing to adopt, and the next save writes it again.
    fn read(&mut self) -> Result<bool, SaveError> {
        let text = read_text(&self.path).map_err(|error| SaveError::Read(reason(error)))?;
        let blank = |text: &Option<String>| text.as_deref().is_none_or(is_blank);
        self.emptied = text.is_some() && blank(&text) && (self.emptied || !blank(&self.text));
        self.text = text;
        let Some(text) = self.text.as_deref().filter(|text| !is_blank(text)) else {
            return Ok(false);
        };
        let document =
            parse_text(&self.path, text).map_err(|error| SaveError::Read(reason(error)))?;
        if document != self.document {
            let (saved, unread) = self.adopt(&document);
            let mut values = saved.clone();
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
            self.saved = saved;
            self.values = values;
            self.unread = unread;
        }
        self.document = document;
        Ok(true)
    }

    fn adopt(&mut self, document: &Document) -> (PersistedConfig, Unread) {
        let (mut values, mut unread) = parse(document);
        self.listed |= document.contains_key(CONNECTIONS);
        migrate(&mut values, &mut unread, !self.listed);
        self.listed |= !values.connections.is_empty();
        (values, unread)
    }

    fn write<T>(
        &mut self,
        change: impl Fn(&mut PersistedConfig, &mut Unread) -> T,
    ) -> Result<T, SaveError> {
        for _ in 0..WRITE_ATTEMPTS {
            let found = self.read()?;
            if std::mem::take(&mut self.emptied) {
                let error = "it is empty, and another program may still be writing it";
                return Err(SaveError::Read(error.to_owned()));
            }
            let mut values = self.values.clone();
            let mut unread = self.unread.clone();
            let value = change(&mut values, &mut unread);
            let document = self.render(&values, &unread)?;
            if !found || document != self.document || self.write_failed {
                let text = serde_json::to_string_pretty(&document)
                    .map_err(|error| SaveError::Write(error.to_string()))?;
                let replaced = replace(&self.path, &text, self.text.as_deref())
                    .map_err(|error| SaveError::Write(reason(error)))?;
                if !replaced {
                    info!(path = %self.path.display(), "config.json changed during a save");
                    continue;
                }
                // An entry that the change made usable, such as the copy of a removed one, loads.
                (self.saved, self.unread) = self.adopt(&document);
                self.values = self.saved.clone();
                self.text = Some(text);
                self.document = document;
                self.write_failed = false;
            } else {
                self.values = values;
            }
            self.unsaved.clear();
            return Ok(value);
        }
        let error = "another program keeps writing it";
        Err(SaveError::Write(error.to_owned()))
    }

    /// Returns the file's document with the app's own keys set from `values`.
    fn render(&self, values: &PersistedConfig, unread: &Unread) -> Result<Document, SaveError> {
        let mut document = self.document.clone();
        let old = app_values(&self.saved)?;
        let mut new = app_values(values)?;
        for key in APP_KEYS {
            let value = new.shift_remove(key);
            if unread.keys.contains(&key) {
                if value.as_ref() == old.get(key) {
                    continue;
                }
                if key == CONNECTIONS {
                    return Err(SaveError::ConnectionsNotAList);
                }
            }
            match unread.merge(key, value) {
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
    let document = match read_text(path)?.filter(|text| !is_blank(text)) {
        Some(text) => parse_text(path, &text)?,
        None => Document::new(),
    };
    Ok(parse(&document).0)
}

fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// Returns `None` when there is no file.
fn read_text(path: &Path) -> Result<Option<String>, ConfigError> {
    let read = || match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(ConfigError::Io {
            path: path.to_path_buf(),
            source,
        }),
    };
    let text = read()?;
    if text.as_deref().is_some_and(is_blank) {
        // An editor empties the file just before it writes it.
        std::thread::sleep(EDITOR_WRITE);
        return read();
    }
    Ok(text)
}

/// The last value of a repeated key counts.
fn parse_text(path: &Path, text: &str) -> Result<Document, ConfigError> {
    let error = |source| ConfigError::Json {
        path: path.to_path_buf(),
        source,
    };
    match serde_json::from_str(text).map_err(error)? {
        Value::Object(document) => Ok(document),
        // The parser's own message quotes the value.
        _ => Err(error(serde_json::Error::custom("expected an object"))),
    }
}

/// Reads each value on its own, so that a wrong one costs only itself. The report of a wrong value
/// says what belongs there and never quotes it, because it can be a secret.
fn parse(document: &Document) -> (PersistedConfig, Unread) {
    let mut unread = Unread::default();
    let mut skipped = Vec::new();
    let mut reader = Reader {
        document,
        unread: &mut unread,
        skipped: &mut skipped,
    };
    let mut ids = HashSet::new();
    let connections = reader.list(CONNECTIONS, |entry| {
        let connection =
            SavedConnection::deserialize(entry).map_err(|_| connection_problem(entry))?;
        if ids.insert(connection.id.clone()) {
            Ok(connection)
        } else {
            Err(".id (expected an ID that no earlier connection has)")
        }
    });
    let folder = |entry: &Value| PathBuf::deserialize(entry).map_err(|_| " (expected a path)");
    let group = |entry: &Value| String::deserialize(entry).map_err(|_| " (expected a string)");
    let mut values = PersistedConfig {
        instance_dir: reader.key("instance_dir", "a path"),
        recent_instances: reader.list("recent_instances", folder),
        folded_lanes: reader.folded_lanes(),
        folded_sidebar: reader.list("folded_sidebar", group).into_iter().collect(),
        connections,
        active_connection_id: reader.key(ACTIVE_CONNECTION, "a string"),
        update_channel: reader.key("update_channel", "`stable` or `next`"),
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
    fn key<T: DeserializeOwned + Default>(&mut self, key: &'static str, expected: &str) -> T {
        let Some(value) = self.document.get(key) else {
            return T::default();
        };
        T::deserialize(value).unwrap_or_else(|_| {
            self.skip_key(key, expected);
            T::default()
        })
    }

    /// Reads the entries of a list. `read` returns what is wrong with one that the app can't use.
    fn list<T>(
        &mut self,
        key: &'static str,
        mut read: impl FnMut(&Value) -> Result<T, &'static str>,
    ) -> Vec<T> {
        let entries = match self.document.get(key) {
            None => return Vec::new(),
            Some(Value::Array(entries)) => entries,
            Some(_) => {
                self.skip_key(key, "a list");
                return Vec::new();
            }
        };
        let mut values = Vec::new();
        for (index, entry) in entries.iter().enumerate() {
            match read(entry) {
                Ok(value) => values.push(value),
                Err(problem) => {
                    self.skipped.push(format!("{key}[{index}]{problem}"));
                    self.unread.entries.push((key, entry.clone()));
                }
            }
        }
        values
    }

    fn folded_lanes(&mut self) -> BTreeMap<String, bool> {
        let lanes = match self.document.get(FOLDED_LANES) {
            None => return BTreeMap::new(),
            Some(Value::Object(lanes)) => lanes,
            Some(_) => {
                self.skip_key(FOLDED_LANES, "an object");
                return BTreeMap::new();
            }
        };
        let mut values = BTreeMap::new();
        for (lane, value) in lanes {
            if let Some(folded) = value.as_bool() {
                values.insert(lane.clone(), folded);
            } else {
                let problem = format!("{FOLDED_LANES}[\"{lane}\"] (expected `true` or `false`)");
                self.skipped.push(problem);
                self.unread.folded_lanes.insert(lane.clone(), value.clone());
            }
        }
        values
    }

    fn skip_key(&mut self, key: &'static str, expected: &str) {
        self.skipped.push(format!("{key} (expected {expected})"));
        self.unread.keys.push(key);
    }
}

/// Returns why `entry` isn't a connection.
fn connection_problem(entry: &Value) -> &'static str {
    let text = |key: &str| entry[key].is_string();
    let target = match entry["kind"].as_str() {
        _ if !entry.is_object() => return " (expected an object)",
        Some("local") => ("instance_dir", ".instance_dir (expected a path)"),
        Some("remote") => ("origin", ".origin (expected a string)"),
        _ => return ".kind (expected `local` or `remote`)",
    };
    if !text("id") {
        ".id (expected a string)"
    } else if !text("name") {
        ".name (expected a string)"
    } else if !text(target.0) {
        target.1
    } else if !entry["last_used_at"].is_null() && !entry["last_used_at"].is_i64() {
        ".last_used_at (expected a whole number)"
    } else {
        ".device_token_name (expected a string)"
    }
}

/// Makes sure that one connection is active, and with `folders`, lists the instances of an older
/// file as connections. While some connection can't be read, neither replaces what the file says.
fn migrate(values: &mut PersistedConfig, unread: &mut Unread, folders: bool) {
    let hidden = unread.has_connections() || unread.keys.contains(&CONNECTIONS);
    if hidden && values.active_connection().is_none() {
        unread.keys.push(ACTIVE_CONNECTION);
    }
    if values.connections.is_empty() && (hidden || !folders) {
        values.active_connection_id = None;
        return;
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
/// Returns `false`, and leaves the file alone, when it no longer holds `expected`.
fn replace(path: &Path, text: &str, expected: Option<&str>) -> Result<bool, ConfigError> {
    let target = link_target(path);
    let permissions = fs::metadata(&target).ok().map(|file| file.permissions());
    write_atomically(&target, text.as_bytes(), permissions, || {
        match fs::read(path) {
            Ok(bytes) => expected.is_some_and(|text| text.as_bytes() == bytes),
            Err(error) => expected.is_none() && error.kind() == io::ErrorKind::NotFound,
        }
    })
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
