//! The open tabs of each saved connection. Only identifiers, titles, positions, and the filters of
//! a history page belong in this file.

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::{info, warn};

use super::{ConfigError, atomic_write};

const FILE: &str = "workspace.json";
const MAX_CONNECTIONS: usize = 20;

/// The tabs that one pane shows. The app reads the tabs, so that it can skip one it doesn't know.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedPane {
    /// The place of the selected tab in `tabs`.
    pub selected: usize,
    pub tabs: Vec<Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SavedWorkspace {
    saved_at: DateTime<Utc>,
    #[serde(default)]
    pub focused_pane: usize,
    pub panes: Vec<SavedPane>,
    /// Closed tabs, with the one closed last at the end.
    #[serde(default)]
    pub closed: Vec<Value>,
}

impl SavedWorkspace {
    /// The tabs of a window with one pane.
    pub fn new(pane: SavedPane, closed: Vec<Value>) -> Self {
        Self {
            panes: vec![pane],
            closed,
            ..Self::default()
        }
    }
}

/// The tabs of each saved connection, by its ID.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct WorkspaceMemory(BTreeMap<String, SavedWorkspace>);

impl WorkspaceMemory {
    pub fn get(&self, connection: &str) -> Option<&SavedWorkspace> {
        self.0.get(connection)
    }

    /// Keeps the tabs of a connection, and forgets the connections that were used longest ago.
    pub fn remember(
        &mut self,
        connection: String,
        mut workspace: SavedWorkspace,
        now: DateTime<Utc>,
    ) {
        workspace.saved_at = now;
        self.0.insert(connection, workspace);
        while self.0.len() > MAX_CONNECTIONS {
            let oldest = self.0.iter().min_by_key(|(_, saved)| &saved.saved_at);
            let Some(oldest) = oldest.map(|(id, _)| id.clone()) else {
                return;
            };
            info!(
                connection = oldest,
                limit = MAX_CONNECTIONS,
                "Forgot the saved tabs of the connection used longest ago"
            );
            self.0.remove(&oldest);
        }
    }

    pub(crate) fn load(data_dir: &Path) -> Self {
        let path = data_dir.join(FILE);
        let read = fs::read(&path).and_then(|bytes| {
            serde_json::from_slice::<BTreeMap<String, Value>>(&bytes).map_err(Into::into)
        });
        let connections = match read {
            Ok(connections) => connections,
            Err(error) if error.kind() == ErrorKind::NotFound => return Self::default(),
            Err(error) => {
                warn!(path = %path.display(), %error, "Ignoring unreadable saved tabs");
                return Self::default();
            }
        };
        let readable = connections.into_iter().filter_map(|(id, saved)| {
            serde_json::from_value(saved)
                .inspect_err(|error| {
                    warn!(connection = id, %error, "Ignoring the unreadable tabs of a connection");
                })
                .ok()
                .map(|saved| (id, saved))
        });
        Self(readable.collect())
    }

    pub(crate) fn save(&self, data_dir: &Path) -> Result<(), ConfigError> {
        let path = data_dir.join(FILE);
        let bytes = serde_json::to_vec(self).map_err(|source| ConfigError::Json {
            path: path.clone(),
            source,
        })?;
        atomic_write(&path, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeDelta;
    use serde_json::json;

    use super::*;

    fn workspace(title: &str) -> SavedWorkspace {
        SavedWorkspace {
            panes: vec![SavedPane {
                selected: 0,
                tabs: vec![json!({"title": title})],
            }],
            ..SavedWorkspace::default()
        }
    }

    #[test]
    fn the_twenty_first_connection_evicts_the_one_that_was_saved_longest_ago() {
        let dir = tempfile::tempdir().unwrap();
        let now = Utc::now();
        let mut memory = WorkspaceMemory::default();
        let at = |n: i64| now + TimeDelta::seconds(n);
        for n in 1..=20 {
            memory.remember(n.to_string(), workspace("first"), at(n));
        }
        memory.remember("1".into(), workspace("again"), at(21));
        memory.remember("21".into(), workspace("first"), at(22));
        memory.save(dir.path()).unwrap();

        let loaded = WorkspaceMemory::load(dir.path());
        assert_eq!(loaded, memory);
        assert_eq!(loaded.get("1").unwrap().panes[0].tabs[0]["title"], "again");
        assert!(loaded.get("2").is_none());
        for n in 3..=21 {
            assert!(loaded.get(&n.to_string()).is_some(), "connection {n}");
        }
    }

    #[test]
    fn an_unreadable_file_or_connection_has_no_tabs_and_leaves_the_others() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            WorkspaceMemory::load(dir.path()),
            WorkspaceMemory::default()
        );
        let path = dir.path().join(FILE);
        fs::write(&path, b"[{").unwrap();
        assert_eq!(
            WorkspaceMemory::load(dir.path()),
            WorkspaceMemory::default()
        );
        let time = "2026-12-24T10:00:00Z";
        let pane = json!({"selected": 0, "tabs": [{"title": "Overview"}]});
        fs::write(
            &path,
            json!({
                "no panes": {"savedAt": time, "panes": 3},
                "no time": {"savedAt": "not a date", "panes": [pane]},
                "misspelled field": {"savedAt": time, "panes": [pane], "close": []},
                "misspelled field of a pane": {
                    "savedAt": time,
                    "panes": [{"selected": 0, "tabs": [], "focussed": true}]
                },
                "kept": {"savedAt": time, "panes": [pane]}
            })
            .to_string(),
        )
        .unwrap();
        let loaded = WorkspaceMemory::load(dir.path());
        assert_eq!(loaded.0.keys().collect::<Vec<_>>(), ["kept"]);
        assert_eq!(loaded.get("kept").unwrap().panes[0].tabs.len(), 1);
    }

    /// Catches times that are compared as text, where an offset changes the order.
    #[test]
    fn the_connection_saved_longest_ago_is_found_across_time_zones() {
        let dir = tempfile::tempdir().unwrap();
        let mut connections = serde_json::Map::new();
        for n in 1..=19 {
            let saved = json!({"savedAt": format!("2026-12-24T12:00:{n:02}Z"), "panes": []});
            connections.insert(format!("later {n}"), saved);
        }
        // An hour before the others, though its text sorts after theirs.
        let oldest = json!({"savedAt": "2026-12-24T13:00:00+02:00", "panes": []});
        connections.insert("oldest".into(), oldest);
        let file = Value::Object(connections).to_string();
        fs::write(dir.path().join(FILE), file).unwrap();

        let mut memory = WorkspaceMemory::load(dir.path());
        memory.remember("new".into(), workspace("new"), Utc::now());

        assert!(memory.get("oldest").is_none());
        assert!(memory.get("later 1").is_some());
    }
}
