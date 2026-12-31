//! Cross-platform installation detection, staging receipts, and atomic update handoff.

mod helper;
pub mod linux;
pub mod macos;
pub mod predecessor;
pub mod windows;

use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;
use tracing::{debug, warn};
use uuid::Uuid;

use crate::config::{ConfigError, atomic_write};
use crate::updater::platform::helper::ApplyHelper;
use crate::updater::policy::InstallSource;
use crate::updater::verify::VerifyError;
use crate::version_gate::ApiContract;

/// Filename storing the staged update receipt inside `DesktopPaths::updates_dir`.
pub const STAGED_RECEIPT_FILE: &str = "staged-update.json";

#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("I/O error at {}: {source}", path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("JSON error at {}: {source}", path.display())]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error(transparent)]
    Verify(#[from] VerifyError),
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("external tool `{program}` failed: {detail}")]
    CommandFailed { program: String, detail: String },
    #[error("installation is not replaceable: {0}")]
    NotReplaceable(String),
    #[error("invalid staged update: {0}")]
    InvalidStagedUpdate(String),
    #[error("unsupported platform operation: {0}")]
    UnsupportedPlatform(String),
}

/// Target identifiers matching `.github/release/generate-manifest.mjs` for the running OS/arch.
pub struct PlatformTarget;

impl PlatformTarget {
    /// Returns the manifest target key for direct auto-updates on the current platform.
    pub const fn update_target() -> Option<&'static str> {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            Some("macos-arm64")
        }
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            Some("macos-x64")
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            Some("linux-x64")
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            Some("linux-arm64")
        }
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        {
            Some("windows-x64")
        }
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        {
            Some("windows-arm64")
        }
        #[cfg(not(any(
            all(target_os = "macos", target_arch = "aarch64"),
            all(target_os = "macos", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "aarch64"),
            all(target_os = "windows", target_arch = "x86_64"),
            all(target_os = "windows", target_arch = "aarch64"),
        )))]
        {
            None
        }
    }

    /// Returns the manifest target key for manual installer downloads on the current platform.
    pub const fn download_target() -> Option<&'static str> {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            Some("macos-arm64-dmg")
        }
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            Some("macos-x64-dmg")
        }
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            Some("linux-x64")
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            Some("linux-arm64")
        }
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        {
            Some("windows-x64-setup")
        }
        #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
        {
            Some("windows-arm64-setup")
        }
        #[cfg(not(any(
            all(target_os = "macos", target_arch = "aarch64"),
            all(target_os = "macos", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "aarch64"),
            all(target_os = "windows", target_arch = "x86_64"),
            all(target_os = "windows", target_arch = "aarch64"),
        )))]
        {
            None
        }
    }

    /// Returns the detached signature target key required for the current platform, if any.
    pub const fn signature_target() -> Option<&'static str> {
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            Some("linux-x64-sig")
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            Some("linux-arm64-sig")
        }
        #[cfg(not(any(
            all(target_os = "linux", target_arch = "x86_64"),
            all(target_os = "linux", target_arch = "aarch64"),
        )))]
        {
            None
        }
    }
}

/// Metadata persisted to `<updates_dir>/staged-update.json` after verifying and staging an update.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StagedUpdate {
    pub version: String,
    pub channel: String,
    pub sha256: String,
    pub staged_path: PathBuf,
    pub installed_path: PathBuf,
    pub staged_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes_url: Option<String>,
    /// See [`crate::updater::Release::needed_contract`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needed_contract: Option<ApiContract>,
}

/// Input parameters for verifying and staging a downloaded release archive.
#[derive(Clone, Debug)]
pub struct StageRequest {
    pub archive_path: PathBuf,
    pub signature_bytes: Option<Vec<u8>>,
    pub version: String,
    pub channel: String,
    pub sha256: String,
    pub notes_url: Option<String>,
    pub needed_contract: Option<ApiContract>,
    pub signing_team_id: Option<String>,
    pub linux_signing_key_hex: Option<String>,
    pub windows_publisher: Option<String>,
    pub check_notarized: bool,
}

/// Returns the path to `staged-update.json` inside `updates_dir`.
pub fn staged_receipt_path(updates_dir: &Path) -> PathBuf {
    updates_dir.join(STAGED_RECEIPT_FILE)
}

/// Loads a previously staged update receipt if present and valid JSON.
pub fn load_staged_receipt(updates_dir: &Path) -> Option<StagedUpdate> {
    let path = staged_receipt_path(updates_dir);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return None,
        Err(err) => {
            warn!(path = %path.display(), error = %err, "Failed to read staged update receipt");
            return None;
        }
    };
    match serde_json::from_str(&raw) {
        Ok(receipt) => Some(receipt),
        Err(err) => {
            warn!(path = %path.display(), error = %err, "Failed to parse staged update receipt");
            None
        }
    }
}

/// Persists a staged update receipt atomically inside `updates_dir`.
pub fn save_staged_receipt(
    updates_dir: &Path,
    receipt: &StagedUpdate,
) -> Result<(), PlatformError> {
    let path = staged_receipt_path(updates_dir);
    let bytes = serde_json::to_vec_pretty(receipt).map_err(|source| PlatformError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, &bytes)?;
    Ok(())
}

/// Makes `staged` the update that a restart installs, in place of any earlier one.
pub fn publish_staged_update(
    updates_dir: &Path,
    staged: &StagedUpdate,
) -> Result<(), PlatformError> {
    save_staged_receipt(updates_dir, staged)?;
    #[cfg(target_os = "macos")]
    macos::sweep_superseded_staging_dirs(staged);
    Ok(())
}

/// Removes `staged-update.json` best-effort.
pub fn clear_staged_receipt(updates_dir: &Path) {
    let path = staged_receipt_path(updates_dir);
    if let Err(err) = fs::remove_file(&path)
        && err.kind() != io::ErrorKind::NotFound
    {
        debug!(path = %path.display(), error = %err, "Failed to clear staged update receipt");
    }
}

/// Detects how the currently running binary was installed.
pub fn detect_install_source() -> InstallSource {
    let Ok(exe) = std::env::current_exe() else {
        return InstallSource::SourceCheckout;
    };

    #[cfg(target_os = "macos")]
    {
        macos::detect_install_source_from_exe(&exe)
    }

    #[cfg(target_os = "linux")]
    {
        match crate::config::DesktopPaths::discover() {
            Ok(paths) => linux::detect_install_source_linux(&exe, &paths.data_dir),
            Err(_) => InstallSource::SourceCheckout,
        }
    }

    #[cfg(target_os = "windows")]
    {
        match crate::config::DesktopPaths::discover() {
            Ok(paths) => windows::detect_install_source_from(&exe, &paths.data_dir),
            Err(_) => InstallSource::SourceCheckout,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = exe;
        InstallSource::SourceCheckout
    }
}

/// Performs post-launch cleanup of backup bundles, superseded staging folders, and old versions.
pub fn finish_on_launch(updates_dir: &Path) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe()
            && let Some(bundle) = macos::installed_bundle_from_exe(&exe)
        {
            macos::finish_on_launch_macos(&bundle, updates_dir);
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(paths) = crate::config::DesktopPaths::discover() {
            linux::finish_on_launch_linux(
                &paths.data_dir,
                crate::version_gate::CLIENT_VERSION,
                updates_dir,
            );
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(paths) = crate::config::DesktopPaths::discover() {
            windows::finish_on_launch_windows(
                &paths.data_dir,
                crate::version_gate::CLIENT_VERSION,
                updates_dir,
            );
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = updates_dir;
    }
}

/// Unpacks, verifies, and stages a downloaded update archive for the active platform. A restart
/// installs the result only after [`publish_staged_update`].
pub fn stage_archive(req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().map_err(|source| PlatformError::Io {
            path: PathBuf::from("<current_exe>"),
            source,
        })?;
        let bundle = macos::installed_bundle_from_exe(&exe).ok_or_else(|| {
            PlatformError::NotReplaceable(
                "current process is not running from a macOS .app bundle".to_owned(),
            )
        })?;
        macos::stage_macos_update_for_bundle(&bundle, req)
    }

    #[cfg(target_os = "linux")]
    {
        let paths = crate::config::DesktopPaths::discover()?;
        linux::stage_linux_update_in(&paths.data_dir, req)
    }

    #[cfg(target_os = "windows")]
    {
        let paths = crate::config::DesktopPaths::discover()?;
        windows::stage_windows_update_in(&paths.data_dir, req)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = req;
        Err(PlatformError::UnsupportedPlatform(
            "auto-update staging is not supported on this platform".to_owned(),
        ))
    }
}

/// Hands off a verified [`StagedUpdate`] to the platform's atomic apply-and-relaunch flow.
pub fn handoff_apply(staged: &StagedUpdate, relaunch: bool) -> Result<(), PlatformError> {
    #[cfg(target_os = "macos")]
    {
        macos::handoff_apply_macos(staged, relaunch)
    }

    #[cfg(target_os = "linux")]
    {
        let paths = crate::config::DesktopPaths::discover()?;
        linux::handoff_apply_linux(&paths.data_dir, staged, relaunch)
    }

    #[cfg(target_os = "windows")]
    {
        let paths = crate::config::DesktopPaths::discover()?;
        windows::handoff_apply_windows(&paths.data_dir, staged, relaunch)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = (staged, relaunch);
        Err(PlatformError::UnsupportedPlatform(
            "auto-update apply is not supported on this platform".to_owned(),
        ))
    }
}

/// Checks CLI arguments for detached update-apply helper modes and executes them if present.
///
/// Returns `None` when no helper flag was passed, allowing normal application startup.
pub fn run_apply_update_cli(args: &[String]) -> Option<Result<(), String>> {
    let helper = ApplyHelper::discover();
    let result = if let Some(parsed) = macos::ApplyUpdateArgs::parse(args).transpose() {
        parsed.and_then(|args| macos::run_apply_update(&args, &helper))
    } else {
        let parsed = linux::LinuxApplyUpdateArgs::parse(args).transpose()?;
        parsed.and_then(|args| linux::run_apply_linux_update(&args, &helper))
    };
    match &result {
        Ok(()) => helper.log("The update is complete"),
        Err(err) => helper.log(&format!("The update ended with an error: {err}")),
    }
    Some(result)
}

/// Removes `dir` and its content. A folder that doesn't exist isn't an error.
fn remove_dir_if_exists(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Checks whether `dir` is writable by creating and immediately removing a unique probe file.
///
/// Uses safe Rust file operations rather than `libc::access` so `#![forbid(unsafe_code)]` holds.
pub(crate) fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe = dir.join(format!(".usine-write-probe-{}", Uuid::new_v4().simple()));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            if let Err(err) = fs::remove_file(&probe) {
                debug!(path = %probe.display(), error = %err, "Failed to remove write probe file");
            }
            true
        }
        Err(_) => false,
    }
}

/// Detects whether `exe` resides inside a Cargo `target/debug` or `target/release` directory.
pub(crate) fn is_cargo_target_exe(exe: &Path) -> bool {
    let components: Vec<String> = exe
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    for window in components.windows(2) {
        if window[0] == "target" && matches!(window[1].as_str(), "debug" | "release") {
            return true;
        }
    }
    for window in components.windows(3) {
        if window[0] == "target" && matches!(window[2].as_str(), "debug" | "release") {
            return true;
        }
    }
    false
}
