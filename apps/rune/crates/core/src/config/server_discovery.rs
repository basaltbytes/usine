//! Local `@usine/server` discovery, bundled resource lookup, and instance-local compatibility checks.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

use semver::Version;
use serde::Deserialize;
use tracing::{debug, info, warn};

use crate::api::types::ApiVersions;
use crate::shell_env::is_executable_file;
use crate::version_gate::{API_CONTRACT, CLIENT_VERSION, evaluate_versions};

use super::{ConfigError, SERVER_ENTRY_ENV};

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

/// Client version and API contract inputs used to verify an instance-local `@usine/server`.
#[derive(Clone, Copy, Debug)]
pub struct ServerCompatibility<'a> {
    pub client_version: &'a str,
    pub client_contract: Option<&'a str>,
    pub supported_api_major: Option<u64>,
    pub allow_version_mismatch: bool,
}

impl ServerCompatibility<'static> {
    /// Builds compatibility inputs from the compile-time desktop release and API contract.
    pub const fn current(allow_version_mismatch: bool) -> Self {
        Self {
            client_version: CLIENT_VERSION,
            client_contract: API_CONTRACT,
            supported_api_major: None,
            allow_version_mismatch,
        }
    }
}

#[derive(Deserialize)]
struct PackageManifest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    version: Option<String>,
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

/// Locates `@usine/server` without searching `PATH` or an instance directory.
pub fn discover_server_entry(override_path: Option<&Path>) -> Result<PathBuf, ConfigError> {
    discover_server_entry_with_env(override_path, &HashMap::new()).map(ServerEntry::into_path)
}

/// Locates a local `@usine/server` target without checking an instance directory.
pub fn discover_server_entry_with_env(
    override_path: Option<&Path>,
    env: &HashMap<String, String>,
) -> Result<ServerEntry, ConfigError> {
    discover_server_entry_for_instance(
        override_path,
        None,
        env,
        ServerCompatibility::current(false),
    )
}

/// Locates a local `@usine/server` target for `instance_dir`:
/// `--server-entry`, `USINE_SERVER_ENTRY`, compatible instance-local `node_modules/@usine/server`,
/// bundled resources, ancestor workspace/`node_modules`, then external `usine` CLI on `env["PATH"]`.
pub fn discover_server_entry_for_instance(
    override_path: Option<&Path>,
    instance_dir: Option<&Path>,
    env: &HashMap<String, String>,
    compat: ServerCompatibility<'_>,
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
        instance_dir,
        exe_path.as_deref(),
        &roots,
        env.get("PATH").map(String::as_str),
        compat,
    )
}

pub(super) fn discover_server_entry_in(
    override_path: Option<&Path>,
    env_override: Option<&Path>,
    instance_dir: Option<&Path>,
    exe_path: Option<&Path>,
    search_roots: &[PathBuf],
    path_var: Option<&str>,
    compat: ServerCompatibility<'_>,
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

    if let Some(dir) = instance_dir
        && let Some(found) = check_instance_local_server(dir, compat, &mut searched)
    {
        return Ok(found);
    }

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

fn check_instance_local_server(
    instance_dir: &Path,
    compat: ServerCompatibility<'_>,
    searched: &mut Vec<PathBuf>,
) -> Option<ServerEntry> {
    let candidate = instance_dir.join("node_modules/@usine/server/dist/main.js");
    if !candidate.is_file() {
        debug!(
            candidate = %candidate.display(),
            instance_dir = %instance_dir.display(),
            "No instance-local @usine/server installed; falling back"
        );
        searched.push(candidate);
        return None;
    }

    let resolved_main = fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
    let Some(server_pkg_dir) = resolved_main.parent().and_then(Path::parent) else {
        warn!(
            entry = %resolved_main.display(),
            instance_dir = %instance_dir.display(),
            "Skipping instance-local @usine/server with unexpected path layout"
        );
        searched.push(candidate);
        return None;
    };

    let local_version = match read_server_package_version(server_pkg_dir) {
        Ok(version) => version,
        Err(reason) => {
            warn!(
                entry = %resolved_main.display(),
                instance_dir = %instance_dir.display(),
                reason,
                "Skipping instance-local @usine/server with invalid package.json"
            );
            searched.push(candidate);
            return None;
        }
    };

    let (api_version, local_contract) = find_local_api_package_dir(server_pkg_dir, instance_dir)
        .map(|api_dir| {
            let api_ver = read_api_package_version(&api_dir);
            let contract = read_api_contract(&api_dir);
            (api_ver, contract)
        })
        .unwrap_or((None, None));

    let (major, revision) = api_version
        .as_deref()
        .and_then(|raw| Version::parse(raw).ok())
        .filter(|v| v.major >= 1)
        .map_or((None, None), |v| (Some(v.major), Some(v.minor)));

    if compat.client_contract.is_some()
        && !compat.allow_version_mismatch
        && major.is_none()
        && local_contract.is_none()
    {
        warn!(
            entry = %resolved_main.display(),
            instance_dir = %instance_dir.display(),
            local_version = %local_version,
            local_contract = ?local_contract,
            client_version = compat.client_version,
            client_contract = ?compat.client_contract,
            "Skipping instance-local @usine/server without a valid @usine/api contract fingerprint"
        );
        searched.push(candidate);
        return None;
    }

    let versions = ApiVersions {
        release: local_version.clone(),
        api: api_version.unwrap_or_default(),
        contract: local_contract.clone(),
        major,
        revision,
        minimum_client_revision: None,
    };
    let gate = evaluate_versions(
        &versions,
        compat.client_version,
        compat.client_contract,
        compat.supported_api_major,
        None,
        compat.allow_version_mismatch,
    );

    if gate.is_compatible() {
        info!(
            entry = %resolved_main.display(),
            instance_dir = %instance_dir.display(),
            version = %local_version,
            contract = ?local_contract,
            source = "instance_local",
            "Discovered compatible instance-local @usine/server entry script"
        );
        return Some(ServerEntry::NodeScript(resolved_main));
    }

    warn!(
        entry = %resolved_main.display(),
        instance_dir = %instance_dir.display(),
        local_version = %local_version,
        local_contract = ?local_contract,
        client_version = compat.client_version,
        client_contract = ?compat.client_contract,
        gate = ?gate,
        "Skipping incompatible instance-local @usine/server"
    );
    searched.push(candidate);
    None
}

fn read_server_package_version(server_pkg_dir: &Path) -> Result<String, &'static str> {
    let raw = fs::read_to_string(server_pkg_dir.join("package.json"))
        .map_err(|_| "package.json unreadable")?;
    let manifest: PackageManifest =
        serde_json::from_str(&raw).map_err(|_| "package.json invalid JSON")?;
    if manifest.name.as_deref() != Some("@usine/server") {
        return Err("package.json name is not @usine/server");
    }
    manifest
        .version
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .ok_or("package.json missing non-empty version")
}

fn find_local_api_package_dir(server_pkg_dir: &Path, instance_dir: &Path) -> Option<PathBuf> {
    let mut candidates = Vec::with_capacity(3);
    candidates.push(server_pkg_dir.join("node_modules/@usine/api"));
    if let Some(scope_dir) = server_pkg_dir.parent()
        && scope_dir.file_name() == Some(OsStr::new("@usine"))
    {
        candidates.push(scope_dir.join("api"));
    }
    candidates.push(instance_dir.join("node_modules/@usine/api"));

    candidates
        .into_iter()
        .find(|dir| dir.join("package.json").is_file())
}

fn read_api_package_version(api_pkg_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(api_pkg_dir.join("package.json")).ok()?;
    let manifest: PackageManifest = serde_json::from_str(&raw).ok()?;
    if manifest.name.as_deref().is_some_and(|n| n != "@usine/api") {
        return None;
    }
    manifest
        .version
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

fn read_api_contract(api_pkg_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(api_pkg_dir.join("dist/contract.txt")).ok()?;
    let trimmed = raw.trim();
    is_valid_contract_hash(trimmed).then(|| trimmed.to_owned())
}

fn is_valid_contract_hash(raw: &str) -> bool {
    raw.len() == 16 && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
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
            let is_js = resolved
                .extension()
                .and_then(OsStr::to_str)
                .is_some_and(|e| {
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
