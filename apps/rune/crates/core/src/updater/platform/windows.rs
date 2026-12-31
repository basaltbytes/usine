//! Windows per-user versioned layout detection, staging receipts, and update handoff helpers.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::Path;
#[cfg(target_os = "windows")]
use std::process::{Command, Stdio};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::config::atomic_write;
#[cfg(target_os = "windows")]
use crate::updater::platform::predecessor::spawn_successor;
use crate::updater::platform::{
    PlatformError, StageRequest, StagedUpdate, clear_staged_receipt, is_cargo_target_exe,
    is_dir_writable, load_staged_receipt, remove_dir_if_exists,
};
use crate::updater::policy::InstallSource;
use crate::updater::protocol::is_version_name;
use crate::updater::verify::verify_windows_authenticode;

/// Windows desktop executable filename inside `<data_dir>\versions\<version>\`.
pub const WINDOWS_BINARY_NAME: &str = "usine-rune.exe";

/// Receipt filename inside `<data_dir>` recording a managed per-user Windows install.
pub const WINDOWS_INSTALL_RECEIPT_FILE: &str = "install.json";

/// Marker file indicating a source build that must not auto-update.
pub const SOURCE_BUILD_MARKER_FILE: &str = "source-build";

/// Receipt persisted at `<data_dir>\install.json` for per-user Windows installs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowsInstallReceipt {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Whether a launch of this version registered it, so that the shortcut and the other Windows
    /// registrations open it. The installer and earlier apps write a receipt without this field.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub registered: bool,
}

/// Loads `<data_dir>\install.json`. Returns `None` only when the file doesn't exist.
pub fn load_windows_install_receipt(
    data_dir: &Path,
) -> Result<Option<WindowsInstallReceipt>, PlatformError> {
    let path = data_dir.join(WINDOWS_INSTALL_RECEIPT_FILE);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => return Err(PlatformError::Io { path, source }),
    };
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|source| PlatformError::Json { path, source })
}

/// Persists `<data_dir>\install.json` atomically.
pub fn save_windows_install_receipt(
    data_dir: &Path,
    receipt: &WindowsInstallReceipt,
) -> Result<(), PlatformError> {
    let path = data_dir.join(WINDOWS_INSTALL_RECEIPT_FILE);
    let bytes = serde_json::to_vec_pretty(receipt).map_err(|source| PlatformError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, &bytes)?;
    Ok(())
}

/// Detects whether the Windows binary runs from a receipted per-user layout, a source checkout,
/// or a non-receipted download-only location.
pub fn detect_install_source_from(exe: &Path, data_dir: &Path) -> InstallSource {
    let canonical_exe = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    if has_source_build_marker(exe, data_dir) || is_cargo_target_exe(&canonical_exe) {
        return InstallSource::SourceCheckout;
    }

    let versions_dir = data_dir.join("versions");
    let canonical_versions =
        fs::canonicalize(&versions_dir).unwrap_or_else(|_| versions_dir.clone());
    let has_receipt = matches!(load_windows_install_receipt(data_dir), Ok(Some(_)));
    let in_versions_layout =
        exe.starts_with(&versions_dir) || canonical_exe.starts_with(&canonical_versions);

    if has_receipt && in_versions_layout {
        if is_dir_writable(&versions_dir) {
            return InstallSource::DirectAutoUpdate;
        }
        return InstallSource::DownloadOnly {
            reason: "Your usine installation directory is read-only and cannot be updated automatically.".to_owned(),
        };
    }

    InstallSource::DownloadOnly {
        reason: "Install using the Windows installer to enable automatic updates.".to_owned(),
    }
}

fn has_source_build_marker(exe: &Path, data_dir: &Path) -> bool {
    exe.parent()
        .is_some_and(|parent| parent.join(SOURCE_BUILD_MARKER_FILE).exists())
        || data_dir.join(SOURCE_BUILD_MARKER_FILE).exists()
}

/// Stages a verified Windows update artifact into `<data_dir>\versions\<version>\`.
pub fn stage_windows_update_in(
    data_dir: &Path,
    req: &StageRequest,
) -> Result<StagedUpdate, PlatformError> {
    if !is_version_name(&req.version) {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "unsafe version `{}`",
            req.version
        )));
    }

    let versions_dir = data_dir.join("versions");
    fs::create_dir_all(&versions_dir).map_err(|source| PlatformError::Io {
        path: versions_dir.clone(),
        source,
    })?;

    let temp_dir = versions_dir.join(format!(
        ".staging-{}-{}",
        req.version,
        Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&temp_dir).map_err(|source| PlatformError::Io {
        path: temp_dir.clone(),
        source,
    })?;

    let final_version_dir = versions_dir.join(&req.version);
    if let Err(err) = install_windows_archive(req, &temp_dir, &final_version_dir) {
        remove_dir_best_effort(&temp_dir);
        return Err(err);
    }

    let staged_path = final_version_dir.join(WINDOWS_BINARY_NAME);
    let receipt = StagedUpdate {
        version: req.version.clone(),
        channel: req.channel.clone(),
        sha256: req.sha256.clone(),
        staged_path,
        installed_path: data_dir.join(WINDOWS_INSTALL_RECEIPT_FILE),
        staged_at: Utc::now().to_rfc3339(),
        notes_url: req.notes_url.clone(),
        needed_contract: req.needed_contract.clone(),
    };

    info!(
        version = %req.version,
        dir = %final_version_dir.display(),
        "Staged Windows update payload"
    );
    Ok(receipt)
}

fn install_windows_archive(
    req: &StageRequest,
    staging: &Path,
    destination: &Path,
) -> Result<(), PlatformError> {
    let file = fs::File::open(&req.archive_path).map_err(|source| PlatformError::Io {
        path: req.archive_path.clone(),
        source,
    })?;
    extract_windows_zip(file, staging).map_err(|err| {
        PlatformError::InvalidStagedUpdate(format!("invalid Windows archive: {err}"))
    })?;
    let executable = staging.join(WINDOWS_BINARY_NAME);
    if !executable.is_file() {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "Windows archive missing {WINDOWS_BINARY_NAME} at the root"
        )));
    }
    if let Some(publisher) = req
        .windows_publisher
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        verify_windows_authenticode(&executable, publisher)?;
    }

    let destination_error = |source| PlatformError::Io {
        path: destination.to_path_buf(),
        source,
    };
    if destination.exists() {
        fs::remove_dir_all(destination).map_err(destination_error)?;
    }
    fs::rename(staging, destination).map_err(destination_error)
}

fn extract_windows_zip(file: fs::File, staging: &Path) -> zip::result::ZipResult<()> {
    let mut archive = zip::ZipArchive::new(file)?;
    for index in 0..archive.len() {
        let entry = archive.by_index_data(index)?;
        let name = entry.name()?;
        // enclosed_name strips roots and permits internal parents such as a/../b.
        if entry.is_symlink()
            || entry.enclosed_name().is_none()
            || name.starts_with(['/', '\\'])
            || name.contains(':')
            || name.split(['/', '\\']).any(|part| part == "..")
        {
            return Err(
                io::Error::new(io::ErrorKind::InvalidData, "unsafe Windows zip entry").into(),
            );
        }
    }
    archive.extract(staging)
}

/// Removes superseded version directories under `<data_dir>\versions\`.
pub fn prune_old_windows_versions(data_dir: &Path, keep_versions: &[&str]) -> usize {
    let versions_dir = data_dir.join("versions");
    let Ok(entries) = fs::read_dir(&versions_dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(OsStr::to_str) else {
            continue;
        };
        if keep_versions.contains(&name) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Cleans up superseded Windows versions and applied staging receipts on startup.
pub fn finish_on_launch_windows(data_dir: &Path, current_version: &str, updates_dir: &Path) {
    #[cfg(not(windows))]
    let refresh_windows_registration = |_: &Path, _: &str| true;
    finish_on_launch_with(
        data_dir,
        current_version,
        updates_dir,
        refresh_windows_registration,
    );
}

fn finish_on_launch_with(
    data_dir: &Path,
    current_version: &str,
    updates_dir: &Path,
    refresh_registration: impl FnOnce(&Path, &str) -> bool,
) {
    let installed = match load_windows_install_receipt(data_dir) {
        Ok(installed) => installed,
        Err(err) => {
            warn!(
                version = current_version,
                error = %err,
                "Kept every Windows version because the installation receipt can't be read"
            );
            return;
        }
    };
    let mut keep = vec![current_version.to_owned()];
    if let Some(mut installed) = installed {
        if !installed.registered && installed.version == current_version {
            installed.registered = refresh_registration(data_dir, current_version);
            if installed.registered
                && let Err(err) = save_windows_install_receipt(data_dir, &installed)
            {
                warn!(
                    version = current_version,
                    error = %err,
                    "Failed to save the Windows registration; the next launch repeats it"
                );
            }
        }
        if !installed.registered {
            // The receipts don't name the version that the shortcut opens, so keep every version
            // until a launch of the installed one registers it.
            info!(
                version = current_version,
                installed_version = %installed.version,
                "Kept every Windows version because the installed version is not registered yet"
            );
            return;
        }
        keep.push(installed.version);
    }
    if let Some(staged) = load_staged_receipt(updates_dir) {
        if staged.version == current_version || !staged.staged_path.is_file() {
            clear_staged_receipt(updates_dir);
        } else if !keep.contains(&staged.version) {
            keep.push(staged.version);
        }
    }
    let keep_refs: Vec<&str> = keep.iter().map(String::as_str).collect();
    let pruned = prune_old_windows_versions(data_dir, &keep_refs);
    if pruned > 0 {
        debug!(pruned, "Pruned superseded Windows versions on launch");
    }
}

// The previous executable disappears when its version directory is pruned.
#[cfg(windows)]
fn refresh_windows_registration(data_dir: &Path, version: &str) -> bool {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let executable = data_dir
        .join("versions")
        .join(version)
        .join(WINDOWS_BINARY_NAME);
    let script = r#"
        $ErrorActionPreference = 'Stop'
        $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{DA1DA465-0C9F-417D-8F05-773258ED0C1D}_is1'
        Set-ItemProperty -LiteralPath $key -Name DisplayVersion -Value $env:USINE_VERSION
        Set-ItemProperty -LiteralPath $key -Name DisplayIcon -Value $env:USINE_EXE
        Set-Item -LiteralPath 'HKCU:\Software\Classes\usine-desktop\shell\open\command' -Value ('"' + $env:USINE_EXE + '" "%1"')
        $path = Join-Path ([Environment]::GetFolderPath('Programs')) 'Usine.lnk'
        if (Test-Path -LiteralPath $path) {
            $link = (New-Object -ComObject WScript.Shell).CreateShortcut($path)
            $link.TargetPath = $env:USINE_EXE
            $link.WorkingDirectory = Split-Path $env:USINE_EXE
            $link.Save()
        }
    "#;
    // Windows PowerShell expects UTF-16LE for -EncodedCommand.
    let encoded = STANDARD.encode(
        script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    let status = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded])
        .env("USINE_VERSION", version)
        .env("USINE_EXE", executable)
        .stdin(Stdio::null())
        .status();
    if !matches!(&status, Ok(exit) if exit.success()) {
        warn!(
            ?status,
            "Failed to refresh Windows installation registration"
        );
        return false;
    }
    true
}

/// Updates `install.json` to the staged Windows version and launches the staged executable when
/// running on Windows. It starts once this process ends.
pub fn handoff_apply_windows(
    data_dir: &Path,
    staged: &StagedUpdate,
    relaunch: bool,
) -> Result<(), PlatformError> {
    if !staged.staged_path.is_file() {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "staged Windows payload missing at {}",
            staged.staged_path.display()
        )));
    }
    save_windows_install_receipt(
        data_dir,
        &WindowsInstallReceipt {
            version: staged.version.clone(),
            channel: Some(staged.channel.clone()),
            sha256: Some(staged.sha256.clone()),
            registered: false,
        },
    )?;

    #[cfg(target_os = "windows")]
    {
        if relaunch {
            let (child, input) =
                spawn_successor(&mut Command::new(&staged.staged_path)).map_err(|source| {
                    PlatformError::Io {
                        path: staged.staged_path.clone(),
                        source,
                    }
                })?;
            // Open until this process ends.
            std::mem::forget(input);
            info!(
                child_pid = child.id(),
                version = %staged.version,
                "Spawned staged Windows desktop binary"
            );
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = relaunch;
        Err(PlatformError::UnsupportedPlatform(
            "Windows relaunch handoff requires Windows".to_owned(),
        ))
    }
}

fn remove_dir_best_effort(path: &Path) {
    if let Err(err) = remove_dir_if_exists(path) {
        warn!(path = %path.display(), error = %err, "Failed to clean up Windows staging directory");
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use crate::config::DesktopPaths;
    use crate::updater::platform::publish_staged_update;
    use crate::updater::policy::{PolicyDecision, StartInputs};
    use crate::updater::service::{UpdaterConfig, UpdaterService};
    use crate::updater::snapshot::UpdaterStatus;
    use crate::version_gate::{ApiContract, UpdateChannel};

    use super::*;

    #[test]
    fn detects_per_user_receipted_windows_install_vs_download_only_and_source() {
        let tmp = TempDir::new().expect("temp dir");
        let data_dir = tmp.path().join("AppDataLocal").join("usine-rune");
        let exe = data_dir.join("versions/0.10.0").join(WINDOWS_BINARY_NAME);
        fs::create_dir_all(exe.parent().expect("parent")).expect("create version dir");
        fs::write(&exe, b"MZ-binary").expect("write exe");

        // Without install.json receipt -> DownloadOnly.
        assert!(matches!(
            detect_install_source_from(&exe, &data_dir),
            InstallSource::DownloadOnly { .. }
        ));

        // With install.json receipt -> DirectAutoUpdate.
        save_windows_install_receipt(
            &data_dir,
            &WindowsInstallReceipt {
                version: "0.10.0".to_owned(),
                channel: Some("stable".to_owned()),
                sha256: None,
                registered: true,
            },
        )
        .expect("save receipt");
        assert_eq!(
            detect_install_source_from(&exe, &data_dir),
            InstallSource::DirectAutoUpdate
        );

        // With source-build marker -> SourceCheckout.
        fs::write(data_dir.join(SOURCE_BUILD_MARKER_FILE), b"").expect("marker");
        assert_eq!(
            detect_install_source_from(&exe, &data_dir),
            InstallSource::SourceCheckout
        );
        fs::remove_file(data_dir.join(SOURCE_BUILD_MARKER_FILE)).expect("rm marker");

        // Cargo build dir -> SourceCheckout.
        let cargo_exe = tmp
            .path()
            .join("target")
            .join("debug")
            .join(WINDOWS_BINARY_NAME);
        assert_eq!(
            detect_install_source_from(&cargo_exe, &data_dir),
            InstallSource::SourceCheckout
        );
    }

    fn request(tmp: &TempDir, names: &[&str]) -> StageRequest {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        let archive_path = tmp.path().join("update.zip");
        let mut zip = zip::ZipWriter::new(fs::File::create(&archive_path).unwrap());
        for &name in names {
            let options = SimpleFileOptions::default();
            if name == "link" {
                zip.add_symlink(name, WINDOWS_BINARY_NAME, options).unwrap();
            } else {
                zip.start_file(name, options).unwrap();
                zip.write_all(name.as_bytes()).unwrap();
            }
        }
        zip.finish().unwrap();
        StageRequest {
            archive_path,
            signature_bytes: None,
            version: "0.11.0".to_owned(),
            channel: "stable".to_owned(),
            sha256: "b".repeat(64),
            notes_url: None,
            needed_contract: ApiContract::parse("fedcba9876543210"),
            signing_team_id: None,
            linux_signing_key_hex: None,
            windows_publisher: None,
            check_notarized: false,
        }
    }

    #[test]
    fn rejects_missing_root_executable_and_unsafe_entries_without_staging_files() {
        for names in [
            vec!["sub/usine-rune.exe"],
            vec![WINDOWS_BINARY_NAME, r"..\outside"],
            vec![WINDOWS_BINARY_NAME, "sub/../outside"],
            vec![WINDOWS_BINARY_NAME, r"C:\outside"],
            vec![WINDOWS_BINARY_NAME, "/outside"],
            vec![WINDOWS_BINARY_NAME, "link"],
        ] {
            let tmp = TempDir::new().unwrap();
            let req = request(&tmp, &names);
            assert!(
                matches!(
                    stage_windows_update_in(tmp.path(), &req),
                    Err(PlatformError::InvalidStagedUpdate(_))
                ),
                "{names:?}"
            );
            assert_eq!(
                fs::read_dir(tmp.path().join("versions")).unwrap().count(),
                0
            );
        }
    }

    #[test]
    fn configured_publisher_rejects_unsigned_executable_before_replacing_a_version() {
        let tmp = TempDir::new().unwrap();
        let mut req = request(&tmp, &[WINDOWS_BINARY_NAME]);
        req.windows_publisher = Some("Test publisher".to_owned());
        let versions = tmp.path().join("versions");
        let existing = versions.join(&req.version);
        fs::create_dir_all(&existing).unwrap();
        fs::write(existing.join(WINDOWS_BINARY_NAME), b"previous").unwrap();

        assert!(matches!(
            stage_windows_update_in(tmp.path(), &req),
            Err(PlatformError::Verify(_))
        ));
        assert_eq!(
            fs::read(existing.join(WINDOWS_BINARY_NAME)).unwrap(),
            b"previous"
        );
        assert_eq!(fs::read_dir(versions).unwrap().count(), 1);
    }

    #[test]
    fn launching_either_version_before_handoff_skips_registration() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path();
        let obsolete = data_dir.join("versions/0.9.0");
        let installed = data_dir.join("versions/0.10.0");
        fs::create_dir_all(&obsolete).unwrap();
        fs::create_dir_all(&installed).unwrap();
        save_windows_install_receipt(
            data_dir,
            &WindowsInstallReceipt {
                version: "0.10.0".to_owned(),
                channel: Some("stable".to_owned()),
                sha256: None,
                registered: true,
            },
        )
        .unwrap();
        let req = request(&tmp, &[WINDOWS_BINARY_NAME]);
        let staged = stage_windows_update_in(data_dir, &req).unwrap();
        let updates_dir = tmp.path().join("updates");
        publish_staged_update(&updates_dir, &staged).unwrap();

        finish_on_launch_with(data_dir, "0.10.0", &updates_dir, |_, _| {
            panic!("a pending update must not trigger registration on launch")
        });
        assert!(!obsolete.exists());
        assert!(installed.is_dir());
        assert!(staged.staged_path.is_file());
        assert_eq!(load_staged_receipt(&updates_dir).as_ref(), Some(&staged));

        finish_on_launch_with(data_dir, &staged.version, &updates_dir, |_, _| {
            panic!("the staged version must not take over registration before handoff")
        });
        assert!(installed.is_dir());
        assert!(staged.staged_path.is_file());
        assert!(load_staged_receipt(&updates_dir).is_none());
    }

    #[test]
    fn download_only_launch_cleans_up_without_registering_the_staged_version() {
        let tmp = TempDir::new().unwrap();
        let obsolete = tmp.path().join("versions/0.10.0");
        fs::create_dir_all(&obsolete).unwrap();
        let req = request(&tmp, &[WINDOWS_BINARY_NAME]);
        let staged = stage_windows_update_in(tmp.path(), &req).unwrap();
        let updates_dir = tmp.path().join("updates");
        publish_staged_update(&updates_dir, &staged).unwrap();

        finish_on_launch_with(tmp.path(), &staged.version, &updates_dir, |_, _| {
            panic!("a download-only copy must not change registration")
        });
        assert!(!obsolete.exists());
        assert!(staged.staged_path.is_file());
        assert!(load_staged_receipt(&updates_dir).is_none());
    }

    #[test]
    fn stages_windows_payload_and_keeps_previous_version_until_registration_succeeds() {
        let tmp = TempDir::new().expect("temp dir");
        let data_dir = tmp.path().join("data");
        let server = "resources/server/dist/main.js";
        let req = request(&tmp, &[WINDOWS_BINARY_NAME, server]);
        let updates_dir = tmp.path().join("updates");
        fs::create_dir_all(data_dir.join("versions/0.9.0")).expect("old version");
        let staged = stage_windows_update_in(&data_dir, &req).expect("stage windows");
        publish_staged_update(&updates_dir, &staged).expect("publish");
        let receipt = load_staged_receipt(&updates_dir).expect("staged receipt");
        let needed = receipt.needed_contract.map(String::from);
        assert_eq!(needed.as_deref(), Some("fedcba9876543210"));

        let version = data_dir.join("versions/0.11.0");
        assert_eq!(staged.staged_path, version.join(WINDOWS_BINARY_NAME));
        assert_eq!(
            fs::read_to_string(&staged.staged_path).unwrap(),
            WINDOWS_BINARY_NAME
        );
        assert_eq!(fs::read_to_string(version.join(server)).unwrap(), server);
        save_windows_install_receipt(
            &data_dir,
            &WindowsInstallReceipt {
                version: staged.version.clone(),
                channel: Some(staged.channel.clone()),
                sha256: Some(staged.sha256.clone()),
                registered: false,
            },
        )
        .unwrap();

        finish_on_launch_with(&data_dir, &req.version, &updates_dir, |_, _| false);
        assert!(data_dir.join("versions/0.9.0").is_dir());
        assert_eq!(load_staged_receipt(&updates_dir), Some(staged));

        finish_on_launch_with(&data_dir, &req.version, &updates_dir, |_, _| true);
        assert!(!data_dir.join("versions/0.9.0").exists());
        assert!(data_dir.join("versions/0.11.0").exists());
        assert!(load_staged_receipt(&updates_dir).is_none());
    }

    /// The app `version` of Stable, where each check fails at once.
    fn updater(root: &Path, updates_dir: &Path, version: &str) -> std::sync::Arc<UpdaterService> {
        let mut paths = DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        );
        paths.updates_dir = updates_dir.to_owned();
        let inputs = StartInputs {
            headless: false,
            smoke_test: false,
            rooted_scratch: false,
            disabled_by_env: false,
            disabled_by_os_policy: false,
        };
        let config = UpdaterConfig {
            manifest_base_url: "http://127.0.0.1:1".to_owned(),
            build_channel: "stable".to_owned(),
            client_version: version.to_owned(),
            install_source: InstallSource::DirectAutoUpdate,
            policy: PolicyDecision::Allowed,
            allow_http_loopback: true,
            ..UpdaterConfig::from_environment(&paths, Some(UpdateChannel::Stable), inputs)
        };
        std::sync::Arc::new(UpdaterService::new(config).expect("service"))
    }

    /// Catches a cleanup that removes the executable that the shortcut still opens, after a channel
    /// switch or another staging, or after a launch that couldn't read or save the receipt.
    #[tokio::test]
    async fn a_failed_registration_is_retried_after_a_channel_switch_and_another_staging() {
        for switched_before_launch in [true, false] {
            let tmp = TempDir::new().unwrap();
            let data_dir = tmp.path().join("data");
            let updates_dir = tmp.path().join("updates");
            let shortcut_target = data_dir.join("versions/0.9.0");
            fs::create_dir_all(&shortcut_target).unwrap();
            let mut req = request(&tmp, &[WINDOWS_BINARY_NAME]);
            let running = stage_windows_update_in(&data_dir, &req).unwrap();
            publish_staged_update(&updates_dir, &running).unwrap();
            // Without a relaunch, only Windows reports success.
            let handoff = handoff_apply_windows(&data_dir, &running, false);
            assert_eq!(handoff.is_ok(), cfg!(windows));
            let receipt = data_dir.join(WINDOWS_INSTALL_RECEIPT_FILE);
            if switched_before_launch {
                // The shortcut opens the earlier version once more, and its switch drops the
                // staged receipt before the installed version ever runs.
                let earlier = updater(tmp.path(), &updates_dir, "0.9.0");
                earlier.switch_channel(UpdateChannel::Next).await;
                assert_eq!(load_staged_receipt(&updates_dir), None);
            } else {
                // The receipt that the handoff of an earlier app writes.
                let earlier = r#"{"version":"0.11.0","channel":"stable","sha256":"b"}"#;
                fs::write(&receipt, earlier).unwrap();
            }
            let intact = fs::read(&receipt).unwrap();
            // A directory in place of the receipt fails each read and write on every platform.
            let block_receipt = || {
                fs::remove_file(&receipt).unwrap();
                fs::create_dir_all(receipt.join("blocked")).unwrap();
            };
            let restore_receipt = || {
                fs::remove_dir_all(&receipt).unwrap();
                fs::write(&receipt, &intact).unwrap();
            };
            let launch = |registers: bool| {
                let mut tried = false;
                finish_on_launch_with(&data_dir, &running.version, &updates_dir, |_, version| {
                    assert_eq!(version, running.version);
                    tried = true;
                    registers
                });
                tried
            };
            // Nothing can be saved during the first launch.
            finish_on_launch_with(&data_dir, &running.version, &updates_dir, |_, _| {
                block_receipt();
                false
            });
            restore_receipt();

            let service = updater(tmp.path(), &updates_dir, &running.version);
            let switched = service.switch_channel(UpdateChannel::Next).await;
            assert!(matches!(switched.status, UpdaterStatus::Error { .. }));
            assert_eq!(load_staged_receipt(&updates_dir), None);
            assert!(launch(false), "after the switch");
            assert!(shortcut_target.is_dir());

            block_receipt();
            assert!(!launch(true), "an unreadable receipt names no version");
            assert!(shortcut_target.is_dir());
            restore_receipt();
            fs::write(&receipt, "{").unwrap();
            assert!(!launch(true), "an invalid receipt names no version");
            assert!(shortcut_target.is_dir());
            fs::write(&receipt, &intact).unwrap();

            req.version = "0.12.0-next.1".to_owned();
            req.channel = "next".to_owned();
            let next = stage_windows_update_in(&data_dir, &req).unwrap();
            publish_staged_update(&updates_dir, &next).unwrap();
            assert!(launch(false), "after the staging");
            assert!(shortcut_target.is_dir());
            // The shortcut opens the earlier version, which must not remove itself or the others.
            finish_on_launch_with(&data_dir, "0.10.0", &updates_dir, |_, _| {
                panic!("only the installed version registers itself")
            });
            assert!(shortcut_target.is_dir());

            assert!(launch(true));
            assert!(!shortcut_target.exists());
            assert!(running.staged_path.is_file());
            assert!(next.staged_path.is_file());
            assert_eq!(load_staged_receipt(&updates_dir), Some(next));
            assert!(!launch(true), "a registered version registers again");
        }
    }
}
