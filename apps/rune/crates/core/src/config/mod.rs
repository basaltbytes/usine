//! CLI options, desktop storage paths, atomic config persistence, and server discovery.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::shell_env::is_executable_file;
use crate::version_gate::{CLIENT_VERSION, UpdateChannel, default_update_channel};

mod connections;

pub use connections::{ConnectionKind, SavedConnection, normalize_origin};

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

/// Environment variable overriding discovery of `@usine/server/dist/main.js`.
pub const SERVER_ENTRY_ENV: &str = "USINE_SERVER_ENTRY";

/// Environment variable supplying a bearer device token when connecting with `--origin`.
pub const REMOTE_TOKEN_ENV: &str = "USINE_TOKEN";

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
                    f if f.starts_with("-psn_") => {
                        debug!(arg, "Ignoring macOS LaunchServices process serial number argument");
                        continue;
                    }
                    f if is_deep_link_arg(f) => {
                        debug!("Ignoring desktop deep-link URL argument during CLI option parsing");
                        continue;
                    }
                    "--port" => {
                        let val = flag_val(inline, &mut iter, "--port requires a numeric port value", None)?;
                        opts.preferred_port = parse_port(&val)?;
                        continue;
                    }
                    "--origin" => {
                        let val = flag_val(inline, &mut iter, "--origin requires a server URL (e.g. https://usine.example.com)", None)?;
                        let trimmed = val.trim();
                        if trimmed.is_empty() {
                            return Err(ConfigError::InvalidArgument("--origin requires a non-empty server URL".to_owned()));
                        }
                        opts.origin = Some(trimmed.trim_end_matches('/').to_owned());
                        continue;
                    }
                    "--token-file" => {
                        let val = flag_val(inline, &mut iter, "--token-file requires a file path", Some("--token-file requires a non-empty file path"))?;
                        opts.token_file = Some(normalize_path(Path::new(&val), cwd));
                        continue;
                    }
                    "--server-entry" => {
                        let val = flag_val(inline, &mut iter, "--server-entry requires a file path", Some("--server-entry requires a non-empty file path"))?;
                        opts.server_entry = Some(normalize_path(Path::new(&val), cwd));
                        continue;
                    }
                    _ if arg.starts_with('-') => {
                        return Err(ConfigError::InvalidArgument(format!("unrecognized option `{arg}`")));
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
        let from_env = std::env::var(REMOTE_TOKEN_ENV)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());
        Ok(from_env)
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
        }
    }
}

/// User-level desktop client configuration persisted atomically to `config.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedConfig {
    #[serde(default)]
    pub instance_dir: Option<PathBuf>,
    #[serde(default)]
    pub recent_instances: Vec<PathBuf>,
    #[serde(default)]
    pub folded_lanes: BTreeMap<String, bool>,
    #[serde(default)]
    pub connections: Vec<SavedConnection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_channel: Option<UpdateChannel>,
}

impl PersistedConfig {
    /// Loads persisted configuration from `path`, returning default when the file does not exist.
    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(source) => {
                return Err(ConfigError::Io {
                    path: path.to_path_buf(),
                    source,
                });
            }
        };
        let mut parsed: Self = serde_json::from_str(&raw).map_err(|source| ConfigError::Json {
            path: path.to_path_buf(),
            source,
        })?;
        parsed.recent_instances.truncate(MAX_RECENT_INSTANCES);
        while parsed.folded_lanes.len() > MAX_FOLDED_LANES {
            if let Some(first) = parsed.folded_lanes.keys().next().cloned() {
                parsed.folded_lanes.remove(&first);
            } else {
                break;
            }
        }
        Ok(parsed)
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

    /// Persists configuration atomically using a temporary sibling file and rename.
    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|source| ConfigError::Json {
            path: path.to_path_buf(),
            source,
        })?;
        atomic_write(path, &bytes)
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
    /// Returns the active update channel, falling back to the build's default channel.
    pub fn resolved_update_channel(&self) -> UpdateChannel {
        self.update_channel.unwrap_or_else(default_update_channel)
    }
}

/// Writes `bytes` atomically to `path` via a unique temp file in the same directory.
pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), ConfigError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| ConfigError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    let file_name = path
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("config");
    let tmp_path = path.with_file_name(format!(".{file_name}.{}.tmp", Uuid::new_v4()));

    let write_result = (|| -> io::Result<()> {
        let mut file = File::create(&tmp_path)?;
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

    if let Err(source) = fs::rename(&tmp_path, path) {
        if let Err(rm_err) = fs::remove_file(&tmp_path) {
            debug!(path = %tmp_path.display(), error = %rm_err, "Failed to clean up temp file after rename error");
        }
        return Err(ConfigError::Io {
            path: path.to_path_buf(),
            source,
        });
    }

    Ok(())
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

    let cleaned = lexical_normalize(&abs);
    let mut existing = cleaned.clone();
    let mut suffix = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return cleaned;
        };
        suffix.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return cleaned;
        };
        existing = parent.to_path_buf();
    }

    let mut base = fs::canonicalize(&existing).unwrap_or(existing);
    for segment in suffix.into_iter().rev() {
        base.push(segment);
    }
    base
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

/// Discovered local `@usine/server` launch target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServerEntry {
    /// JavaScript entry script (e.g. `dist/main.js`) to run via `node <script> up --port <port>`.
    NodeScript(PathBuf),
    /// Standalone `usine` CLI executable or wrapper script to spawn directly as `<bin> up --port <port>`.
    Executable(PathBuf),
}

impl ServerEntry {
    /// Returns the underlying path for this discovered server entry.
    pub fn path(&self) -> &Path {
        match self {
            Self::NodeScript(path) | Self::Executable(path) => path.as_path(),
        }
    }

    /// Consumes this entry and returns the underlying path.
    pub fn into_path(self) -> PathBuf {
        match self {
            Self::NodeScript(path) | Self::Executable(path) => path,
        }
    }
}

/// Locates the packaged application resources directory relative to `exe_path`, if present.
///
/// Checks macOS `.app` bundles (`Contents/MacOS/<exe>` -> `Contents/Resources`) before the
/// cross-platform sibling layout (`<exe_dir>/resources`).
pub fn bundled_resources_dir(exe_path: &Path) -> Option<PathBuf> {
    bundled_resource_dir_candidates(exe_path)
        .into_iter()
        .find(|dir| dir.is_dir())
}

pub(crate) fn bundled_resource_dir_candidates(exe_path: &Path) -> Vec<PathBuf> {
    let Some(exe_dir) = exe_path.parent() else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    if exe_dir.file_name() == Some(OsStr::new("MacOS"))
        && let Some(contents_dir) = exe_dir.parent()
        && contents_dir.file_name() == Some(OsStr::new("Contents"))
    {
        dirs.push(contents_dir.join("Resources"));
    }
    dirs.push(exe_dir.join("resources"));
    dirs
}

fn format_server_entry_not_found(searched: &[PathBuf]) -> String {
    format!(
        "Unable to locate a local @usine/server installation (v{ver}). \
         Install the matching CLI with `npm install -g @usine/server@{ver}`, \
         pass `--server-entry <path>`, or connect to a remote usine instance \
         (remote instances do not require a local server). \
         Checked {count} candidate locations.",
        ver = CLIENT_VERSION,
        count = searched.len(),
    )
}

/// Locates `@usine/server` without searching `PATH`.
pub fn discover_server_entry(override_path: Option<&Path>) -> Result<PathBuf, ConfigError> {
    discover_server_entry_with_env(override_path, &HashMap::new()).map(ServerEntry::into_path)
}

/// Locates a local `@usine/server` target: `--server-entry`, `USINE_SERVER_ENTRY`, bundled
/// resources, ancestor workspace/`node_modules`, then external `usine` CLI on `env["PATH"]`.
pub fn discover_server_entry_with_env(
    override_path: Option<&Path>,
    env: &HashMap<String, String>,
) -> Result<ServerEntry, ConfigError> {
    let env_override = env
        .get(SERVER_ENTRY_ENV)
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os(SERVER_ENTRY_ENV)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        });
    let exe_path = std::env::current_exe()
        .ok()
        .map(|exe| fs::canonicalize(&exe).unwrap_or(exe));
    let mut roots = Vec::new();
    if let Some(parent) = exe_path.as_deref().and_then(Path::parent) {
        roots.push(parent.to_path_buf());
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    discover_server_entry_in(
        override_path,
        env_override.as_deref(),
        exe_path.as_deref(),
        &roots,
        env.get("PATH").map(String::as_str),
    )
}

fn discover_server_entry_in(
    override_path: Option<&Path>,
    env_override: Option<&Path>,
    exe_path: Option<&Path>,
    search_roots: &[PathBuf],
    path_var: Option<&str>,
) -> Result<ServerEntry, ConfigError> {
    if let Some(explicit) = override_path.or(env_override) {
        if explicit.is_file() {
            let resolved = fs::canonicalize(explicit).unwrap_or_else(|_| explicit.to_path_buf());
            info!(entry = %resolved.display(), "Using explicit @usine/server entry script");
            return Ok(ServerEntry::NodeScript(resolved));
        }
        return Err(ConfigError::ExplicitServerEntryMissing {
            path: explicit.to_path_buf(),
        });
    }

    let mut searched = Vec::new();
    let mut check_script = |candidate: PathBuf, source: &'static str| {
        if candidate.is_file() {
            let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
            info!(entry = %resolved.display(), source, "Discovered @usine/server entry script");
            return Some(ServerEntry::NodeScript(resolved));
        }
        searched.push(candidate);
        None
    };

    if let Some(exe) = exe_path {
        for dir in bundled_resource_dir_candidates(exe) {
            for rel in [
                "server/dist/main.js",
                "server/node_modules/@usine/server/dist/main.js",
            ] {
                if let Some(found) = check_script(dir.join(rel), "bundled_resources") {
                    return Ok(found);
                }
            }
        }
    }

    for rel in [
        "apps/server/dist/main.js",
        "node_modules/@usine/server/dist/main.js",
    ] {
        for root in search_roots {
            for ancestor in root.ancestors() {
                if let Some(found) = check_script(ancestor.join(rel), "workspace_ancestors") {
                    return Ok(found);
                }
            }
        }
    }

    if let Some(found) = discover_usine_cli_on_path(path_var, exe_path, &mut searched) {
        return Ok(found);
    }

    warn!(
        searched_count = searched.len(),
        has_path = path_var.is_some_and(|p| !p.is_empty()),
        "Unable to locate local @usine/server installation"
    );
    Err(ConfigError::ServerEntryNotFound { searched })
}

fn discover_usine_cli_on_path(
    path_var: Option<&str>,
    exe_path: Option<&Path>,
    searched: &mut Vec<PathBuf>,
) -> Option<ServerEntry> {
    let path_str = path_var.filter(|p| !p.is_empty())?;
    let canonical_exe =
        exe_path.map(|exe| fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf()));
    let cli_names: &[&str] = if cfg!(windows) {
        &["usine.cmd", "usine.exe", "usine"]
    } else {
        &["usine"]
    };

    for dir in std::env::split_paths(path_str).filter(|d| !d.as_os_str().is_empty()) {
        for name in cli_names {
            let candidate = dir.join(name);
            if !is_executable_file(&candidate) {
                searched.push(candidate);
                continue;
            }
            let resolved = fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
            if canonical_exe.as_deref() == Some(resolved.as_path()) {
                debug!(candidate = %candidate.display(), "Skipping PATH entry pointing to current desktop binary");
                continue;
            }
            let is_js = resolved.extension().and_then(OsStr::to_str).is_some_and(|e| {
                e.eq_ignore_ascii_case("js")
                    || e.eq_ignore_ascii_case("mjs")
                    || e.eq_ignore_ascii_case("cjs")
            });
            if is_js {
                info!(candidate = %candidate.display(), entry = %resolved.display(), source = "path_cli_script", "Discovered @usine/server script via usine CLI on PATH");
                return Some(ServerEntry::NodeScript(resolved));
            }
            info!(executable = %candidate.display(), source = "path_cli_executable", "Discovered external usine CLI executable on PATH");
            return Some(ServerEntry::Executable(candidate));
        }
    }
    None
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

    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|source| ConfigError::PortBindFailed {
            preferred,
            source,
        })?;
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
#[allow(clippy::expect_used, clippy::unwrap_used)]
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
