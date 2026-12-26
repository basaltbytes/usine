//! Persisted multi-connection records and migration helpers for `config.json`.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use url::{Origin, Url};
use uuid::Uuid;

use super::{ComputerSettings, InstanceRef, PersistedConfig, display_origin_host, normalize_path};

/// Connection target stored inside a [`SavedConnection`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConnectionKind {
    /// Local `@usine/server` instance managed by the desktop client.
    Local { instance_dir: PathBuf },
    /// Remote `@usine/server` instance reached over HTTP(S).
    ///
    /// Bearer tokens are never serialized into `config.json`; they are stored in the OS keychain
    /// (or process memory when no keychain is available).
    Remote {
        origin: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        device_token_name: Option<String>,
    },
}

/// Saved local or remote server connection entry persisted in `config.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedConnection {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub kind: ConnectionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
    /// What the member chose about running this connection's conversations on this computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer: Option<ComputerSettings>,
}

/// Normalizes a remote server origin URL by trimming whitespace and trailing slashes.
pub fn normalize_origin(origin: &str) -> String {
    origin.trim().trim_end_matches('/').to_owned()
}

/// The server that a URL names: scheme, host, and port, where a missing port is the default one of
/// the scheme. A text that is not such a URL names no server.
pub(super) fn server_origin(url: &str) -> Option<Origin> {
    let url = Url::parse(url.trim()).ok()?;
    Some(url.origin()).filter(Origin::is_tuple)
}

/// Returns whether two URLs name the same server.
pub(crate) fn same_origin(a: &str, b: &str) -> bool {
    server_origin(a).is_some_and(|a| server_origin(b) == Some(a))
}

impl SavedConnection {
    /// Builds a local connection entry with a normalized path, folder-basename display name, and
    /// deterministic ID derived from the normalized path.
    pub fn local(instance_dir: PathBuf) -> Self {
        let normalized = normalize_local_dir(instance_dir);
        let id = stable_local_id(&normalized);
        let name = friendly_local_name(&normalized);
        Self {
            id,
            name,
            kind: ConnectionKind::Local {
                instance_dir: normalized,
            },
            last_used_at: None,
            computer: None,
        }
    }

    /// Builds a remote connection entry with a normalized origin (trailing `/` removed) and a
    /// display name defaulting to [`display_origin_host`].
    pub fn remote(origin: String, name: Option<String>) -> Self {
        let normalized = normalize_origin(&origin);
        let display_name = clean_name(name).unwrap_or_else(|| display_origin_host(&normalized));
        Self {
            id: new_connection_id(),
            name: display_name,
            kind: ConnectionKind::Remote {
                origin: normalized,
                device_token_name: None,
            },
            last_used_at: None,
            computer: None,
        }
    }

    /// Returns `true` when this entry targets a remote server origin.
    pub fn is_remote(&self) -> bool {
        matches!(self.kind, ConnectionKind::Remote { .. })
    }

    /// Returns `true` when this entry targets a managed local instance directory.
    pub fn is_local(&self) -> bool {
        matches!(self.kind, ConnectionKind::Local { .. })
    }

    /// Returns the normalized remote origin URL, or `None` for local connections.
    pub fn origin(&self) -> Option<&str> {
        match &self.kind {
            ConnectionKind::Remote { origin, .. } => Some(origin.as_str()),
            ConnectionKind::Local { .. } => None,
        }
    }

    /// Returns whether this entry targets the remote server `origin`.
    pub(crate) fn is_to(&self, origin: &str) -> bool {
        self.origin().is_some_and(|own| same_origin(own, origin))
    }

    /// Returns the local instance directory path, or `None` for remote connections.
    pub fn instance_dir(&self) -> Option<&Path> {
        match &self.kind {
            ConnectionKind::Local { instance_dir } => Some(instance_dir.as_path()),
            ConnectionKind::Remote { .. } => None,
        }
    }

    /// Returns the instance that this entry targets, whatever its ID.
    pub fn instance(&self) -> Option<InstanceRef> {
        match &self.kind {
            ConnectionKind::Local { instance_dir } => InstanceRef::local(instance_dir),
            ConnectionKind::Remote { origin, .. } => InstanceRef::remote(origin),
        }
    }

    /// Returns the human-readable device token label for remote connections, if recorded.
    pub fn device_token_name(&self) -> Option<&str> {
        match &self.kind {
            ConnectionKind::Remote {
                device_token_name, ..
            } => device_token_name.as_deref(),
            ConnectionKind::Local { .. } => None,
        }
    }
}

impl PersistedConfig {
    /// Migrates legacy `instance_dir` and `recent_instances` entries into `connections` when
    /// `connections` is empty, and ensures `active_connection_id` points to a valid entry. Call it
    /// with an empty list only for a file that has no `connections` key.
    ///
    /// A brand-new config with no saved connections and no legacy folder paths stays empty so the
    /// desktop app can show its first-launch welcome screen before creating a local workspace.
    pub fn ensure_migrated(&mut self) {
        if self.connections.is_empty() {
            let mut candidates = Vec::new();
            if let Some(dir) = self.instance_dir.clone() {
                candidates.push(dir);
            }
            candidates.extend(self.recent_instances.iter().cloned());
            if candidates.is_empty() {
                self.active_connection_id = None;
                return;
            }

            let mut seen_dirs = Vec::new();
            for dir in candidates {
                let conn = SavedConnection::local(dir);
                if let Some(norm) = conn.instance_dir().map(Path::to_path_buf)
                    && !seen_dirs.contains(&norm)
                {
                    seen_dirs.push(norm);
                    self.connections.push(conn);
                }
            }

            self.active_connection_id = self.connections.first().map(|c| c.id.clone());
            return;
        }

        let active_exists = self
            .active_connection_id
            .as_deref()
            .and_then(|id| self.connection_by_id(id))
            .is_some();
        if !active_exists {
            self.active_connection_id = self.connections.first().map(|c| c.id.clone());
        }
    }

    /// Inserts or updates a local connection deduplicated by normalized `instance_dir`, marks it
    /// active, refreshes `last_used_at`, and keeps legacy `instance_dir` and `recent_instances` in
    /// sync.
    ///
    /// Returns the connection ID.
    pub fn upsert_local_connection(&mut self, dir: PathBuf, name: Option<String>) -> String {
        let normalized = normalize_local_dir(dir);
        self.record_instance(normalized.clone());
        let now = Utc::now().timestamp();
        let cleaned_name = clean_name(name);

        if let Some(existing) = self.connections.iter_mut().find(|conn| {
            conn.instance_dir().is_some_and(|existing_dir| {
                normalize_local_dir(existing_dir.to_path_buf()) == normalized
            })
        }) {
            if let Some(custom_name) = cleaned_name {
                existing.name = custom_name;
            }
            if let ConnectionKind::Local { instance_dir } = &mut existing.kind {
                *instance_dir = normalized;
            }
            existing.last_used_at = Some(now);
            let id = existing.id.clone();
            self.active_connection_id = Some(id.clone());
            return id;
        }

        let mut conn = SavedConnection::local(normalized);
        if let Some(custom_name) = cleaned_name {
            conn.name = custom_name;
        }
        conn.last_used_at = Some(now);
        let id = conn.id.clone();
        self.connections.push(conn);
        self.active_connection_id = Some(id.clone());
        id
    }

    /// Inserts or updates a remote connection deduplicated by normalized `origin`, marks it
    /// active, and refreshes `last_used_at`.
    ///
    /// Returns the connection ID.
    pub fn upsert_remote_connection(&mut self, origin: String, name: Option<String>) -> String {
        self.upsert_remote_connection_as(new_connection_id(), origin, name)
    }

    /// Does the same as [`Self::upsert_remote_connection`], and gives a new connection `new_id`.
    pub(crate) fn upsert_remote_connection_as(
        &mut self,
        new_id: String,
        origin: String,
        name: Option<String>,
    ) -> String {
        let normalized = normalize_origin(&origin);
        let now = Utc::now().timestamp();
        let cleaned_name = clean_name(name);

        let mut connections = self.connections.iter_mut();
        if let Some(existing) = connections.find(|conn| conn.is_to(&normalized)) {
            if let Some(custom_name) = cleaned_name {
                existing.name = custom_name;
            }
            if let ConnectionKind::Remote { origin, .. } = &mut existing.kind {
                *origin = normalized;
            }
            existing.last_used_at = Some(now);
            let id = existing.id.clone();
            self.active_connection_id = Some(id.clone());
            return id;
        }

        let mut conn = SavedConnection::remote(normalized, cleaned_name);
        conn.id = new_id;
        conn.last_used_at = Some(now);
        let id = conn.id.clone();
        self.connections.push(conn);
        self.active_connection_id = Some(id.clone());
        id
    }

    /// Updates the recorded human-readable device token label on a remote connection.
    ///
    /// Does nothing if `id` is not found or does not refer to a remote connection.
    pub fn set_remote_device_token_name(&mut self, id: &str, token_name: Option<String>) {
        let Some(conn) = self.connections.iter_mut().find(|c| c.id == id) else {
            return;
        };
        if let ConnectionKind::Remote {
            device_token_name, ..
        } = &mut conn.kind
        {
            *device_token_name = clean_name(token_name);
        }
    }

    /// Renames the connection identified by `id`.
    ///
    /// Returns `false` when `name` is blank or `id` does not match any saved connection.
    pub fn rename_connection(&mut self, id: &str, name: String) -> bool {
        let Some(cleaned) = clean_name(Some(name)) else {
            return false;
        };
        let Some(conn) = self.connections.iter_mut().find(|c| c.id == id) else {
            return false;
        };
        conn.name = cleaned;
        true
    }

    /// Removes the connection identified by `id` and returns it.
    ///
    /// If the removed connection was active, switches `active_connection_id` to the next remaining
    /// connection if any.
    pub fn remove_connection(&mut self, id: &str) -> Option<SavedConnection> {
        let pos = self.connections.iter().position(|c| c.id == id)?;
        let removed = self.connections.remove(pos);

        if self.active_connection_id.as_deref() == Some(id) {
            self.active_connection_id = self
                .connections
                .get(pos)
                .or_else(|| self.connections.first())
                .map(|c| c.id.clone());
        }

        if let Some(removed_dir) = removed.instance_dir() {
            self.recent_instances.retain(|entry| entry != removed_dir);
            if self.instance_dir.as_deref() == Some(removed_dir) {
                self.instance_dir = self
                    .active_connection()
                    .and_then(SavedConnection::instance_dir)
                    .or_else(|| {
                        self.connections
                            .iter()
                            .find_map(SavedConnection::instance_dir)
                    })
                    .map(Path::to_path_buf);
            }
        }

        Some(removed)
    }

    /// Marks an existing saved connection active and updates its `last_used_at` timestamp.
    ///
    /// Returns `false` if no saved connection matches `id`.
    pub fn set_active_connection(&mut self, id: &str) -> bool {
        let now = Utc::now().timestamp();
        let mut activated_local_dir = None;
        {
            let Some(conn) = self.connections.iter_mut().find(|c| c.id == id) else {
                return false;
            };
            conn.last_used_at = Some(now);
            if let Some(dir) = conn.instance_dir() {
                activated_local_dir = Some(dir.to_path_buf());
            }
        }
        self.active_connection_id = Some(id.to_owned());
        if let Some(dir) = activated_local_dir {
            self.record_instance(dir);
        }
        true
    }

    /// Returns the currently active saved connection, if any.
    pub fn active_connection(&self) -> Option<&SavedConnection> {
        let id = self.active_connection_id.as_deref()?;
        self.connection_by_id(id)
    }

    /// Looks up a saved connection by `id`.
    pub fn connection_by_id(&self, id: &str) -> Option<&SavedConnection> {
        self.connections.iter().find(|conn| conn.id == id)
    }

    /// Returns a saved connection to the server `origin`: the one with `id` when it is one of them.
    pub(crate) fn connection_to(&self, origin: &str, id: Option<&str>) -> Option<&SavedConnection> {
        let to_origin = || self.connections.iter().filter(|conn| conn.is_to(origin));
        to_origin()
            .find(|conn| Some(conn.id.as_str()) == id)
            .or_else(|| to_origin().next())
    }
}

/// Returns a random ID for a remote connection.
pub(crate) fn new_connection_id() -> String {
    Uuid::new_v4().to_string()
}

fn normalize_local_dir(dir: PathBuf) -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    normalize_path(&dir, &cwd)
}

fn friendly_local_name(dir: &Path) -> String {
    dir.file_name()
        .and_then(OsStr::to_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| dir.display().to_string())
}

fn clean_name(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn stable_local_id(dir: &Path) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = ring::digest::digest(&ring::digest::SHA256, dir.to_string_lossy().as_bytes());
    let mut out = String::from("local-");
    for &byte in &digest.as_ref()[..8] {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::config::{DesktopPaths, LaunchOptions, resolve_instance_dir};

    #[test]
    fn migrates_legacy_config_json_into_connections() {
        let tmp = TempDir::new().expect("temp dir");
        let primary = tmp.path().join("primary-usine");
        let secondary = tmp.path().join("secondary-usine");

        let legacy_json = serde_json::json!({
            "instance_dir": primary,
            "recent_instances": [primary, secondary],
            "folded_lanes": { "repo/queued": true }
        });
        let config_path = tmp.path().join("config.json");
        std::fs::write(
            &config_path,
            serde_json::to_string_pretty(&legacy_json).expect("serialize legacy"),
        )
        .expect("write legacy config");

        let mut cfg = PersistedConfig::load(&config_path).expect("load legacy");
        assert!(cfg.connections.is_empty());
        assert_eq!(cfg.active_connection_id, None);
        assert_eq!(cfg.folded_lanes.get("repo/queued"), Some(&true));

        cfg.ensure_migrated();
        assert_eq!(cfg.connections.len(), 2);
        assert_eq!(cfg.connections[0].name, "primary-usine");
        assert_eq!(cfg.connections[1].name, "secondary-usine");
        assert!(!cfg.connections[0].is_remote());
        assert!(cfg.connections[0].is_local());
        assert_eq!(
            cfg.active_connection().map(|c| c.id.as_str()),
            Some(cfg.connections[0].id.as_str())
        );

        // Migration is idempotent on subsequent calls.
        let snapshot = cfg.clone();
        cfg.ensure_migrated();
        assert_eq!(cfg, snapshot);
    }

    #[test]
    fn leaves_brand_new_empty_config_without_connections_for_first_launch() {
        let mut cfg = PersistedConfig::default();

        cfg.ensure_migrated();
        assert!(cfg.connections.is_empty());
        assert_eq!(cfg.active_connection_id, None);
        assert_eq!(cfg.active_connection(), None);
    }

    #[test]
    fn upserts_deduplicates_renames_and_removes_connections_without_persisting_tokens() {
        let tmp = TempDir::new().expect("temp dir");
        let local_a = tmp.path().join("alpha");
        let local_b = tmp.path().join("beta");
        let path = tmp.path().join("config.json");

        let mut cfg = PersistedConfig::default();
        let local_a_id = cfg.upsert_local_connection(local_a.clone(), None);
        assert_eq!(cfg.connections.len(), 1);
        assert_eq!(
            cfg.active_connection_id.as_deref(),
            Some(local_a_id.as_str())
        );
        assert_eq!(cfg.instance_dir, Some(normalize_local_dir(local_a.clone())));
        assert_eq!(
            cfg.recent_instances,
            vec![normalize_local_dir(local_a.clone())]
        );

        // Deduplicates same local path and preserves connection ID while updating custom name.
        let dedup_local_id =
            cfg.upsert_local_connection(local_a.clone(), Some("Alpha Custom".to_owned()));
        assert_eq!(dedup_local_id, local_a_id);
        assert_eq!(cfg.connections.len(), 1);
        assert_eq!(
            cfg.connection_by_id(&local_a_id).map(|c| c.name.as_str()),
            Some("Alpha Custom")
        );

        // Adds remote connection and deduplicates trailing slash variations.
        let remote_id = cfg.upsert_remote_connection("https://usine.example.com/".to_owned(), None);
        assert_eq!(cfg.connections.len(), 2);
        assert_eq!(
            cfg.active_connection_id.as_deref(),
            Some(remote_id.as_str())
        );
        let remote = cfg.connection_by_id(&remote_id).expect("remote entry");
        assert!(remote.is_remote());
        assert_eq!(remote.origin(), Some("https://usine.example.com"));
        assert_eq!(remote.name, "usine.example.com");

        let dedup_remote_id = cfg.upsert_remote_connection(
            "https://usine.example.com///".to_owned(),
            Some("Prod Factory".to_owned()),
        );
        assert_eq!(dedup_remote_id, remote_id);
        assert_eq!(cfg.connections.len(), 2);

        cfg.set_remote_device_token_name(&remote_id, Some("MacBook Pro".to_owned()));
        assert_eq!(
            cfg.connection_by_id(&remote_id)
                .and_then(SavedConnection::device_token_name),
            Some("MacBook Pro")
        );

        // Rename rejects blank names and updates valid ones.
        assert!(!cfg.rename_connection(&remote_id, "   ".to_owned()));
        assert!(!cfg.rename_connection("nonexistent", "Renamed".to_owned()));
        assert!(cfg.rename_connection(&remote_id, "Production".to_owned()));
        assert_eq!(
            cfg.connection_by_id(&remote_id).map(|c| c.name.as_str()),
            Some("Production")
        );

        // Add a second local connection so we can verify removal switches active cleanly.
        let local_b_id = cfg.upsert_local_connection(local_b.clone(), None);
        assert_eq!(cfg.connections.len(), 3);
        assert_eq!(
            cfg.active_connection_id.as_deref(),
            Some(local_b_id.as_str())
        );

        // Serialize to disk and verify zero bearer token fields exist in JSON.
        cfg.save(&path).expect("save config");
        let raw_json = std::fs::read_to_string(&path).expect("read config.json");
        assert!(!raw_json.contains("bearer"));
        assert!(!raw_json.contains("access_token"));
        assert!(!raw_json.contains("secret"));
        let parsed_val: serde_json::Value = serde_json::from_str(&raw_json).expect("valid json");
        let conns = parsed_val["connections"]
            .as_array()
            .expect("connections array");
        assert_eq!(conns.len(), 3);
        for conn in conns {
            assert!(conn.get("token").is_none());
            assert!(conn.get("bearer_token").is_none());
        }

        let mut loaded = PersistedConfig::load(&path).expect("reload config");
        assert_eq!(loaded, cfg);

        // Removing the active connection switches active_connection_id to a remaining entry.
        let removed_b = loaded
            .remove_connection(&local_b_id)
            .expect("remove local b");
        assert_eq!(removed_b.id, local_b_id);
        assert_eq!(loaded.connections.len(), 2);
        assert!(loaded.active_connection().is_some());
        assert_ne!(
            loaded.active_connection_id.as_deref(),
            Some(local_b_id.as_str())
        );

        // Removing remaining connections leaves active_connection_id as None.
        assert!(loaded.remove_connection(&remote_id).is_some());
        assert_eq!(
            loaded.active_connection_id.as_deref(),
            Some(local_a_id.as_str())
        );
        assert!(loaded.remove_connection(&local_a_id).is_some());
        assert!(loaded.connections.is_empty());
        assert_eq!(loaded.active_connection_id, None);
    }

    /// Catches a token that goes to another server, or that is lost because the same server is
    /// written in another way.
    #[test]
    fn an_origin_is_a_scheme_a_host_and_a_port() {
        let origin = "https://usine.example.com";
        for same in [
            "https://usine.example.com/",
            " HTTPS://Usine.Example.com:443/path?query ",
        ] {
            assert!(same_origin(origin, same), "{same}");
        }
        for other in [
            "http://usine.example.com:443",
            "https://usine.example.com:8443",
            "https://usine.example.com.evil.example",
            "https://usine.example.com@evil.example",
            "usine.example.com",
            "",
        ] {
            assert!(!same_origin(origin, other), "{other}");
            assert!(!same_origin(other, origin), "{other}");
        }
        assert!(!same_origin("usine.example.com", "usine.example.com"));
    }

    #[test]
    fn resolve_instance_dir_prefers_active_local_connection() {
        let tmp = TempDir::new().expect("temp dir");
        let paths = DesktopPaths::from_roots(
            tmp.path().join("cfg"),
            tmp.path().join("cache"),
            tmp.path().join("data"),
            tmp.path().join("default"),
        );
        let custom = tmp.path().join("chosen-local");
        let mut cfg = PersistedConfig::default();
        let id = cfg.upsert_local_connection(custom.clone(), None);
        assert!(cfg.set_active_connection(&id));

        let resolved = resolve_instance_dir(&LaunchOptions::default(), &cfg, &paths);
        assert_eq!(resolved, normalize_local_dir(custom));
    }
}
