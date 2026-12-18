//! Safe login-shell environment discovery, allowlisted disk caching, and `node` lookup.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::process::Command;
use tracing::{debug, info, warn};

use crate::config::{atomic_write, bundled_resource_dir_candidates};
use crate::version_gate::CLIENT_VERSION;

/// Environment variable allowing operators to point explicitly to a `node` binary.
pub const NODE_BIN_ENV: &str = "USINE_NODE_BIN";

const START_MARKER: &[u8] = b"__USINE_ENV_START__\0";
const END_MARKER: &[u8] = b"__USINE_ENV_END__\0";
const PROBE_COMMAND: &str = "printf '__USINE_ENV_START__\\0'; env -0; printf '__USINE_ENV_END__\\0'";
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
const CACHE_TTL_SECS: i64 = 24 * 60 * 60;

const ALLOWLIST_EXACT: &[&str] = &[
    "PATH",
    "HOMEBREW_PREFIX",
    "HOMEBREW_CELLAR",
    "HOMEBREW_REPOSITORY",
    "GH_CONFIG_DIR",
    "SSH_AUTH_SOCK",
    "LANG",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "PNPM_HOME",
    "NVM_DIR",
    "FNM_DIR",
    "VOLTA_HOME",
    "MISE_DATA_DIR",
];

const ALLOWLIST_PREFIXES: &[&str] = &["LC_", "XDG_"];

const SYSTEM_PATH_SEGMENTS: &[&str] = &[
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/usr/local/sbin",
];

#[derive(Debug, Error)]
pub enum EnvError {
    #[error("login shell output missing environment markers")]
    MissingMarkers,
    #[error("configured USINE_NODE_BIN is not an executable file: {}", path.display())]
    ExplicitNodeInvalid { path: PathBuf },
    #[error("{}", format_node_not_found(searched_path))]
    NodeNotFound { searched_path: String },
}

fn format_node_not_found(_searched_path: &str) -> String {
    format!(
        "Node.js runtime not found for local @usine/server. Install Node.js \
         (and `npm install -g @usine/server@{ver}`), set {NODE_BIN_ENV} or \
         `--server-entry <path>`, or connect to a remote instance.",
        ver = CLIENT_VERSION,
    )
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct EnvCacheFile {
    shell: String,
    user: String,
    captured_at_epoch_secs: i64,
    vars: BTreeMap<String, String>,
}

/// Returns true only for non-secret developer environment keys safe to persist in `env-cache.json`.
pub fn is_cacheable_env_key(key: &str) -> bool {
    ALLOWLIST_EXACT.contains(&key)
        || ALLOWLIST_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

/// Extracts allowlisted `KEY=VALUE` entries strictly between the NUL-delimited start and end markers.
///
/// Any login banner or shell initialization text before the start marker or after the end marker
/// is ignored. Keys outside the non-secret allowlist are discarded.
pub fn parse_marked_env_bytes(bytes: &[u8]) -> Result<BTreeMap<String, String>, EnvError> {
    let start_pos = find_subslice(bytes, START_MARKER).ok_or(EnvError::MissingMarkers)?;
    let body_start = start_pos + START_MARKER.len();
    let rest = bytes.get(body_start..).ok_or(EnvError::MissingMarkers)?;
    let end_rel = find_subslice(rest, END_MARKER).ok_or(EnvError::MissingMarkers)?;
    let payload = rest.get(..end_rel).ok_or(EnvError::MissingMarkers)?;

    let mut vars = BTreeMap::new();
    for entry in payload.split(|&b| b == 0) {
        if entry.is_empty() {
            continue;
        }
        let Some(eq_idx) = entry.iter().position(|&b| b == b'=') else {
            continue;
        };
        let Ok(key) = std::str::from_utf8(&entry[..eq_idx]) else {
            continue;
        };
        if key.is_empty() || !is_cacheable_env_key(key) {
            continue;
        }
        let value = String::from_utf8_lossy(&entry[eq_idx + 1..]).into_owned();
        vars.insert(key.to_owned(), value);
    }

    Ok(vars)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// Loads the merged runtime environment for spawning `@usine/server`.
///
/// Uses a valid allowlisted disk cache at `cache_path` (24-hour TTL, invalidated on `SHELL` or
/// `USER` changes), or probes the user's login shell with a 4-second timeout before merging with
/// the current process environment and fallback developer bin directories.
pub async fn load_runtime_env(cache_path: &Path) -> HashMap<String, String> {
    let current_env: HashMap<String, String> = std::env::vars().collect();
    let shell = detect_login_shell(&current_env);
    let user = detect_user(&current_env);
    let home = dirs::home_dir();
    let now = Utc::now().timestamp();

    let shell_vars = match read_valid_cache(cache_path, &shell, &user, now) {
        Some(vars) => {
            debug!(
                path = %cache_path.display(),
                keys = vars.len(),
                "Loaded login-shell environment from cache"
            );
            vars
        }
        None => match probe_login_shell(&shell, PROBE_TIMEOUT).await {
            Some(vars) => {
                info!(
                    shell = %shell,
                    keys = vars.len(),
                    "Discovered login-shell environment"
                );
                if let Err(err) = write_cache(cache_path, &shell, &user, now, &vars) {
                    warn!(
                        path = %cache_path.display(),
                        error = %err,
                        "Failed to write environment cache"
                    );
                }
                vars
            }
            None => {
                warn!(
                    shell = %shell,
                    "Login-shell environment probe unavailable; falling back to inherited PATH and standard bins"
                );
                BTreeMap::new()
            }
        },
    };

    merge_environment(&current_env, &shell_vars, home.as_deref())
}

fn detect_login_shell(env: &HashMap<String, String>) -> String {
    env.get("SHELL")
        .filter(|s| !s.trim().is_empty())
        .cloned()
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".to_owned()
            } else {
                "/bin/sh".to_owned()
            }
        })
}

fn detect_user(env: &HashMap<String, String>) -> String {
    env.get("USER")
        .or_else(|| env.get("USERNAME"))
        .cloned()
        .unwrap_or_default()
}

fn read_valid_cache(
    cache_path: &Path,
    expected_shell: &str,
    expected_user: &str,
    now_epoch_secs: i64,
) -> Option<BTreeMap<String, String>> {
    let raw = fs::read_to_string(cache_path).ok()?;
    let cached: EnvCacheFile = serde_json::from_str(&raw).ok()?;
    if cached.shell != expected_shell || cached.user != expected_user {
        debug!(
            cached_shell = %cached.shell,
            expected_shell = %expected_shell,
            "Invalidated environment cache because SHELL or USER changed"
        );
        return None;
    }
    let age = now_epoch_secs.saturating_sub(cached.captured_at_epoch_secs);
    if !(0..=CACHE_TTL_SECS).contains(&age) {
        debug!(age_secs = age, "Invalidated expired environment cache");
        return None;
    }
    let filtered: BTreeMap<String, String> = cached
        .vars
        .into_iter()
        .filter(|(key, _)| is_cacheable_env_key(key))
        .collect();
    if !filtered.contains_key("PATH") {
        return None;
    }
    Some(filtered)
}

fn write_cache(
    cache_path: &Path,
    shell: &str,
    user: &str,
    now_epoch_secs: i64,
    vars: &BTreeMap<String, String>,
) -> Result<(), crate::config::ConfigError> {
    let allowlisted: BTreeMap<String, String> = vars
        .iter()
        .filter(|(key, _)| is_cacheable_env_key(key))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let payload = EnvCacheFile {
        shell: shell.to_owned(),
        user: user.to_owned(),
        captured_at_epoch_secs: now_epoch_secs,
        vars: allowlisted,
    };
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|source| {
        crate::config::ConfigError::Json {
            path: cache_path.to_path_buf(),
            source,
        }
    })?;
    atomic_write(cache_path, &bytes)
}

async fn probe_login_shell(shell: &str, timeout: Duration) -> Option<BTreeMap<String, String>> {
    if !cfg!(unix) {
        return None;
    }
    let mut cmd = Command::new(shell);
    cmd.args(["-ilc", PROBE_COMMAND])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);

    let output = match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(err)) => {
            warn!(shell = %shell, error = %err, "Failed to spawn login shell for env probe");
            return None;
        }
        Err(_) => {
            warn!(
                shell = %shell,
                timeout_ms = timeout.as_millis() as u64,
                "Login shell env probe timed out"
            );
            return None;
        }
    };

    match parse_marked_env_bytes(&output.stdout) {
        Ok(vars) => Some(vars),
        Err(err) => {
            warn!(
                shell = %shell,
                status = ?output.status.code(),
                error = %err,
                "Failed to parse login shell env markers"
            );
            None
        }
    }
}

/// Merges the inherited and allowlisted login-shell environments with `HOME` and `PATH` fallbacks.
pub fn merge_environment(
    current_env: &HashMap<String, String>,
    shell_vars: &BTreeMap<String, String>,
    home_dir: Option<&Path>,
) -> HashMap<String, String> {
    let mut merged = current_env.clone();

    // The server requires HOME, which Windows doesn't set by default.
    if let Some(home) = home_dir.and_then(Path::to_str)
        && merged.get("HOME").is_none_or(String::is_empty)
    {
        debug!("Using the system home directory for the local server");
        merged.insert("HOME".to_owned(), home.to_owned());
    }

    for (key, value) in shell_vars {
        if key == "PATH" || !is_cacheable_env_key(key) {
            continue;
        }
        let missing = merged.get(key).is_none_or(|existing| existing.is_empty());
        if missing && !value.is_empty() {
            merged.insert(key.clone(), value.clone());
        }
    }

    let merged_path = merge_path(
        current_env.get("PATH").map(String::as_str),
        shell_vars.get("PATH").map(String::as_str),
        home_dir,
    );
    merged.insert("PATH".to_owned(), merged_path);
    merged
}

/// Combines current `PATH`, login-shell `PATH`, and fallback bin directories without duplicates.
///
/// Non-system segments from the inherited `PATH` stay ahead of login-shell segments so explicit
/// terminal overrides win, while login-shell segments stay ahead of bare macOS GUI system paths
/// (`/usr/bin`, `/bin`) so Homebrew and version-manager binaries are found first.
pub fn merge_path(
    current_path: Option<&str>,
    shell_path: Option<&str>,
    home_dir: Option<&Path>,
) -> String {
    let current_entries: Vec<PathBuf> = current_path
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();
    let shell_entries: Vec<PathBuf> = shell_path
        .map(|p| std::env::split_paths(p).collect())
        .unwrap_or_default();

    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut ordered: Vec<PathBuf> = Vec::new();
    let mut push_unique = |entry: PathBuf| {
        if !entry.as_os_str().is_empty() && seen.insert(entry.clone()) {
            ordered.push(entry);
        }
    };

    for entry in &current_entries {
        if !is_system_path_entry(entry) {
            push_unique(entry.clone());
        }
    }
    for entry in shell_entries {
        push_unique(entry);
    }
    for entry in current_entries {
        push_unique(entry);
    }
    for entry in fallback_bin_dirs(home_dir) {
        push_unique(entry);
    }

    std::env::join_paths(&ordered)
        .ok()
        .and_then(|joined| joined.into_string().ok())
        .unwrap_or_else(|| {
            ordered
                .iter()
                .map(|p| p.to_string_lossy())
                .collect::<Vec<_>>()
                .join(":")
        })
}

fn is_system_path_entry(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|raw| SYSTEM_PATH_SEGMENTS.contains(&raw))
}

fn fallback_bin_dirs(home_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home_dir {
        dirs.push(home.join(".local/bin"));
        dirs.push(home.join(".volta/bin"));
        dirs.push(home.join(".fnm/current/bin"));
    }
    dirs.push(PathBuf::from("/usr/bin"));
    dirs.push(PathBuf::from("/bin"));
    dirs
}

/// Locates an executable `node` binary using `USINE_NODE_BIN`, bundled app resources, then `PATH`.
pub fn resolve_node_binary(env: &HashMap<String, String>) -> Result<PathBuf, EnvError> {
    let exe = std::env::current_exe()
        .ok()
        .map(|path| fs::canonicalize(&path).unwrap_or(path));
    resolve_node_binary_with_exe(env, exe.as_deref())
}

/// Locates an executable `node` binary using an explicit executable path for bundled-resource lookup.
pub fn resolve_node_binary_with_exe(
    env: &HashMap<String, String>,
    exe_path: Option<&Path>,
) -> Result<PathBuf, EnvError> {
    if let Some(explicit) = env.get(NODE_BIN_ENV).filter(|v| !v.trim().is_empty()) {
        let path = PathBuf::from(explicit);
        if is_executable_file(&path) {
            debug!(node = %path.display(), source = "env_override", "Resolved Node.js binary");
            return Ok(path);
        }
        return Err(EnvError::ExplicitNodeInvalid { path });
    }

    if let Some(exe) = exe_path {
        let rel_node = if cfg!(windows) {
            Path::new("node/node.exe")
        } else {
            Path::new("node/bin/node")
        };
        for resources_dir in bundled_resource_dir_candidates(exe) {
            let candidate = resources_dir.join(rel_node);
            if is_executable_file(&candidate) {
                info!(node = %candidate.display(), source = "bundled_resources", "Resolved bundled Node.js binary");
                return Ok(candidate);
            }
        }
    }

    let path_var = env.get("PATH").map(String::as_str).unwrap_or("");
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    for dir in std::env::split_paths(path_var) {
        let candidate = dir.join(bin_name);
        if is_executable_file(&candidate) {
            debug!(node = %candidate.display(), source = "path", "Resolved Node.js binary");
            return Ok(candidate);
        }
    }

    warn!(searched_path = %path_var, "Unable to locate executable Node.js binary");
    Err(EnvError::NodeNotFound {
        searched_path: path_var.to_owned(),
    })
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parse_marked_env_ignores_banners_and_filters_secrets() {
        let mut raw = Vec::new();
        raw.extend_from_slice(b"Welcome to zsh!\nPATH=/wrong/banner/path\n");
        raw.extend_from_slice(START_MARKER);
        raw.extend_from_slice(b"PATH=/opt/homebrew/bin:/usr/bin\0");
        raw.extend_from_slice(b"LANG=en_US.UTF-8\0");
        raw.extend_from_slice(b"LC_ALL=en_US.UTF-8\0");
        raw.extend_from_slice(b"XDG_CONFIG_HOME=/Users/dev/.config\0");
        raw.extend_from_slice(b"MY_API_KEY=super-secret-value\0");
        raw.extend_from_slice(b"SERVICE_AUTH_TOKEN=tok-12345\0");
        raw.extend_from_slice(b"USINE_GITHUB_TOKEN=ghp_secret\0");
        raw.extend_from_slice(b"AWS_SECRET_ACCESS_KEY=secret\0");
        raw.extend_from_slice(b"GH_CONFIG_DIR=/Users/dev/.config/gh\0");
        raw.extend_from_slice(END_MARKER);
        raw.extend_from_slice(b"\nTrailing shell prompt noise\n");

        let parsed = parse_marked_env_bytes(&raw).expect("parse markers");
        assert_eq!(
            parsed.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(parsed.get("LANG").map(String::as_str), Some("en_US.UTF-8"));
        assert_eq!(parsed.get("LC_ALL").map(String::as_str), Some("en_US.UTF-8"));
        assert_eq!(
            parsed.get("XDG_CONFIG_HOME").map(String::as_str),
            Some("/Users/dev/.config")
        );
        assert_eq!(
            parsed.get("GH_CONFIG_DIR").map(String::as_str),
            Some("/Users/dev/.config/gh")
        );

        // Secrets must never enter the parsed allowlisted map.
        assert!(!parsed.contains_key("MY_API_KEY"));
        assert!(!parsed.contains_key("SERVICE_AUTH_TOKEN"));
        assert!(!parsed.contains_key("USINE_GITHUB_TOKEN"));
        assert!(!parsed.contains_key("AWS_SECRET_ACCESS_KEY"));
    }

    #[test]
    fn disk_cache_enforces_ttl_shell_user_and_allowlist() {
        let tmp = TempDir::new().expect("temp dir");
        let cache_file = tmp.path().join("env-cache.json");

        let mut vars = BTreeMap::new();
        vars.insert("PATH".to_owned(), "/opt/homebrew/bin:/usr/bin".to_owned());
        vars.insert("SECRET_API_KEY".to_owned(), "do-not-store".to_owned());

        write_cache(&cache_file, "/bin/zsh", "alice", 1_000, &vars).expect("write cache");

        // Verify disk file never contains the secret key or value.
        let disk_text = fs::read_to_string(&cache_file).expect("read disk cache");
        assert!(!disk_text.contains("SECRET_API_KEY"));
        assert!(!disk_text.contains("do-not-store"));

        // Valid within TTL for matching shell & user.
        let loaded = read_valid_cache(&cache_file, "/bin/zsh", "alice", 1_000 + 60)
            .expect("valid cache");
        assert_eq!(
            loaded.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin:/usr/bin")
        );

        // Invalidated when SHELL changes, USER changes, or TTL expires.
        assert!(read_valid_cache(&cache_file, "/bin/bash", "alice", 1_060).is_none());
        assert!(read_valid_cache(&cache_file, "/bin/zsh", "bob", 1_060).is_none());
        assert!(
            read_valid_cache(&cache_file, "/bin/zsh", "alice", 1_000 + CACHE_TTL_SECS + 1)
                .is_none()
        );
    }

    #[test]
    fn server_uses_the_profile_directory_when_home_is_missing_or_empty() {
        let profile = r"C:\Users\Ada Lovelace";
        for inherited in [
            HashMap::new(),
            HashMap::from([("HOME".to_owned(), String::new())]),
        ] {
            let env = merge_environment(&inherited, &BTreeMap::new(), Some(Path::new(profile)));
            assert_eq!(env.get("HOME").map(String::as_str), Some(profile));
        }
    }

    #[test]
    fn server_keeps_an_explicit_home_over_the_profile_directory() {
        let inherited = HashMap::from([("HOME".to_owned(), r"D:\Custom".to_owned())]);
        let profile = Path::new(r"C:\Users\Ada");
        let env = merge_environment(&inherited, &BTreeMap::new(), Some(profile));
        assert_eq!(env["HOME"], r"D:\Custom");
    }

    #[test]
    #[cfg(unix)]
    fn merge_path_deduplicates_and_prefers_homebrew_over_gui_system_path() {
        let merged = merge_path(
            Some("/usr/bin:/bin:/usr/sbin:/sbin"),
            Some("/Users/dev/.volta/bin:/opt/homebrew/bin:/usr/bin"),
            Some(Path::new("/Users/dev")),
        );
        let parts: Vec<PathBuf> = std::env::split_paths(&merged).collect();
        assert_eq!(parts[0], PathBuf::from("/Users/dev/.volta/bin"));
        assert_eq!(parts[1], PathBuf::from("/opt/homebrew/bin"));

        // Verify zero duplicate entries.
        let unique: HashSet<&PathBuf> = parts.iter().collect();
        assert_eq!(unique.len(), parts.len());
    }

    fn write_mock_executable(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(path, body).expect("write mock executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).expect("meta").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).expect("chmod");
        }
    }

    #[test]
    fn resolve_node_binary_finds_executable_on_path() {
        let tmp = TempDir::new().expect("temp dir");
        let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
        let node_path = tmp.path().join(bin_name);
        write_mock_executable(&node_path, "#!/bin/sh\necho v22.0.0\n");

        let mut env = HashMap::new();
        env.insert("PATH".to_owned(), tmp.path().to_string_lossy().into_owned());
        let resolved = resolve_node_binary(&env).expect("resolve node");
        assert_eq!(resolved, node_path);
    }

    #[test]
    fn resolve_node_binary_prioritizes_env_then_bundled_then_path() {
        let tmp = TempDir::new().expect("temp dir");
        let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
        let rel_bundled = if cfg!(windows) {
            "node/node.exe"
        } else {
            "node/bin/node"
        };

        let explicit_node = tmp.path().join("explicit").join(bin_name);
        let mac_exe = tmp.path().join("Usine.app/Contents/MacOS/usine-rune");
        let mac_bundled_node = tmp
            .path()
            .join("Usine.app/Contents/Resources")
            .join(rel_bundled);
        let sibling_exe = tmp.path().join("pkg/usine-rune");
        let sibling_bundled_node = tmp.path().join("pkg/resources").join(rel_bundled);
        let path_dir = tmp.path().join("path-bin");
        let path_node = path_dir.join(bin_name);

        for file in [
            &explicit_node,
            &mac_bundled_node,
            &sibling_bundled_node,
            &path_node,
        ] {
            write_mock_executable(file, "#!/bin/sh\necho v22.0.0\n");
        }

        // 1. Explicit USINE_NODE_BIN beats bundled and PATH.
        let mut env = HashMap::new();
        env.insert(
            NODE_BIN_ENV.to_owned(),
            explicit_node.to_string_lossy().into_owned(),
        );
        env.insert("PATH".to_owned(), path_dir.to_string_lossy().into_owned());
        assert_eq!(
            resolve_node_binary_with_exe(&env, Some(&mac_exe)).expect("explicit node"),
            explicit_node
        );

        // 2. macOS Contents/Resources bundled Node beats PATH.
        env.remove(NODE_BIN_ENV);
        assert_eq!(
            resolve_node_binary_with_exe(&env, Some(&mac_exe)).expect("mac bundled node"),
            mac_bundled_node
        );

        // 3. Sibling resources bundled Node beats PATH.
        assert_eq!(
            resolve_node_binary_with_exe(&env, Some(&sibling_exe)).expect("sibling bundled node"),
            sibling_bundled_node
        );

        // 4. Falls back to PATH when bundled Node is absent.
        fs::remove_file(&sibling_bundled_node).expect("rm sibling bundled node");
        assert_eq!(
            resolve_node_binary_with_exe(&env, Some(&sibling_exe)).expect("path node"),
            path_node
        );

        // 5. Missing Node emits actionable install guidance.
        let empty_env = HashMap::new();
        let err = resolve_node_binary_with_exe(&empty_env, Some(&sibling_exe))
            .expect_err("missing node");
        let msg = err.to_string();
        assert!(msg.contains(&format!("npm install -g @usine/server@{CLIENT_VERSION}")));
        assert!(msg.contains("--server-entry"));
        assert!(msg.contains("remote"));
    }
}
