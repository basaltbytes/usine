//! Linux user-local versioned layout, package-manager detection, Ed25519 staging, and atomic symlink switching.

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::config::atomic_write;
use crate::updater::platform::{
    PlatformError, StageRequest, StagedUpdate, clear_staged_receipt, is_cargo_target_exe,
    is_dir_writable, load_staged_receipt, save_staged_receipt,
};
use crate::updater::policy::InstallSource;
use crate::updater::protocol::is_version_name;
use crate::updater::verify::verify_linux_ed25519;

/// Binary filename installed inside `<data_dir>/versions/<version>/`.
pub const LINUX_BINARY_NAME: &str = "usine-rune";

/// Receipt file marking a user-local auto-updatable Linux installation.
pub const LINUX_INSTALL_RECEIPT_FILE: &str = "install.json";

/// Marker file indicating a source build that must not auto-update.
pub const SOURCE_BUILD_MARKER_FILE: &str = "source-build";

/// Symlink inside `<data_dir>` pointing to `versions/<active_version>`.
pub const CURRENT_SYMLINK_NAME: &str = "current";

/// Receipt persisted at `<data_dir>/install.json` for user-local Linux installs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinuxInstallReceipt {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

/// Loads `<data_dir>/install.json` if present and valid JSON.
pub fn load_linux_install_receipt(data_dir: &Path) -> Option<LinuxInstallReceipt> {
    let path = data_dir.join(LINUX_INSTALL_RECEIPT_FILE);
    let raw = fs::read_to_string(&path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Persists `<data_dir>/install.json` atomically.
pub fn save_linux_install_receipt(
    data_dir: &Path,
    receipt: &LinuxInstallReceipt,
) -> Result<(), PlatformError> {
    let path = data_dir.join(LINUX_INSTALL_RECEIPT_FILE);
    let bytes = serde_json::to_vec_pretty(receipt).map_err(|source| PlatformError::Json {
        path: path.clone(),
        source,
    })?;
    atomic_write(&path, &bytes)?;
    Ok(())
}

/// Detects the Linux installation source using real system package-manager probes.
pub fn detect_install_source_linux(exe: &Path, data_dir: &Path) -> InstallSource {
    detect_install_source_from(exe, data_dir, probe_linux_package_manager)
}

/// Pure/testable Linux installation-source detector with an injectable package-manager probe.
pub fn detect_install_source_from<F>(exe: &Path, data_dir: &Path, pkg_probe: F) -> InstallSource
where
    F: FnOnce(&Path) -> Option<InstallSource>,
{
    let canonical_exe = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    if is_nix_store_path(exe) || is_nix_store_path(&canonical_exe) {
        return InstallSource::PackageManager {
            kind: "nix".to_owned(),
            display_name: "Nix".to_owned(),
            update_command: None,
        };
    }

    if has_source_build_marker(exe, data_dir) || is_cargo_target_exe(&canonical_exe) {
        return InstallSource::SourceCheckout;
    }

    let versions_dir = data_dir.join("versions");
    let canonical_versions =
        fs::canonicalize(&versions_dir).unwrap_or_else(|_| versions_dir.clone());
    let has_receipt = load_linux_install_receipt(data_dir).is_some();
    let in_versions_layout = exe.starts_with(&versions_dir)
        || canonical_exe.starts_with(&canonical_versions)
        || exe == data_dir.join(CURRENT_SYMLINK_NAME).join(LINUX_BINARY_NAME);

    if has_receipt && in_versions_layout {
        if is_dir_writable(&versions_dir) {
            return InstallSource::DirectAutoUpdate;
        }
        return InstallSource::DownloadOnly {
            reason: "Your usine installation directory is read-only and cannot be updated automatically.".to_owned(),
        };
    }

    if let Some(pkg) = pkg_probe(&canonical_exe) {
        return pkg;
    }

    InstallSource::DownloadOnly {
        reason: "Install using the official Linux installer to enable automatic updates."
            .to_owned(),
    }
}

fn is_nix_store_path(path: &Path) -> bool {
    path.starts_with("/nix/store")
}

fn has_source_build_marker(exe: &Path, data_dir: &Path) -> bool {
    exe.parent()
        .is_some_and(|parent| parent.join(SOURCE_BUILD_MARKER_FILE).exists())
        || data_dir.join(SOURCE_BUILD_MARKER_FILE).exists()
}

fn probe_linux_package_manager(exe: &Path) -> Option<InstallSource> {
    #[cfg(target_os = "linux")]
    {
        if command_succeeds("dpkg-query", &["-S"], exe) {
            return Some(InstallSource::PackageManager {
                kind: "deb".to_owned(),
                display_name: "APT / dpkg".to_owned(),
                update_command: Some("sudo apt update && sudo apt upgrade usine".to_owned()),
            });
        }
        if command_succeeds("rpm", &["-qf"], exe) {
            return Some(InstallSource::PackageManager {
                kind: "rpm".to_owned(),
                display_name: "RPM / DNF".to_owned(),
                update_command: Some("sudo dnf upgrade usine".to_owned()),
            });
        }
        if command_succeeds("pacman", &["-Qo"], exe) {
            return Some(InstallSource::PackageManager {
                kind: "pacman".to_owned(),
                display_name: "Pacman".to_owned(),
                update_command: None,
            });
        }
        None
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = exe;
        None
    }
}

#[cfg(target_os = "linux")]
fn command_succeeds(program: &str, args: &[&str], target: &Path) -> bool {
    Command::new(program)
        .args(args)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// Verifies Ed25519 signature and stages a Linux update into `<data_dir>/versions/<version>`.
pub fn stage_linux_update_in(
    data_dir: &Path,
    req: &StageRequest,
) -> Result<StagedUpdate, PlatformError> {
    if !is_version_name(&req.version) {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "unsafe version `{}`",
            req.version
        )));
    }

    let pub_key = req
        .linux_signing_key_hex
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .ok_or_else(|| {
            PlatformError::InvalidStagedUpdate(
                "missing compile-time Linux Ed25519 signing public key".to_owned(),
            )
        })?;
    let sig_bytes = req.signature_bytes.as_deref().ok_or_else(|| {
        PlatformError::InvalidStagedUpdate("missing detached Linux Ed25519 signature".to_owned())
    })?;
    verify_linux_ed25519(&req.sha256, sig_bytes, pub_key)?;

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

    let extract_result = install_archive_into_dir(&req.archive_path, &temp_dir);
    let binary_path = match extract_result {
        Ok(path) => path,
        Err(err) => {
            remove_dir_best_effort(&temp_dir);
            return Err(err);
        }
    };

    #[cfg(unix)]
    {
        if let Err(source) = fs::set_permissions(&binary_path, fs::Permissions::from_mode(0o755)) {
            remove_dir_best_effort(&temp_dir);
            return Err(PlatformError::Io {
                path: binary_path,
                source,
            });
        }
    }

    let final_version_dir = versions_dir.join(&req.version);
    if final_version_dir.exists() {
        fs::remove_dir_all(&final_version_dir).map_err(|source| PlatformError::Io {
            path: final_version_dir.clone(),
            source,
        })?;
    }
    if let Err(source) = fs::rename(&temp_dir, &final_version_dir) {
        remove_dir_best_effort(&temp_dir);
        return Err(PlatformError::Io {
            path: final_version_dir,
            source,
        });
    }

    let staged_binary = final_version_dir.join(
        binary_path
            .file_name()
            .unwrap_or_else(|| OsStr::new(LINUX_BINARY_NAME)),
    );
    let receipt = StagedUpdate {
        version: req.version.clone(),
        channel: req.channel.clone(),
        sha256: req.sha256.clone(),
        staged_path: staged_binary,
        installed_path: data_dir.join(CURRENT_SYMLINK_NAME),
        staged_at: Utc::now().to_rfc3339(),
        notes_url: req.notes_url.clone(),
    };
    save_staged_receipt(&req.updates_dir, &receipt)?;

    info!(
        version = %req.version,
        dir = %final_version_dir.display(),
        "Staged verified Linux update"
    );
    Ok(receipt)
}

fn install_archive_into_dir(archive: &Path, dest: &Path) -> Result<PathBuf, PlatformError> {
    let name = archive
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if name.ends_with(".tar.gz") || name.ends_with(".tgz") || is_gzip_file(archive) {
        let output = Command::new("tar")
            .args(["-xzf"])
            .arg(archive)
            .args(["-C"])
            .arg(dest)
            .stdin(Stdio::null())
            .output()
            .map_err(|source| PlatformError::Io {
                path: PathBuf::from("tar"),
                source,
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(PlatformError::CommandFailed {
                program: "tar".to_owned(),
                detail: if stderr.is_empty() {
                    format!("exited with {}", output.status)
                } else {
                    stderr
                },
            });
        }
        find_linux_binary(dest)
    } else {
        let dest_bin = dest.join(LINUX_BINARY_NAME);
        fs::copy(archive, &dest_bin).map_err(|source| PlatformError::Io {
            path: dest_bin.clone(),
            source,
        })?;
        Ok(dest_bin)
    }
}

fn is_gzip_file(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 2];
    file.read_exact(&mut magic).is_ok() && magic == [0x1f, 0x8b]
}

fn find_linux_binary(dir: &Path) -> Result<PathBuf, PlatformError> {
    let direct = dir.join(LINUX_BINARY_NAME);
    if direct.is_file() {
        return Ok(direct);
    }
    let entries = fs::read_dir(dir).map_err(|source| PlatformError::Io {
        path: dir.to_path_buf(),
        source,
    })?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let nested = path.join(LINUX_BINARY_NAME);
            if nested.is_file() {
                let target = dir.join(LINUX_BINARY_NAME);
                fs::rename(&nested, &target).map_err(|source| PlatformError::Io {
                    path: target.clone(),
                    source,
                })?;
                return Ok(target);
            }
        }
    }
    Err(PlatformError::InvalidStagedUpdate(format!(
        "extracted archive in {} did not contain `{LINUX_BINARY_NAME}`",
        dir.display()
    )))
}

/// Atomically switches `<data_dir>/current` to `versions/<version>` and updates `install.json`.
pub fn activate_linux_version(
    data_dir: &Path,
    version: &str,
    channel: &str,
    sha256: &str,
) -> Result<PathBuf, PlatformError> {
    if !is_version_name(version) {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "unsafe version `{version}`"
        )));
    }
    let version_dir = data_dir.join("versions").join(version);
    let binary = version_dir.join(LINUX_BINARY_NAME);
    if !binary.is_file() {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "staged Linux binary missing at {}",
            binary.display()
        )));
    }

    #[cfg(unix)]
    {
        let temp_link = data_dir.join(format!(".current-{}", Uuid::new_v4().simple()));
        let rel_target = PathBuf::from("versions").join(version);
        symlink(&rel_target, &temp_link).map_err(|source| PlatformError::Io {
            path: temp_link.clone(),
            source,
        })?;
        let current_link = data_dir.join(CURRENT_SYMLINK_NAME);
        if let Err(source) = fs::rename(&temp_link, &current_link) {
            if let Err(rm_err) = fs::remove_file(&temp_link) {
                debug!(
                    path = %temp_link.display(),
                    error = %rm_err,
                    "Failed to remove temp symlink"
                );
            }
            return Err(PlatformError::Io {
                path: current_link,
                source,
            });
        }

        save_linux_install_receipt(
            data_dir,
            &LinuxInstallReceipt {
                version: version.to_owned(),
                channel: Some(channel.to_owned()),
                sha256: Some(sha256.to_owned()),
            },
        )?;
        Ok(current_link.join(LINUX_BINARY_NAME))
    }

    #[cfg(not(unix))]
    {
        let _ = (channel, sha256);
        Err(PlatformError::UnsupportedPlatform(
            "Linux symlink activation requires a Unix platform".to_owned(),
        ))
    }
}

/// Removes old directories under `<data_dir>/versions/` not listed in `keep_versions`.
pub fn prune_old_linux_versions(data_dir: &Path, keep_versions: &[&str]) -> usize {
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

/// Cleans up old Linux versions and stale staging receipts after launching the active version.
pub fn finish_on_launch_linux(data_dir: &Path, current_version: &str, updates_dir: &Path) {
    let mut keep = vec![current_version.to_owned()];
    if let Some(receipt) = load_linux_install_receipt(data_dir)
        && !keep.contains(&receipt.version)
    {
        keep.push(receipt.version);
    }
    if let Some(staged) = load_staged_receipt(updates_dir) {
        if staged.version == current_version || !staged.staged_path.is_file() {
            clear_staged_receipt(updates_dir);
        } else if !keep.contains(&staged.version) {
            keep.push(staged.version);
        }
    }
    let keep_refs: Vec<&str> = keep.iter().map(String::as_str).collect();
    let pruned = prune_old_linux_versions(data_dir, &keep_refs);
    if pruned > 0 {
        debug!(pruned, "Pruned superseded Linux versions on launch");
    }
}

/// Activates the staged Linux version via atomic symlink switch and optionally spawns the new binary.
pub fn handoff_apply_linux(
    data_dir: &Path,
    staged: &StagedUpdate,
    relaunch: bool,
) -> Result<(), PlatformError> {
    let active_bin =
        activate_linux_version(data_dir, &staged.version, &staged.channel, &staged.sha256)?;
    if relaunch {
        let child = Command::new(&active_bin)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|source| PlatformError::Io {
                path: active_bin,
                source,
            })?;
        info!(
            child_pid = child.id(),
            version = %staged.version,
            "Spawned updated Linux desktop binary"
        );
    }
    Ok(())
}

fn remove_dir_best_effort(path: &Path) {
    if let Err(err) = fs::remove_dir_all(path)
        && err.kind() != io::ErrorKind::NotFound
    {
        warn!(path = %path.display(), error = %err, "Failed to clean up Linux staging directory");
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    #[cfg(unix)]
    use ring::rand::SystemRandom;
    #[cfg(unix)]
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use tempfile::TempDir;

    #[cfg(unix)]
    use crate::updater::verify::{encode_hex_lower, linux_signature_payload, sha256_hex};

    use super::*;

    #[test]
    fn detects_nix_source_build_user_local_and_package_managers() {
        let tmp = TempDir::new().expect("temp dir");
        let data_dir = tmp.path().join("data");
        fs::create_dir_all(data_dir.join("versions/0.10.0")).expect("versions dir");

        // /nix/store -> Nix PackageManager
        let nix = detect_install_source_from(
            Path::new("/nix/store/abc123-usine-0.10.0/bin/usine-rune"),
            &data_dir,
            |_| None,
        );
        assert!(matches!(
            nix,
            InstallSource::PackageManager { ref kind, .. } if kind == "nix"
        ));

        // User-local versioned layout with install.json -> DirectAutoUpdate
        let bin = data_dir.join("versions/0.10.0/usine-rune");
        fs::write(&bin, b"elf").expect("write bin");
        save_linux_install_receipt(
            &data_dir,
            &LinuxInstallReceipt {
                version: "0.10.0".to_owned(),
                channel: Some("stable".to_owned()),
                sha256: None,
            },
        )
        .expect("write receipt");
        assert_eq!(
            detect_install_source_from(&bin, &data_dir, |_| None),
            InstallSource::DirectAutoUpdate
        );

        // source-build marker overrides direct auto-update
        fs::write(data_dir.join(SOURCE_BUILD_MARKER_FILE), b"").expect("marker");
        assert_eq!(
            detect_install_source_from(&bin, &data_dir, |_| None),
            InstallSource::SourceCheckout
        );
        fs::remove_file(data_dir.join(SOURCE_BUILD_MARKER_FILE)).expect("remove marker");

        // Package manager probe hit -> PackageManager
        let usr_bin = tmp.path().join("usr-bin-usine");
        fs::write(&usr_bin, b"elf").expect("write usr bin");
        let deb = detect_install_source_from(&usr_bin, &data_dir, |_| {
            Some(InstallSource::PackageManager {
                kind: "deb".to_owned(),
                display_name: "APT / dpkg".to_owned(),
                update_command: Some("sudo apt upgrade usine".to_owned()),
            })
        });
        assert!(matches!(
            deb,
            InstallSource::PackageManager { ref kind, .. } if kind == "deb"
        ));

        // Fallback -> DownloadOnly
        assert!(matches!(
            detect_install_source_from(&usr_bin, &data_dir, |_| None),
            InstallSource::DownloadOnly { .. }
        ));
    }

    #[cfg(unix)]
    #[test]
    fn stages_with_ed25519_switches_symlink_atomically_and_prunes_old_versions() {
        let tmp = TempDir::new().expect("temp dir");
        let data_dir = tmp.path().join("data");
        let updates_dir = tmp.path().join("updates");

        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).expect("keypair");
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).expect("load keypair");
        let pub_hex = encode_hex_lower(kp.public_key().as_ref());

        // Pre-seed two old versions.
        fs::create_dir_all(data_dir.join("versions/0.8.0")).expect("0.8.0");
        fs::create_dir_all(data_dir.join("versions/0.9.0")).expect("0.9.0");

        let binary_bytes = b"#!/bin/sh\necho usine-0.10.0\n";
        let archive = tmp.path().join("usine-rune");
        fs::write(&archive, binary_bytes).expect("write archive");
        let sha = sha256_hex(binary_bytes);
        let sig = kp.sign(linux_signature_payload(&sha).as_bytes());

        // Tampered signature must fail closed without creating version dir.
        let mut bad_sig = sig.as_ref().to_vec();
        bad_sig[0] ^= 0xff;
        assert!(
            stage_linux_update_in(
                &data_dir,
                &StageRequest {
                    archive_path: archive.clone(),
                    signature_bytes: Some(bad_sig),
                    version: "0.10.0".to_owned(),
                    channel: "stable".to_owned(),
                    sha256: sha.clone(),
                    notes_url: None,
                    updates_dir: updates_dir.clone(),
                    signing_team_id: None,
                    linux_signing_key_hex: Some(pub_hex.clone()),
                    windows_publisher: None,
                    check_notarized: false,
                },
            )
            .is_err()
        );
        assert!(!data_dir.join("versions/0.10.0").exists());

        // Valid signature stages into versions/0.10.0 and writes receipt.
        let staged = stage_linux_update_in(
            &data_dir,
            &StageRequest {
                archive_path: archive,
                signature_bytes: Some(sig.as_ref().to_vec()),
                version: "0.10.0".to_owned(),
                channel: "stable".to_owned(),
                sha256: sha.clone(),
                notes_url: None,
                updates_dir: updates_dir.clone(),
                signing_team_id: None,
                linux_signing_key_hex: Some(pub_hex),
                windows_publisher: None,
                check_notarized: false,
            },
        )
        .expect("stage valid linux update");
        assert!(staged.staged_path.is_file());
        let mode = fs::metadata(&staged.staged_path)
            .expect("metadata")
            .permissions()
            .mode();
        assert_ne!(mode & 0o111, 0, "staged binary must be executable");

        // Atomic symlink switch activates 0.10.0 and writes install.json.
        let active =
            activate_linux_version(&data_dir, "0.10.0", "stable", &sha).expect("activate 0.10.0");
        assert_eq!(active, data_dir.join("current/usine-rune"));
        assert_eq!(
            fs::read_link(data_dir.join("current")).expect("read_link"),
            PathBuf::from("versions/0.10.0")
        );
        let receipt = load_linux_install_receipt(&data_dir).expect("install receipt");
        assert_eq!(receipt.version, "0.10.0");

        // Launch cleanup on 0.10.0 prunes 0.8.0 and 0.9.0 and clears staged receipt.
        finish_on_launch_linux(&data_dir, "0.10.0", &updates_dir);
        assert!(!data_dir.join("versions/0.8.0").exists());
        assert!(!data_dir.join("versions/0.9.0").exists());
        assert!(data_dir.join("versions/0.10.0").exists());
        assert!(load_staged_receipt(&updates_dir).is_none());
    }
}
