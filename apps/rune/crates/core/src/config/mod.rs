//! CLI options, desktop storage paths, atomic config persistence, and server discovery.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Component, Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use thiserror::Error;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::version_gate::{CLIENT_VERSION, UpdateChannel, default_update_channel};

mod computer;
mod connections;
mod experimental;
mod file;
mod reader;
mod review_comments;
mod server_discovery;
mod workspace;
pub use workspace::{SavedPane, SavedWorkspace, WorkspaceMemory};

pub use crate::env::{REMOTE_TOKEN_ENV, SERVER_ENTRY_ENV};
pub(crate) use computer::clean_computer_name;
pub use computer::{ComputerSettings, HarnessSettings, Harnesses, default_computer_name};
pub use connections::{ConnectionKind, SavedConnection, normalize_origin};
pub(crate) use connections::{new_connection_id, same_origin};
pub use experimental::{Experimental, FLAGS, Flag, TABS};
pub(crate) use file::{ConfigFile, MovedConnection, SaveError};
pub use reader::{DisclosureState, ReaderBookmark, ReaderMemory, ReadingAnchor};
pub(crate) use review_comments::ReviewCommentsFile;
pub use review_comments::{
    CommentState, Destination, DiffSide, InstanceRef, InvalidQuote, LinesProblem, MAX_QUOTED_LINES,
    ReviewComments, ReviewKey, ReviewedTask, SHORT_COMMIT, SavedComment, SavedDraft, SavedLines,
    SavedQuote, SavedReview, SavedTarget,
};
pub(crate) use server_discovery::bundled_resource_dir_candidates;
#[cfg(test)]
use server_discovery::discover_server_entry_in;
pub use server_discovery::{
    ServerCompatibility, ServerEntry, bundled_resources_dir, discover_server_entry,
    discover_server_entry_for_instance, discover_server_entry_with_env,
};

const DEEP_LINK_SCHEME_PREFIX: &str = "usine-desktop://";

/// Preferred loopback port for the local `@usine/server` managed by `usine-rune`.
///
/// Distinct from the CLI default (`17330`) and Electron (`17331`) to avoid port contention.
pub const DEFAULT_PORT: u16 = 17332;

/// Maximum number of recently opened instance directories kept in `config.json`.
pub const MAX_RECENT_INSTANCES: usize = 8;

/// Maximum number of persisted board lane fold overrides kept in `config.json`.
pub const MAX_FOLDED_LANES: usize = 200;

/// Canonical persistence key for a project's board lane fold preference.
pub fn lane_fold_key(project: &str, lane_id: &str) -> String {
    format!("{project}/{lane_id}")
}

/// Whether `text` from `config.json` has the shape of an ID, a key chord, or a target, so that a
/// message and the log can quote it. Any other text can be a secret in the wrong place: a message
/// says where it is instead. The longest IDs are UUIDs, and a long text without a separator can be an API key.
pub fn is_id_like(text: &str) -> bool {
    const SEPARATORS: &str = "._-/#+";
    text.len() <= 36
        && text.starts_with(|c: char| c.is_ascii_alphanumeric())
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || SEPARATORS.contains(c))
        && (text.len() <= 16 || text.contains(|c| SEPARATORS.contains(c)))
}

const APP_DIR_NAME: &str = "usine-rune";

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("invalid command-line argument: {0}")]
    InvalidArgument(String),
    #[error("unable to locate platform configuration or data directories")]
    PlatformDirsUnavailable,
    #[error("{}", format_server_entry_not_found(searched))]
    ServerEntryNotFound { searched: Vec<PathBuf> },
    #[error("configured server entry does not exist: {}", path.display())]
    ExplicitServerEntryMissing { path: PathBuf },
    #[error("failed to allocate loopback port (preferred {preferred}): {source}")]
    PortBindFailed {
        preferred: u16,
        #[source]
        source: io::Error,
    },
    #[error("I/O error at {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to parse JSON config at {}: {source}", path.display())]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
}

/// Parsed CLI options for launching the desktop client or headless smoke test.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchOptions {
    pub instance_dir: Option<PathBuf>,
    pub origin: Option<String>,
    pub token_file: Option<PathBuf>,
    pub preferred_port: u16,
    pub server_entry: Option<PathBuf>,
    pub smoke_test: bool,
    pub allow_version_mismatch: bool,
    /// Starts without `init.js` and without plugins.
    pub no_plugins: bool,
    /// Plugin folders to add for this launch.
    pub plugin_dirs: Vec<PathBuf>,
    /// The ID of the theme for this launch, in place of the saved one.
    pub theme: Option<String>,
}

impl Default for LaunchOptions {
    fn default() -> Self {
        Self {
            instance_dir: None,
            origin: None,
            token_file: None,
            preferred_port: DEFAULT_PORT,
            server_entry: None,
            smoke_test: false,
            allow_version_mismatch: false,
            no_plugins: false,
            plugin_dirs: Vec::new(),
            theme: None,
        }
    }
}

impl LaunchOptions {
    /// Parses CLI options from `std::env::args().skip(1)`.
    pub fn from_env() -> Result<Self, ConfigError> {
        Self::parse_args(std::env::args().skip(1))
    }

    /// Parses CLI options from an argument iterator such as `rune::extra_args()`.
    pub fn parse_args<I, S>(args: I) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self::parse_args_from_cwd(args, &cwd)
    }

    /// Parses CLI options, resolving relative paths against `cwd`.
    pub fn parse_args_from_cwd<I, S>(args: I, cwd: &Path) -> Result<Self, ConfigError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut opts = Self::default();
        let mut iter = args.into_iter();
        let mut positional_only = false;

        while let Some(raw) = iter.next() {
            let arg = raw.as_ref();
            if !positional_only {
                let (flag, inline) = match arg.split_once('=') {
                    Some((k, v)) if k.starts_with("--") => (k, Some(v)),
                    _ => (arg, None),
                };
                match flag {
                    "--" if inline.is_none() => {
                        positional_only = true;
                        continue;
                    }
                    "--smoke-test" if inline.is_none() => {
                        opts.smoke_test = true;
                        continue;
                    }
                    "--allow-version-mismatch" if inline.is_none() => {
                        opts.allow_version_mismatch = true;
                        continue;
                    }
                    "--no-plugins" if inline.is_none() => {
                        opts.no_plugins = true;
                        continue;
                    }
                    f if f.starts_with("-psn_") => {
                        debug!(
                            arg,
                            "Ignoring macOS LaunchServices process serial number argument"
                        );
                        continue;
                    }
                    f if is_deep_link_arg(f) => {
                        debug!("Ignoring desktop deep-link URL argument during CLI option parsing");
                        continue;
                    }
                    "--port" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--port requires a numeric port value",
                            None,
                        )?;
                        opts.preferred_port = parse_port(&val)?;
                        continue;
                    }
                    "--origin" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--origin requires a server URL (e.g. https://usine.example.com)",
                            None,
                        )?;
                        let trimmed = val.trim();
                        if trimmed.is_empty() {
                            return Err(ConfigError::InvalidArgument(
                                "--origin requires a non-empty server URL".to_owned(),
                            ));
                        }
                        opts.origin = Some(trimmed.trim_end_matches('/').to_owned());
                        continue;
                    }
                    "--token-file" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--token-file requires a file path",
                            Some("--token-file requires a non-empty file path"),
                        )?;
                        opts.token_file = Some(normalize_path(Path::new(&val), cwd));
                        continue;
                    }
                    "--server-entry" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--server-entry requires a file path",
                            Some("--server-entry requires a non-empty file path"),
                        )?;
                        opts.server_entry = Some(normalize_path(Path::new(&val), cwd));
                        continue;
                    }
                    "--plugin-dir" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--plugin-dir requires a folder",
                            Some("--plugin-dir requires a non-empty folder"),
                        )?;
                        opts.plugin_dirs.push(normalize_path(Path::new(&val), cwd));
                        continue;
                    }
                    // Rune's own tooling takes `--theme`, for a light or dark system.
                    "--color-theme" => {
                        let val = flag_val(
                            inline,
                            &mut iter,
                            "--color-theme requires a theme ID",
                            Some("--color-theme requires a theme ID"),
                        )?;
                        opts.theme = Some(val);
                        continue;
                    }
                    _ if arg.starts_with('-') => {
                        return Err(ConfigError::InvalidArgument(format!(
                            "unrecognized option `{arg}`"
                        )));
                    }
                    _ => {}
                }
            }
            if opts.instance_dir.is_some() {
                return Err(ConfigError::InvalidArgument(format!(
                    "unexpected extra positional argument `{arg}`"
                )));
            }
            opts.instance_dir = Some(normalize_path(Path::new(arg), cwd));
        }

        if opts.origin.is_some() && (opts.instance_dir.is_some() || opts.server_entry.is_some()) {
            return Err(ConfigError::InvalidArgument(
                "--origin cannot be combined with a local instance directory or --server-entry"
                    .to_owned(),
            ));
        }

        Ok(opts)
    }

    /// Resolves the bearer device token for `--origin` from `--token-file` or `USINE_TOKEN`.
    pub fn resolve_remote_token(&self) -> Result<Option<String>, ConfigError> {
        if let Some(path) = &self.token_file {
            let raw = fs::read_to_string(path).map_err(|source| ConfigError::Io {
                path: path.clone(),
                source,
            })?;
            let trimmed = raw.trim();
            return Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()));
        }
        Ok(crate::env::remote_token())
    }
}

/// Extracts a concise host[:port] display label from a remote server origin URL.
pub fn display_origin_host(origin: &str) -> String {
    let stripped = origin
        .trim()
        .strip_prefix("https://")
        .or_else(|| origin.trim().strip_prefix("http://"))
        .unwrap_or(origin.trim());
    stripped
        .split('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(origin.trim())
        .to_owned()
}

fn is_deep_link_arg(arg: &str) -> bool {
    arg.get(..DEEP_LINK_SCHEME_PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(DEEP_LINK_SCHEME_PREFIX))
}

fn flag_val<I: Iterator<Item = S>, S: AsRef<str>>(
    inline: Option<&str>,
    iter: &mut I,
    missing_msg: &str,
    empty_inline_msg: Option<&str>,
) -> Result<String, ConfigError> {
    match inline {
        Some(rest) if empty_inline_msg.is_some() && rest.is_empty() => Err(
            ConfigError::InvalidArgument(empty_inline_msg.unwrap_or(missing_msg).to_owned()),
        ),
        Some(rest) => Ok(rest.to_owned()),
        None => iter
            .next()
            .map(|v| v.as_ref().to_owned())
            .ok_or_else(|| ConfigError::InvalidArgument(missing_msg.to_owned())),
    }
}

fn parse_port(raw: &str) -> Result<u16, ConfigError> {
    raw.parse::<u16>()
        .map_err(|_| ConfigError::InvalidArgument(format!("invalid port `{raw}`")))
}

/// Platform directories for persisted config, environment cache, staged updates, logs, and default instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopPaths {
    pub config_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub data_dir: PathBuf,
    pub config_file: PathBuf,
    pub env_cache_file: PathBuf,
    pub updates_dir: PathBuf,
    pub log_dir: PathBuf,
    pub server_log_file: PathBuf,
    pub default_instance_dir: PathBuf,
    /// Names the script that blocks the window, while it does.
    pub blocked_plugin_file: PathBuf,
    /// The hosts that the user approved for each plugin.
    pub plugin_approvals_file: PathBuf,
}

impl DesktopPaths {
    /// Resolves platform-standard paths under `usine-rune/`.
    pub fn discover() -> Result<Self, ConfigError> {
        let config_root = dirs::config_dir()
            .ok_or(ConfigError::PlatformDirsUnavailable)?
            .join(APP_DIR_NAME);
        let cache_root = dirs::cache_dir()
            .ok_or(ConfigError::PlatformDirsUnavailable)?
            .join(APP_DIR_NAME);
        let data_root = dirs::data_local_dir()
            .ok_or(ConfigError::PlatformDirsUnavailable)?
            .join(APP_DIR_NAME);
        let default_instance = dirs::home_dir()
            .map(|home| home.join("usine"))
            .unwrap_or_else(|| data_root.join("instance"));

        Ok(Self::from_roots(
            config_root,
            cache_root,
            data_root,
            default_instance,
        ))
    }

    /// Builds desktop paths from explicit root directories.
    pub fn from_roots(
        config_dir: PathBuf,
        cache_dir: PathBuf,
        data_dir: PathBuf,
        default_instance_dir: PathBuf,
    ) -> Self {
        let config_file = config_dir.join("config.json");
        let env_cache_file = cache_dir.join("env-cache.json");
        let updates_dir = cache_dir.join("updates");
        let log_dir = data_dir.join("logs");
        let server_log_file = log_dir.join("server.log");
        let blocked_plugin_file = data_dir.join("plugins").join("blocked.json");
        let plugin_approvals_file = data_dir.join("plugins").join("approvals.json");
        Self {
            config_dir,
            cache_dir,
            data_dir,
            config_file,
            env_cache_file,
            updates_dir,
            log_dir,
            server_log_file,
            default_instance_dir,
            blocked_plugin_file,
            plugin_approvals_file,
        }
    }
}

/// User-level desktop client configuration saved in `config.json` by [`ConfigFile`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct PersistedConfig {
    pub instance_dir: Option<PathBuf>,
    pub recent_instances: Vec<PathBuf>,
    pub folded_lanes: BTreeMap<String, bool>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub folded_sidebar: BTreeSet<String>,
    pub connections: Vec<SavedConnection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_channel: Option<UpdateChannel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_badge: Option<bool>,
    /// The scripts that the user turned on or off, by ID.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub plugins: BTreeMap<String, PluginSettings>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub harnesses: Harnesses,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub menu_bar: Option<bool>,
    /// The ID of the theme that the operator chose. Only the app knows which themes exist.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(skip_serializing_if = "Experimental::is_empty")]
    pub experimental: Experimental,
    #[serde(skip)]
    pub operator: OperatorConfig,
}

/// How the app shows itself outside its window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Presence {
    /// Whether the Dock icon or taskbar button shows how many entries need the operator.
    pub app_badge: bool,
    /// Whether the macOS menu bar, or the system tray, has an icon with the menu of the app.
    pub menu_bar: bool,
}

/// One part of [`Presence`] that the operator turned on or off. A save changes only that part, so
/// that it keeps a hand edit of the other one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PresenceChange {
    AppBadge(bool),
    MenuBar(bool),
}

/// What `config.json` holds about one plugin, or about `init.js` under `user`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct PluginSettings {
    pub enabled: bool,
}

/// What the operator writes in `config.json` by hand. The app reads it and never edits it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OperatorConfig {
    /// The command that each chord runs.
    pub keymap: Value,
    /// The entries that each slot of the window shows, in order.
    pub layout: Value,
    /// The other values that the app can't read: where each one is, and what belongs there.
    pub skipped: Vec<String>,
}

impl PersistedConfig {
    /// Loads persisted configuration from `path`, returning default when the file does not exist.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        file::load(path)
    }

    /// Loads persisted configuration, logging and returning default on read or parse errors.
    pub fn load_or_default(path: &Path) -> Self {
        match Self::load(path) {
            Ok(config) => config,
            Err(err) => {
                warn!(path = %path.display(), error = %err, "Failed to read persisted config; using defaults");
                Self::default()
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn save(&self, path: &Path) -> Result<(), SaveError> {
        ConfigFile::open(path.to_path_buf()).save(|values| *values = self.clone())
    }

    /// Sets the active instance directory and moves it to the front of `recent_instances`.
    pub fn record_instance(&mut self, dir: PathBuf) {
        self.instance_dir = Some(dir.clone());
        self.recent_instances.retain(|entry| entry != &dir);
        self.recent_instances.insert(0, dir);
        self.recent_instances.truncate(MAX_RECENT_INSTANCES);
    }

    /// Records an explicit fold override for a board lane key, capping the map at
    /// [`MAX_FOLDED_LANES`] entries.
    pub fn set_lane_folded(&mut self, key: String, folded: bool) {
        self.folded_lanes.insert(key.clone(), folded);
        while self.folded_lanes.len() > MAX_FOLDED_LANES {
            let evict = self.folded_lanes.keys().find(|k| *k != &key).cloned();
            if let Some(oldest) = evict {
                self.folded_lanes.remove(&oldest);
            } else {
                break;
            }
        }
    }

    /// Records whether a sidebar section or group is folded. An open one leaves no entry.
    pub fn set_sidebar_folded(&mut self, key: String, folded: bool) {
        if folded {
            self.folded_sidebar.insert(key);
        } else {
            self.folded_sidebar.remove(&key);
        }
    }

    /// Returns how the app shows itself outside its window. Both parts are on by default.
    pub fn presence(&self) -> Presence {
        Presence {
            app_badge: self.app_badge.unwrap_or(true),
            menu_bar: self.menu_bar.unwrap_or(true),
        }
    }

    pub(crate) fn change_presence(&mut self, change: PresenceChange) {
        match change {
            PresenceChange::AppBadge(on) => self.app_badge = Some(on),
            PresenceChange::MenuBar(on) => self.menu_bar = Some(on),
        }
    }

    pub fn set_plugin_enabled(&mut self, id: String, enabled: bool) {
        self.plugins.insert(id, PluginSettings { enabled });
    }

    /// The scripts that don't start.
    pub fn disabled_plugins(&self) -> BTreeSet<String> {
        let off = self.plugins.iter().filter(|(_, plugin)| !plugin.enabled);
        off.map(|(id, _)| id.clone()).collect()
    }

    /// Returns the active update channel, falling back to the build's default channel.
    pub fn resolved_update_channel(&self) -> UpdateChannel {
        self.update_channel.unwrap_or_else(default_update_channel)
    }
}

/// Writes `bytes` atomically to `path` via a unique temp file in the same directory.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), ConfigError> {
    write_atomically(path, bytes, None, || true).map(drop)
}

/// Writes as [`atomic_write`] does. On Unix the file gets `permissions` before it holds anything;
/// elsewhere it has the ones of a new file. Returns `false`, and leaves `path` alone, when
/// `proceed`, which runs just before the new file takes its place, returns `false`.
fn write_atomically(
    path: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
    proceed: impl FnOnce() -> bool,
) -> Result<bool, ConfigError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| ConfigError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    let file_name = path.file_name().and_then(OsStr::to_str).unwrap_or("config");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4()));

    let write_result = (|| -> io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        if let Some(permissions) = permissions.filter(|_| cfg!(unix)) {
            file.set_permissions(permissions)?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(source) = write_result {
        if let Err(rm_err) = fs::remove_file(&tmp_path) {
            debug!(path = %tmp_path.display(), error = %rm_err, "Failed to clean up temp file");
        }
        return Err(ConfigError::Io {
            path: tmp_path,
            source,
        });
    }

    if !proceed() {
        if let Err(rm_err) = fs::remove_file(&tmp_path) {
            debug!(path = %tmp_path.display(), error = %rm_err, "Failed to clean up unused temp file");
        }
        return Ok(false);
    }
    if let Err(source) = fs::rename(&tmp_path, path) {
        if let Err(rm_err) = fs::remove_file(&tmp_path) {
            debug!(path = %tmp_path.display(), error = %rm_err, "Failed to clean up temp file after rename error");
        }
        return Err(ConfigError::Io {
            path: path.to_path_buf(),
            source,
        });
    }

    Ok(true)
}

/// Resolves the initial instance directory from CLI override, persisted choice, or default path.
pub fn resolve_instance_dir(
    options: &LaunchOptions,
    persisted: &PersistedConfig,
    paths: &DesktopPaths,
) -> PathBuf {
    if let Some(dir) = &options.instance_dir {
        return dir.clone();
    }
    if let Some(dir) = persisted
        .active_connection()
        .and_then(SavedConnection::instance_dir)
    {
        return dir.to_path_buf();
    }
    if let Some(dir) = &persisted.instance_dir {
        return dir.clone();
    }
    paths.default_instance_dir.clone()
}

/// Normalizes a path against `cwd`, expanding leading `~` and canonicalizing existing ancestors.
pub fn normalize_path(path: &Path, cwd: &Path) -> PathBuf {
    let expanded = expand_tilde(path);
    let abs = if expanded.is_absolute() {
        expanded
    } else {
        cwd.join(expanded)
    };
    if let Ok(canonical) = fs::canonicalize(&abs) {
        return canonical;
    }

    canonicalize_existing(&lexical_normalize(&abs))
}

/// Canonicalizes the part of `path` that exists, and keeps the rest as it is.
pub(crate) fn canonicalize_existing(path: &Path) -> PathBuf {
    let mut ancestors = path.ancestors();
    let existing = ancestors.find_map(|above| Some((above.canonicalize().ok()?, above)));
    let Some((mut resolved, above)) = existing else {
        return path.to_path_buf();
    };
    resolved.extend(path.strip_prefix(above).into_iter().flatten());
    resolved
}

fn expand_tilde(path: &Path) -> PathBuf {
    let (Some(raw), Some(home)) = (path.to_str(), dirs::home_dir()) else {
        return path.to_path_buf();
    };
    if raw == "~" {
        return home;
    }
    raw.strip_prefix("~/")
        .map_or_else(|| path.to_path_buf(), |rest| home.join(rest))
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn format_server_entry_not_found(_searched: &[PathBuf]) -> String {
    format!(
        "Local @usine/server not found. Run `npm install -g @usine/server@{ver}`, \
         pass `--server-entry <path>`, or connect to a remote instance.",
        ver = CLIENT_VERSION,
    )
}

/// Allocates a free IPv4 loopback port, preferring `preferred` before falling back to an
/// OS-assigned ephemeral port.
pub fn pick_loopback_port(preferred: u16) -> Result<u16, ConfigError> {
    if preferred != 0 {
        match TcpListener::bind((Ipv4Addr::LOCALHOST, preferred)) {
            Ok(listener) => {
                drop(listener);
                debug!(port = preferred, "Selected preferred loopback port");
                return Ok(preferred);
            }
            Err(err) => {
                info!(
                    preferred,
                    error = %err,
                    "Preferred loopback port unavailable; falling back to ephemeral port"
                );
            }
        }
    }

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|source| ConfigError::PortBindFailed { preferred, source })?;
    let port = listener
        .local_addr()
        .map_err(|source| ConfigError::PortBindFailed { preferred, source })?
        .port();
    drop(listener);
    debug!(port, preferred, "Allocated ephemeral loopback port");
    Ok(port)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod launch_options_tests {
    use tempfile::TempDir;

    use super::*;

    #[test]
    fn parse_args_handles_allow_version_mismatch_deep_link_and_psn() {
        let tmp = TempDir::new().expect("temp dir");
        let opts = LaunchOptions::parse_args_from_cwd(
            [
                "-psn_0_12345",
                "usine-desktop://auth?request=abc&code=xyz",
                "--allow-version-mismatch",
            ],
            tmp.path(),
        )
        .expect("parse args");

        assert!(opts.allow_version_mismatch);
        assert_eq!(opts.instance_dir, None);
        assert_eq!(opts.origin, None);
    }

    #[test]
    fn parse_args_ignores_case_insensitive_deep_link_alongside_origin() {
        let tmp = TempDir::new().expect("temp dir");
        let opts = LaunchOptions::parse_args_from_cwd(
            [
                "--origin",
                "https://usine.example.com/",
                "USINE-DESKTOP://auth?request=abc&code=xyz",
                "-psn_0_98765",
            ],
            tmp.path(),
        )
        .expect("parse remote args with deep link");

        assert!(!opts.allow_version_mismatch);
        assert_eq!(opts.origin.as_deref(), Some("https://usine.example.com"));
        assert_eq!(opts.instance_dir, None);
    }

    #[test]
    fn parse_args_keeps_real_instance_dir_when_psn_and_deep_link_present() {
        let tmp = TempDir::new().expect("temp dir");
        let opts = LaunchOptions::parse_args_from_cwd(
            [
                "-psn_0_12345",
                "Usine-Desktop://auth?request=1",
                "my-factory",
            ],
            tmp.path(),
        )
        .expect("parse local args with psn and deep link");

        assert_eq!(
            opts.instance_dir,
            Some(normalize_path(Path::new("my-factory"), tmp.path()))
        );
    }
}
