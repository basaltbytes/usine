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
    PluginSettings, SavedConnection, is_id_like, same_origin, write_atomically,
};

/// The top-level keys that the app writes.
const APP_KEYS: [&str; 11] = [
    "instance_dir",
    "recent_instances",
    FOLDED_LANES,
    "folded_sidebar",
    CONNECTIONS,
    ACTIVE_CONNECTION,
    "update_channel",
    "app_badge",
    PLUGINS,
    "menu_bar",
    "theme",
];
const CONNECTIONS: &str = "connections";
const FOLDED_LANES: &str = "folded_lanes";
const ACTIVE_CONNECTION: &str = "active_connection_id";
const PLUGINS: &str = "plugins";

/// The keys of a connection that the app leaves out when they have no value.
const OPTIONAL_CONNECTION_KEYS: [&str; 2] = ["device_token_name", "last_used_at"];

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
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct HandEdits {
    pub connections: bool,
    /// The remote connections that got another ID in each edit, oldest edit first.
    pub moved: Vec<Vec<MovedConnection>>,
    pub folds: bool,
    pub update_channel: bool,
    pub presence: bool,
    pub plugins: bool,
    pub theme: bool,
    pub operator: bool,
}

/// A remote connection that an edit gave another ID.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MovedConnection {
    pub id: String,
    pub origin: String,
    /// The new ID.
    pub to: String,
}

/// What the file holds that the app can't use. A save writes it back as it is.
#[derive(Clone, Default)]
struct Unread {
    /// App keys whose value stays until the app sets another one.
    keys: Vec<&'static str>,
    /// Entries of the lists, each with the key of its list and its index there, in ascending order.
    entries: Vec<(&'static str, usize, Value)>,
    /// Lanes whose value stays until the app folds or unfolds them.
    folded_lanes: Document,
}

impl Unread {
    fn has_connections(&self) -> bool {
        self.entries.iter().any(|(key, ..)| *key == CONNECTIONS)
    }

    /// Returns whether an entry for connection `id` was there.
    fn remove_connection(&mut self, id: &str) -> bool {
        let before = self.entries.len();
        self.entries
            .retain(|(key, _, entry)| *key != CONNECTIONS || entry["id"] != id);
        self.entries.len() < before
    }

    /// Adds what the app can't use under `key` to the app's own `value`, each entry at its place.
    fn merge(&self, key: &str, value: Option<Value>) -> Option<Value> {
        let entries = self.entries.iter().filter(|(of, ..)| *of == key);
        let entries: Vec<_> = entries.map(|(_, index, entry)| (*index, entry)).collect();
        match value {
            None if entries.is_empty() => None,
            None | Some(Value::Array(_)) => {
                let mut list = match value {
                    Some(Value::Array(list)) => list,
                    _ => Vec::new(),
                };
                for (index, entry) in entries {
                    list.insert(index.min(list.len()), entry.clone());
                }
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
    /// Whether the file has had a list of connections, which ends the use of the older folder keys.
    listed: bool,
    /// Whether another program emptied the file since the app last looked at it.
    emptied: bool,
    /// Why the last write failed. Only a write that works shows that the problem is gone.
    write_failure: Option<SaveError>,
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
            write_failure: None,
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

    /// Whether the file has every change that [`Self::keep`] applied.
    pub(crate) fn is_saved(&self) -> bool {
        self.unsaved.is_empty()
    }

    /// Returns what hand edits changed since the last call.
    pub(crate) fn take_edits(&mut self) -> HandEdits {
        std::mem::take(&mut self.edits)
    }

    /// Returns the origin of each entry of the file with this ID, usable or not.
    pub(crate) fn origins_of(&self, id: &str) -> Vec<&str> {
        origins_of(&self.document, id).collect()
    }

    /// Reads the file again, and saves the changes that wait for it. When an alert is about a file
    /// that is now missing or empty, this writes the whole file again.
    pub(crate) fn reload(&mut self) {
        let result = self.read().and_then(|found| {
            let lost = !found && self.failure.is_some();
            if self.unsaved.is_empty() && self.write_failure.is_none() && !lost {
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
        if let Err(error @ SaveError::Write(_)) = result {
            self.write_failure = Some(error.clone());
        }
        self.failure = match result {
            Err(error @ (SaveError::Read(_) | SaveError::Write(_))) => Some(error.clone()),
            // The file is fine for every other change, so this lasts only while a change waits.
            Err(error) if !self.unsaved.is_empty() => Some(error.clone()),
            Ok(_) | Err(_) => self.write_failure.clone(),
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
            self.edits.presence |= values.presence() != old.presence();
            self.edits.plugins |= values.plugins != old.plugins;
            self.edits.theme |= values.theme != old.theme;
            self.edits.operator |= values.operator != old.operator;
            let moved = moved_connections(&old.connections, &values.connections, &document);
            if !moved.is_empty() {
                self.edits.moved.push(moved);
            }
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
            if !found || document != self.document || self.write_failure.is_some() {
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
                self.write_failure = None;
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
        let selected = self.selects_connection(values);
        for key in APP_KEYS {
            let value = new.shift_remove(key);
            if unread.keys.contains(&key) {
                let chosen = key == ACTIVE_CONNECTION && selected;
                if value.as_ref() == old.get(key) && !chosen {
                    continue;
                }
                if key == CONNECTIONS {
                    return Err(SaveError::ConnectionsNotAList);
                }
            }
            if key == CONNECTIONS
                && let Some(Value::Array(connections)) = value
            {
                let list = self.render_connections(connections, unread);
                document.insert(key.to_owned(), Value::Array(list));
                continue;
            }
            if key == PLUGINS {
                // The app never removes an entry, so without settings the key stays as it is.
                if let Some(Value::Object(plugins)) = value {
                    let entries = self.render_plugins(plugins);
                    document.insert(key.to_owned(), Value::Object(entries));
                }
                continue;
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

    /// Returns the file's list with the entries of the app's `connections` updated in place. The
    /// other entries stay as they are, unless a removal took them out of `unread`.
    fn render_connections(&self, mut connections: Vec<Value>, unread: &Unread) -> Vec<Value> {
        let entries = self.document.get(CONNECTIONS).and_then(Value::as_array);
        let is_unread = |index| {
            let mut unread = unread.entries.iter();
            unread.any(|(key, at, _)| *key == CONNECTIONS && *at == index)
        };
        let mut list = Vec::new();
        for (index, entry) in entries.into_iter().flatten().enumerate() {
            if is_unread(index) {
                list.push(entry.clone());
            } else if let Some(at) = connections.iter().position(|c| c["id"] == entry["id"]) {
                list.push(update_connection(entry, connections.remove(at)));
            }
        }
        list.extend(connections);
        list
    }

    /// Returns the file's object with the app's `plugins` set in it. An entry keeps its other keys,
    /// and one that the app can't use stays until the app sets it.
    fn render_plugins(&self, plugins: Document) -> Document {
        let entries = self.document.get(PLUGINS).and_then(Value::as_object);
        let mut entries = entries.cloned().unwrap_or_default();
        for (id, settings) in plugins {
            match (entries.get_mut(&id), settings) {
                (Some(Value::Object(entry)), Value::Object(settings)) => entry.extend(settings),
                (_, settings) => {
                    entries.insert(id, settings);
                }
            }
        }
        entries
    }

    /// Whether `values` hold a new choice of the active connection, which can be the one that the
    /// app opened because it can't read the file's own choice. Only a choice updates this time.
    fn selects_connection(&self, values: &PersistedConfig) -> bool {
        let used = |values: &PersistedConfig| values.active_connection()?.last_used_at;
        used(values) != used(&self.saved)
    }
}

/// Sets the app's own keys in the `entry` of a connection, and keeps the others.
fn update_connection(entry: &Value, connection: Value) -> Value {
    let (Value::Object(mut entry), Value::Object(connection)) = (entry.clone(), connection) else {
        return entry.clone();
    };
    for key in OPTIONAL_CONNECTION_KEYS {
        if !connection.contains_key(key) {
            entry.shift_remove(key);
        }
    }
    entry.extend(connection);
    Value::Object(entry)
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
        app_badge: reader.key("app_badge", "`true` or `false`"),
        plugins: reader.plugins(),
        menu_bar: reader.key("menu_bar", "`true` or `false`"),
        theme: reader.key("theme", "a string"),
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
                    self.unread.entries.push((key, index, entry.clone()));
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
        for (index, (lane, value)) in lanes.iter().enumerate() {
            if let Some(folded) = value.as_bool() {
                values.insert(lane.clone(), folded);
            } else {
                let place = place(lane, index);
                let problem = format!("{FOLDED_LANES}[{place}] (expected `true` or `false`)");
                self.skipped.push(problem);
                self.unread.folded_lanes.insert(lane.clone(), value.clone());
            }
        }
        values
    }

    fn plugins(&mut self) -> BTreeMap<String, PluginSettings> {
        let entries = match self.document.get(PLUGINS) {
            None => return BTreeMap::new(),
            Some(Value::Object(entries)) => entries,
            Some(_) => {
                self.skip_key(PLUGINS, "an object");
                return BTreeMap::new();
            }
        };
        let mut values = BTreeMap::new();
        for (index, (id, entry)) in entries.iter().enumerate() {
            let problem = match (entry.as_object(), &entry["enabled"]) {
                (None, _) => " (expected an object)",
                (_, Value::Null) => continue,
                (_, Value::Bool(enabled)) => {
                    values.insert(id.clone(), PluginSettings { enabled: *enabled });
                    continue;
                }
                _ => ".enabled (expected `true` or `false`)",
            };
            let place = place(id, index);
            self.skipped.push(format!("{PLUGINS}[{place}]{problem}"));
        }
        values
    }

    fn skip_key(&mut self, key: &'static str, expected: &str) {
        self.skipped.push(format!("{key} (expected {expected})"));
        self.unread.keys.push(key);
    }
}

/// Names a key of an object in a report, or its index when the key can be a secret.
fn place(key: &str, index: usize) -> String {
    if is_id_like(key) {
        format!("\"{key}\"")
    } else {
        index.to_string()
    }
}

fn origins_of<'a>(document: &'a Document, id: &str) -> impl Iterator<Item = &'a str> {
    let entries = document.get(CONNECTIONS).and_then(Value::as_array);
    let entries = entries.into_iter().flatten();
    entries
        .filter(move |entry| entry["id"] == id)
        .filter_map(|entry| entry["origin"].as_str())
}

/// Returns the remote connections of `old` that `new`, read from `document`, has under another ID:
/// each one is gone, and an entry for the same server is new.
fn moved_connections(
    old: &[SavedConnection],
    new: &[SavedConnection],
    document: &Document,
) -> Vec<MovedConnection> {
    let has = |list: &[SavedConnection], id: &str, origin: &str| {
        list.iter().any(|conn| conn.id == id && conn.is_to(origin))
    };
    let mut added: Vec<_> = new
        .iter()
        .filter(|conn| conn.origin().is_some_and(|to| !has(old, &conn.id, to)))
        .collect();
    let remote = old.iter().filter_map(|conn| Some((conn, conn.origin()?)));
    let left = remote.filter(|(conn, origin)| !has(new, &conn.id, origin));
    left.filter_map(|(conn, origin)| {
        // An entry that an edit broke is still this connection.
        let broken = origins_of(document, &conn.id).any(|other| same_origin(other, origin));
        let to = added
            .iter()
            .position(|conn| !broken && conn.is_to(origin))?;
        Some(MovedConnection {
            id: conn.id.clone(),
            origin: origin.to_owned(),
            to: added.remove(to).id.clone(),
        })
    })
    .collect()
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
