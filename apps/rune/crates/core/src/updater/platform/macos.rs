//! macOS `.app` bundle detection, sibling staging, launch cleanup, and detached `--apply-update` swap.

use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use chrono::Utc;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::updater::platform::helper::{ApplyHelper, RELAUNCH_ATTEMPTS};
use crate::updater::platform::predecessor::wait_for_app_exit;
use crate::updater::platform::{
    PlatformError, StageRequest, StagedUpdate, clear_staged_receipt, is_dir_writable,
    load_staged_receipt,
};
use crate::updater::policy::InstallSource;
use crate::updater::protocol::is_version_name;
use crate::updater::verify::{MACOS_BUNDLE_ID, verify_macos_bundle};
use crate::version_gate::{BUILD_CHANNEL, CLIENT_VERSION};

/// Prefix for sibling staging directories beside the installed `.app` bundle.
pub const MACOS_STAGING_PREFIX: &str = ".usine-update-";

/// Prefix for sibling backup bundles created during the two-step atomic swap.
pub const MACOS_BACKUP_PREFIX: &str = ".usine-update-prev-";

/// CLI flag invoking the detached same-volume bundle swap helper.
pub const APPLY_UPDATE_FLAG: &str = "--apply-update";

const LSREGISTER_PATH: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/// Extracts the enclosing `.app` bundle path when `exe` is `<App>.app/Contents/MacOS/<binary>`
/// with a valid `Contents/Info.plist`.
pub fn installed_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    if !contents_dir.join("Info.plist").is_file() {
        return None;
    }
    let bundle = contents_dir.parent()?;
    let is_app = bundle
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
    is_app.then(|| bundle.to_path_buf())
}

/// Returns whether `path` resides inside a macOS Gatekeeper App Translocation mount.
pub fn is_app_translocated(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .contains("AppTranslocation")
    })
}

/// Returns whether `bundle` appears to be managed by Homebrew Cask (`Caskroom`).
pub fn is_homebrew_cask_bundle(bundle: &Path) -> bool {
    if path_contains_caskroom(bundle) {
        return true;
    }
    if let Ok(target) = fs::read_link(bundle)
        && path_contains_caskroom(&target)
    {
        return true;
    }
    if let Ok(canonical) = fs::canonicalize(bundle)
        && path_contains_caskroom(&canonical)
    {
        return true;
    }
    false
}

fn path_contains_caskroom(path: &Path) -> bool {
    path.components()
        .any(|c| c.as_os_str().to_string_lossy() == "Caskroom")
}

/// Returns whether `bundle` can be replaced atomically in-place without `unsafe` syscalls.
///
/// Rejects AppTranslocation paths and probes writability of both `bundle.parent()` (needed for
/// same-volume staging and rename) and `bundle` itself using temporary probe files.
pub fn is_replaceable(bundle: &Path) -> bool {
    if is_app_translocated(bundle) {
        return false;
    }
    if !bundle.is_dir() || !bundle.join("Contents").join("Info.plist").is_file() {
        return false;
    }
    let Some(parent) = bundle.parent() else {
        return false;
    };
    is_dir_writable(parent) && is_dir_writable(bundle)
}

/// Classifies a macOS installation from its executable path.
pub fn detect_install_source_from_exe(exe: &Path) -> InstallSource {
    let Some(bundle) = installed_bundle_from_exe(exe) else {
        return InstallSource::SourceCheckout;
    };
    if is_homebrew_cask_bundle(&bundle) {
        return InstallSource::PackageManager {
            kind: "brew".to_owned(),
            display_name: "Homebrew".to_owned(),
            update_command: Some("brew upgrade --cask basaltbytes/tap/usine".to_owned()),
        };
    }
    if is_app_translocated(&bundle) {
        return InstallSource::DownloadOnly {
            reason: "Move Usine.app to Applications to enable automatic updates.".to_owned(),
        };
    }
    if is_replaceable(&bundle) {
        InstallSource::DirectAutoUpdate
    } else {
        InstallSource::DownloadOnly {
            reason: "Usine.app is in a read-only location and cannot be updated automatically."
                .to_owned(),
        }
    }
}

/// Unpacks a macOS release `.zip` archive into `dest` using `/usr/bin/ditto -x -k`, preserving
/// symlinks, extended attributes, and code-signing metadata.
pub fn unpack_zip(archive: &Path, dest: &Path) -> Result<(), PlatformError> {
    fs::create_dir_all(dest).map_err(|source| PlatformError::Io {
        path: dest.to_path_buf(),
        source,
    })?;

    #[cfg(target_os = "macos")]
    {
        let output = Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(archive)
            .arg(dest)
            .stdin(Stdio::null())
            .output()
            .map_err(|source| PlatformError::Io {
                path: PathBuf::from("/usr/bin/ditto"),
                source,
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(PlatformError::CommandFailed {
                program: "/usr/bin/ditto".to_owned(),
                detail: if stderr.is_empty() {
                    format!("exited with {}", output.status)
                } else {
                    stderr
                },
            });
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = archive;
        Err(PlatformError::UnsupportedPlatform(
            "ditto zip extraction requires macOS".to_owned(),
        ))
    }
}

/// Finds the extracted `.app` bundle inside `dir`, preferring `Usine.app`.
pub fn find_app_bundle_in_dir(dir: &Path) -> Result<PathBuf, PlatformError> {
    let preferred = dir.join("Usine.app");
    if preferred.is_dir() && preferred.join("Contents").join("Info.plist").is_file() {
        return Ok(preferred);
    }

    let entries = fs::read_dir(dir).map_err(|source| PlatformError::Io {
        path: dir.to_path_buf(),
        source,
    })?;
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|source| PlatformError::Io {
            path: dir.to_path_buf(),
            source,
        })?;
        let path = entry.path();
        let is_app = path
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
        if is_app && path.is_dir() && path.join("Contents").join("Info.plist").is_file() {
            found.push(path);
        }
    }

    match found.len() {
        1 => Ok(found.swap_remove(0)),
        0 => Err(PlatformError::InvalidStagedUpdate(format!(
            "no valid .app bundle found in {}",
            dir.display()
        ))),
        count => Err(PlatformError::InvalidStagedUpdate(format!(
            "expected 1 .app bundle in {}, found {count}",
            dir.display()
        ))),
    }
}

/// Stages and verifies a macOS `.zip` update beside `installed_bundle` on the same volume.
///
/// Unpacks into `<parent>/.usine-update-<version>`, verifies `Info.plist` and code signatures, and
/// leaves the `.usine-update-*` directories of other versions in place.
pub fn stage_macos_update_for_bundle(
    installed_bundle: &Path,
    req: &StageRequest,
) -> Result<StagedUpdate, PlatformError> {
    if !is_version_name(&req.version) {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "unsafe version `{}`",
            req.version
        )));
    }
    if !is_replaceable(installed_bundle) {
        return Err(PlatformError::NotReplaceable(format!(
            "bundle {} is not writable or is translocated",
            installed_bundle.display()
        )));
    }

    let parent = installed_bundle.parent().ok_or_else(|| {
        PlatformError::NotReplaceable("installed bundle has no parent directory".to_owned())
    })?;
    let staging_dir = parent.join(format!("{MACOS_STAGING_PREFIX}{}", req.version));
    if staging_dir.exists() {
        fs::remove_dir_all(&staging_dir).map_err(|source| PlatformError::Io {
            path: staging_dir.clone(),
            source,
        })?;
    }

    if let Err(err) = unpack_zip(&req.archive_path, &staging_dir) {
        remove_dir_best_effort(&staging_dir);
        return Err(err);
    }

    let staged_app = match find_app_bundle_in_dir(&staging_dir) {
        Ok(app) => app,
        Err(err) => {
            remove_dir_best_effort(&staging_dir);
            return Err(err);
        }
    };

    if let Err(err) = verify_macos_bundle(
        &staged_app,
        &req.version,
        MACOS_BUNDLE_ID,
        req.signing_team_id.as_deref(),
        req.check_notarized,
    ) {
        remove_dir_best_effort(&staging_dir);
        return Err(PlatformError::Verify(err));
    }

    let receipt = StagedUpdate {
        version: req.version.clone(),
        channel: req.channel.clone(),
        sha256: req.sha256.clone(),
        staged_path: staged_app,
        installed_path: installed_bundle.to_path_buf(),
        staged_at: Utc::now().to_rfc3339(),
        notes_url: req.notes_url.clone(),
    };

    info!(
        version = %req.version,
        staging_dir = %staging_dir.display(),
        "Staged verified macOS update bundle"
    );
    Ok(receipt)
}

/// Removes the staging directories of other updates than `staged`.
#[cfg(target_os = "macos")]
pub(super) fn sweep_superseded_staging_dirs(staged: &StagedUpdate) {
    let Some(parent) = staged.installed_path.parent() else {
        return;
    };
    let swept = sweep_sibling_staging_dirs(parent, staged.staged_path.parent());
    info!(version = %staged.version, swept, "Swept superseded macOS staging directories");
}

/// Removes sibling `.usine-update-*` staging directories in `parent`, keeping `keep_dir` and
/// ignoring `.usine-update-prev-*` backups.
pub fn sweep_sibling_staging_dirs(parent: &Path, keep_dir: Option<&Path>) -> usize {
    let Ok(entries) = fs::read_dir(parent) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(OsStr::to_str) else {
            continue;
        };
        if !name.starts_with(MACOS_STAGING_PREFIX) || name.starts_with(MACOS_BACKUP_PREFIX) {
            continue;
        }
        if keep_dir.is_some_and(|keep| keep == path) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Cleans up `.usine-update-prev-*` backup bundles and stale staging folders beside the running
/// macOS `.app` bundle during application startup.
pub fn finish_on_launch_macos(installed_bundle: &Path, updates_dir: &Path) {
    finish_on_launch_macos_for(installed_bundle, updates_dir, CLIENT_VERSION, BUILD_CHANNEL);
}

/// Testable variant of [`finish_on_launch_macos`] accepting explicit running version and channel.
pub fn finish_on_launch_macos_for(
    installed_bundle: &Path,
    updates_dir: &Path,
    current_version: &str,
    current_channel: &str,
) {
    let Some(parent) = installed_bundle.parent() else {
        return;
    };

    // Always sweep backup bundles left behind by an earlier swap.
    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(OsStr::to_str) else {
                continue;
            };
            if name.starts_with(MACOS_BACKUP_PREFIX) {
                remove_dir_best_effort(&path);
            }
        }
    }

    // Keep an active staged folder only if staged-update.json points to an existing, unapplied bundle.
    let active_staging_dir = match load_staged_receipt(updates_dir) {
        Some(receipt)
            if (receipt.version != current_version || receipt.channel != current_channel)
                && receipt.staged_path.is_dir()
                && receipt
                    .staged_path
                    .join("Contents")
                    .join("Info.plist")
                    .is_file() =>
        {
            receipt.staged_path.parent().map(Path::to_path_buf)
        }
        Some(_) => {
            clear_staged_receipt(updates_dir);
            None
        }
        None => None,
    };

    let swept = sweep_sibling_staging_dirs(parent, active_staging_dir.as_deref());
    if swept > 0 {
        debug!(
            swept,
            "Cleaned up stale macOS staging directories on launch"
        );
    }
}

/// Parsed arguments for the detached `--apply-update` helper invocation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApplyUpdateArgs {
    pub parent_pid: u32,
    pub installed_path: PathBuf,
    pub staged_path: PathBuf,
    pub relaunch: bool,
}

impl ApplyUpdateArgs {
    /// Parses `--apply-update --pid <parent_pid> --installed <path> --staged <path> [--relaunch]`.
    ///
    /// Returns `Ok(None)` when `--apply-update` is not present.
    pub fn parse<S: AsRef<str>>(args: &[S]) -> Result<Option<Self>, String> {
        let has_flag = args.iter().any(|arg| arg.as_ref() == APPLY_UPDATE_FLAG);
        if !has_flag {
            return Ok(None);
        }

        let mut parent_pid: Option<u32> = None;
        let mut installed_path: Option<PathBuf> = None;
        let mut staged_path: Option<PathBuf> = None;
        let mut relaunch = false;

        let mut iter = args.iter();
        while let Some(raw) = iter.next() {
            let arg = raw.as_ref();
            if arg == APPLY_UPDATE_FLAG {
                continue;
            }
            if arg == "--relaunch" {
                relaunch = true;
                continue;
            }
            if arg == "--pid" {
                let value = iter
                    .next()
                    .ok_or_else(|| "--pid requires a numeric process ID".to_owned())?;
                parent_pid = Some(parse_pid(value.as_ref())?);
                continue;
            }
            if let Some(value) = arg.strip_prefix("--pid=") {
                parent_pid = Some(parse_pid(value)?);
                continue;
            }
            if arg == "--installed" {
                let value = iter
                    .next()
                    .ok_or_else(|| "--installed requires a bundle path".to_owned())?;
                installed_path = Some(parse_non_empty_path("--installed", value.as_ref())?);
                continue;
            }
            if let Some(value) = arg.strip_prefix("--installed=") {
                installed_path = Some(parse_non_empty_path("--installed", value)?);
                continue;
            }
            if arg == "--staged" {
                let value = iter
                    .next()
                    .ok_or_else(|| "--staged requires a bundle path".to_owned())?;
                staged_path = Some(parse_non_empty_path("--staged", value.as_ref())?);
                continue;
            }
            if let Some(value) = arg.strip_prefix("--staged=") {
                staged_path = Some(parse_non_empty_path("--staged", value)?);
                continue;
            }
            return Err(format!("unrecognized --apply-update argument `{arg}`"));
        }

        let parent_pid = parent_pid.ok_or_else(|| "--apply-update requires --pid".to_owned())?;
        let installed_path =
            installed_path.ok_or_else(|| "--apply-update requires --installed".to_owned())?;
        let staged_path =
            staged_path.ok_or_else(|| "--apply-update requires --staged".to_owned())?;

        Ok(Some(Self {
            parent_pid,
            installed_path,
            staged_path,
            relaunch,
        }))
    }
}

fn parse_pid(raw: &str) -> Result<u32, String> {
    let pid = raw
        .trim()
        .parse::<u32>()
        .map_err(|_| format!("invalid --pid value `{raw}`"))?;
    if pid == 0 {
        return Err("--pid must be greater than zero".to_owned());
    }
    Ok(pid)
}

fn parse_non_empty_path(flag: &str, raw: &str) -> Result<PathBuf, String> {
    if raw.trim().is_empty() {
        return Err(format!("{flag} requires a non-empty path"));
    }
    Ok(PathBuf::from(raw))
}

/// Performs a safe two-step same-parent atomic swap (`installed -> backup`, `staged -> installed`)
/// with immediate rollback (`backup -> installed`) if step 2 fails.
pub fn swap_bundles_atomically(installed: &Path, staged: &Path) -> Result<PathBuf, String> {
    swap_bundles_with(installed, staged, |from, to| fs::rename(from, to))
}

pub(crate) fn swap_bundles_with<F>(
    installed: &Path,
    staged: &Path,
    move_staged: F,
) -> Result<PathBuf, String>
where
    F: FnOnce(&Path, &Path) -> io::Result<()>,
{
    if !staged.is_dir() || !staged.join("Contents").join("Info.plist").is_file() {
        return Err(format!(
            "staged bundle {} is missing Contents/Info.plist",
            staged.display()
        ));
    }
    if !installed.exists() {
        return Err(format!(
            "installed bundle {} does not exist",
            installed.display()
        ));
    }
    let parent = installed
        .parent()
        .ok_or_else(|| format!("installed bundle {} has no parent", installed.display()))?;
    let backup = parent.join(format!("{MACOS_BACKUP_PREFIX}{}", Uuid::new_v4().simple()));

    fs::rename(installed, &backup).map_err(|err| {
        format!(
            "failed to move installed bundle {} to backup {}: {err}",
            installed.display(),
            backup.display()
        )
    })?;

    if let Err(step2_err) = move_staged(staged, installed) {
        let rollback = fs::rename(&backup, installed);
        return match rollback {
            Ok(()) => Err(format!(
                "failed to move staged bundle {} into {}: {step2_err} (rolled back original bundle)",
                staged.display(),
                installed.display()
            )),
            Err(rb_err) => Err(format!(
                "failed to move staged bundle {} into {}: {step2_err}; rollback from {} failed: {rb_err}",
                staged.display(),
                installed.display(),
                backup.display()
            )),
        };
    }

    Ok(backup)
}

/// Executes the detached macOS `--apply-update` workflow: waits for the parent process to exit,
/// swaps the bundles with rollback, refreshes LaunchServices, and starts the new bundle when
/// requested. If it doesn't start, posts a notification that asks the user to open it.
pub(super) fn run_apply_update(args: &ApplyUpdateArgs, helper: &ApplyHelper) -> Result<(), String> {
    wait_for_app_exit(args.parent_pid, helper)?;

    // The processes of the old bundle, such as this one, have the same path as those of the new one.
    let app = BundleProcesses::new(&args.installed_path);
    let mut earlier = app.list(helper).unwrap_or_else(|err| {
        helper.log(&format!("Can't list the running apps: {err}"));
        Vec::new()
    });
    earlier.push(std::process::id());

    let staging_parent = args.staged_path.parent().map(Path::to_path_buf);
    let backup = swap_bundles_atomically(&args.installed_path, &args.staged_path)?;
    helper.log(&format!(
        "Installed the new version at {}",
        args.installed_path.display()
    ));

    if let Some(dir) = staging_parent
        && dir
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|name| name.starts_with(MACOS_STAGING_PREFIX))
    {
        helper.remove_dir(&dir);
    }

    if let Err(err) = helper.run(
        Command::new(LSREGISTER_PATH)
            .arg("-f")
            .arg(&args.installed_path),
    ) {
        helper.log(&format!("LaunchServices wasn't refreshed: {err}"));
    }

    let relaunched = if args.relaunch {
        helper.relaunch(|attempt| {
            open_macos_bundle(&args.installed_path, attempt, &app, &earlier, helper)
        })
    } else {
        Ok(())
    };
    if relaunched.is_err()
        && let Err(err) = helper.run(Command::new("/usr/bin/osascript").args([
            "-e",
            r#"display notification "Usine was updated. Open it from Applications." with title "Usine""#,
        ]))
    {
        helper.log(&format!("The notification wasn't posted: {err}"));
    }

    helper.remove_dir(&backup);
    relaunched
}

/// Finds the processes that run the executables of a bundle.
struct BundleProcesses {
    executable_dirs: [PathBuf; 2],
}

impl BundleProcesses {
    fn new(bundle: &Path) -> Self {
        // LaunchServices starts an app from its path without symbolic links.
        let resolved = fs::canonicalize(bundle).unwrap_or_else(|_| bundle.to_path_buf());
        Self {
            executable_dirs: [bundle, &resolved].map(|path| path.join("Contents").join("MacOS")),
        }
    }

    /// Returns the process IDs that belong to this user.
    fn list(&self, helper: &ApplyHelper) -> Result<Vec<u32>, String> {
        // `-ww` keeps `ps` from cutting long paths.
        let processes =
            helper.run(Command::new("/bin/ps").args(["-x", "-ww", "-o", "pid=", "-o", "comm="]))?;
        Ok(processes
            .lines()
            .filter_map(|line| {
                let (pid, executable) = line.trim().split_once(' ')?;
                let executable = Path::new(executable.trim_start());
                self.executable_dirs
                    .iter()
                    .any(|dir| executable.starts_with(dir))
                    .then(|| pid.parse().ok())?
            })
            .collect())
    }
}

/// Opens `bundle` and checks that a process of `app` runs that isn't in `earlier`.
fn open_macos_bundle(
    bundle: &Path,
    attempt: u32,
    app: &BundleProcesses,
    earlier: &[u32],
    helper: &ApplyHelper,
) -> Result<(), String> {
    let is_running = || -> Result<bool, String> {
        Ok(app.list(helper)?.iter().any(|pid| !earlier.contains(pid)))
    };
    // An app that took longer than the last attempt watched for would run twice after `open -n`.
    if attempt > 1 && is_running() == Ok(true) {
        return Ok(());
    }

    let mut open = Command::new("/usr/bin/open");
    // Without `-n`, LaunchServices reuses the Dock registration. But it can take the app that quit
    // for a running one, and then starts nothing.
    if attempt + 1 >= RELAUNCH_ATTEMPTS {
        open.arg("-n");
    }
    let opened = helper.run(open.arg("-a").arg(bundle));
    if let Err(err) = &opened {
        helper.log(err);
    }

    let shown = helper.watch(|| match is_running() {
        Ok(false) => None,
        Ok(true) => Some(Ok(())),
        Err(err) => Some(Err(err)),
    });
    match shown {
        Some(Ok(())) => Ok(()),
        Some(Err(err)) => {
            helper.log(&format!("Can't list the running apps: {err}"));
            opened.map(drop)
        }
        None => Err("no process of the app shows".to_owned()),
    }
}

/// Spawns the detached `--apply-update` helper process so the running app can exit cleanly.
pub fn handoff_apply_macos(staged: &StagedUpdate, relaunch: bool) -> Result<(), PlatformError> {
    if !staged.staged_path.is_dir()
        || !staged
            .staged_path
            .join("Contents")
            .join("Info.plist")
            .is_file()
    {
        return Err(PlatformError::InvalidStagedUpdate(format!(
            "staged bundle {} is missing or incomplete",
            staged.staged_path.display()
        )));
    }
    let helper_exe = std::env::current_exe().map_err(|source| PlatformError::Io {
        path: PathBuf::from("<current_exe>"),
        source,
    })?;
    let pid = std::process::id().to_string();

    let mut cmd = Command::new(&helper_exe);
    cmd.args([APPLY_UPDATE_FLAG, "--pid", &pid, "--installed"])
        .arg(&staged.installed_path)
        .arg("--staged")
        .arg(&staged.staged_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if relaunch {
        cmd.arg("--relaunch");
    }

    let child = cmd.spawn().map_err(|source| PlatformError::Io {
        path: helper_exe,
        source,
    })?;
    info!(
        helper_pid = child.id(),
        version = %staged.version,
        relaunch,
        "Spawned detached macOS --apply-update helper"
    );
    Ok(())
}

fn remove_dir_best_effort(path: &Path) {
    if let Err(err) = fs::remove_dir_all(path)
        && err.kind() != io::ErrorKind::NotFound
    {
        warn!(
            path = %path.display(),
            error = %err,
            "Failed to clean up temporary macOS update directory"
        );
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    #[cfg(target_os = "macos")]
    use crate::updater::platform::publish_staged_update;
    use crate::updater::platform::save_staged_receipt;

    use super::*;

    fn create_fake_bundle(root: &Path, name: &str, version: &str) -> PathBuf {
        let bundle = root.join(name);
        let macos = bundle.join("Contents").join("MacOS");
        fs::create_dir_all(&macos).expect("create MacOS dir");
        fs::write(macos.join("usine-rune"), format!("binary-{version}")).expect("write bin");
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>usine-rune</string>
  <key>CFBundleIdentifier</key>
  <string>{MACOS_BUNDLE_ID}</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
</dict>
</plist>"#
        );
        fs::write(bundle.join("Contents").join("Info.plist"), plist).expect("write plist");
        bundle
    }

    #[test]
    fn detects_bundle_translocation_and_replaceability() {
        let tmp = TempDir::new().expect("temp dir");
        let bundle = create_fake_bundle(tmp.path(), "Usine.app", "0.10.0");
        let exe = bundle.join("Contents").join("MacOS").join("usine-rune");

        assert_eq!(installed_bundle_from_exe(&exe), Some(bundle.clone()));
        assert_eq!(
            installed_bundle_from_exe(Path::new("/tmp/target/debug/usine-rune")),
            None
        );

        assert!(is_replaceable(&bundle));
        assert_eq!(
            detect_install_source_from_exe(&exe),
            InstallSource::DirectAutoUpdate
        );
        assert_eq!(
            detect_install_source_from_exe(Path::new("/tmp/target/debug/usine-rune")),
            InstallSource::SourceCheckout
        );

        let translocated = Path::new(
            "/private/var/folders/xx/T/AppTranslocation/1234-5678/d/Usine.app/Contents/MacOS/usine-rune",
        );
        assert!(is_app_translocated(translocated));
        assert!(!is_replaceable(Path::new(
            "/private/var/folders/xx/T/AppTranslocation/1234-5678/d/Usine.app"
        )));
    }

    #[test]
    fn parses_apply_update_cli_arguments() {
        assert_eq!(
            ApplyUpdateArgs::parse(&["--port", "17332"]).expect("no flag"),
            None
        );

        let parsed = ApplyUpdateArgs::parse(&[
            "--apply-update",
            "--pid",
            "4242",
            "--installed",
            "/Applications/Usine.app",
            "--staged=/Applications/.usine-update-0.11.0/Usine.app",
            "--relaunch",
        ])
        .expect("valid apply args")
        .expect("some args");

        assert_eq!(parsed.parent_pid, 4242);
        assert_eq!(
            parsed.installed_path,
            PathBuf::from("/Applications/Usine.app")
        );
        assert_eq!(
            parsed.staged_path,
            PathBuf::from("/Applications/.usine-update-0.11.0/Usine.app")
        );
        assert!(parsed.relaunch);

        assert!(ApplyUpdateArgs::parse(&["--apply-update", "--pid", "0"]).is_err());
        assert!(ApplyUpdateArgs::parse(&["--apply-update", "--pid", "123"]).is_err());
    }

    #[test]
    fn swaps_bundles_atomically_and_rolls_back_on_step2_failure() {
        let tmp = TempDir::new().expect("temp dir");
        let installed = create_fake_bundle(tmp.path(), "Usine.app", "0.10.0");
        let staging_dir = tmp.path().join(".usine-update-0.11.0");
        let staged = create_fake_bundle(&staging_dir, "Usine.app", "0.11.0");

        // Failure in step 2 rolls back installed bundle intact.
        let err = swap_bundles_with(&installed, &staged, |_src, _dst| {
            Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "simulated step2 failure",
            ))
        })
        .expect_err("step 2 should fail");
        assert!(err.contains("rolled back original bundle"));
        assert_eq!(
            fs::read_to_string(installed.join("Contents/MacOS/usine-rune")).expect("orig"),
            "binary-0.10.0"
        );
        assert!(staged.is_dir());

        // Real atomic swap replaces installed and returns backup path.
        let backup = swap_bundles_atomically(&installed, &staged).expect("swap succeeds");
        assert!(backup.is_dir());
        assert_eq!(
            fs::read_to_string(installed.join("Contents/MacOS/usine-rune")).expect("new"),
            "binary-0.11.0"
        );
        assert_eq!(
            fs::read_to_string(backup.join("Contents/MacOS/usine-rune")).expect("backup"),
            "binary-0.10.0"
        );
    }

    /// What the commands of a helper did, and what `open` and `ps` answer.
    #[cfg(unix)]
    #[derive(Default)]
    struct FakeMac {
        /// How many calls of `open` fail before one succeeds.
        failing_opens: usize,
        /// The call of `open` that starts the app, if one does.
        starts_at: Option<usize>,
        commands: Vec<Vec<String>>,
    }

    #[cfg(unix)]
    impl FakeMac {
        /// The arguments of each call of `program`.
        fn calls(&self, program: &str) -> Vec<&[String]> {
            self.commands
                .iter()
                .filter(|command| command[0] == program)
                .map(|command| &command[1..])
                .collect()
        }

        fn run(&mut self, command: &Command, bundle: &Path) -> std::process::Output {
            use std::os::unix::process::ExitStatusExt as _;

            self.commands.push(
                std::iter::once(command.get_program())
                    .chain(command.get_args())
                    .map(|arg| arg.to_string_lossy().into_owned())
                    .collect(),
            );
            let opens = self.calls("/usr/bin/open").len();
            let (code, stdout, stderr) = match self.commands[self.commands.len() - 1][0].as_str() {
                // The app that the update replaces is gone.
                "/bin/kill" => (1, String::new(), "No such process"),
                "/usr/bin/open" if opens <= self.failing_opens => {
                    (1, String::new(), "application isn't running (-600)")
                }
                "/bin/ps" => {
                    let executable = bundle.join("Contents/MacOS/usine-rune");
                    // Process 41 runs from the old bundle during the whole update.
                    let mut list = format!("   41 {}\n   42 /bin/zsh\n", executable.display());
                    if self.starts_at.is_some_and(|start| opens >= start) {
                        list += &format!(" 4343 {}\n", executable.display());
                    }
                    (0, list, "")
                }
                _ => (0, String::new(), ""),
            };
            std::process::Output {
                status: std::process::ExitStatus::from_raw(code << 8),
                stdout: stdout.into_bytes(),
                stderr: stderr.as_bytes().to_vec(),
            }
        }
    }

    /// The end of an update that ran on a [`FakeMac`].
    #[cfg(unix)]
    struct AppliedUpdate {
        result: Result<(), String>,
        mac: FakeMac,
        log: String,
        /// What the folder of the app holds.
        siblings: Vec<String>,
    }

    #[cfg(unix)]
    fn apply_update_on(mac: FakeMac) -> AppliedUpdate {
        use std::cell::RefCell;
        use std::rc::Rc;
        use std::time::Duration;

        use crate::updater::platform::helper::{Pace, tests::helper};

        let tmp = TempDir::new().expect("temp dir");
        let apps = tmp.path().join("Applications");
        let installed = create_fake_bundle(&apps, "Usine.app", "0.10.0");
        let staged = create_fake_bundle(&apps.join(".usine-update-0.11.0"), "Usine.app", "0.11.0");
        let log_file = tmp.path().join("apply.log");
        let mac = Rc::new(RefCell::new(mac));
        let pace = Pace {
            watch: Duration::ZERO,
            pause: Duration::ZERO,
        };
        let helper = helper(&log_file, pace, {
            let (mac, installed) = (Rc::clone(&mac), installed.clone());
            move |command| Ok(mac.borrow_mut().run(command, &installed))
        });
        let result = run_apply_update(
            &ApplyUpdateArgs {
                parent_pid: 40,
                installed_path: installed.clone(),
                staged_path: staged,
                relaunch: true,
            },
            &helper,
        );
        assert_eq!(
            fs::read_to_string(installed.join("Contents/MacOS/usine-rune")).expect("installed"),
            "binary-0.11.0"
        );
        AppliedUpdate {
            result,
            mac: mac.take(),
            log: fs::read_to_string(log_file).expect("read the log"),
            siblings: fs::read_dir(apps)
                .expect("list the apps")
                .map(|entry| {
                    entry
                        .expect("entry")
                        .file_name()
                        .into_string()
                        .expect("name")
                })
                .collect(),
        }
    }

    /// Catches an update that leaves the user without an app after one error of LaunchServices.
    #[cfg(unix)]
    #[test]
    fn an_update_opens_the_app_again_after_open_fails() {
        let update = apply_update_on(FakeMac {
            failing_opens: 2,
            starts_at: Some(3),
            ..FakeMac::default()
        });

        assert_eq!(update.result, Ok(()));
        assert_eq!(update.mac.calls("/usr/bin/open").len(), 3);
        assert_eq!(update.log.matches("Starting the app, attempt").count(), 3);
        assert_eq!(update.log.matches("(-600)").count(), 2, "{}", update.log);
        assert!(update.mac.calls("/usr/bin/osascript").is_empty());
        assert_eq!(update.siblings, ["Usine.app"]);
    }

    /// Catches an update that trusts `open`, or that takes a process of the old bundle for the
    /// new app.
    #[cfg(unix)]
    #[test]
    fn an_update_opens_the_app_again_when_no_process_shows() {
        let update = apply_update_on(FakeMac {
            starts_at: Some(2),
            ..FakeMac::default()
        });

        assert_eq!(update.result, Ok(()));
        assert_eq!(update.mac.calls("/usr/bin/open").len(), 2);
    }

    /// Catches an update that ends without telling the user where the app is, or that leaves the
    /// old bundle behind.
    #[cfg(unix)]
    #[test]
    fn an_update_that_cannot_start_the_app_notifies_the_user() {
        let update = apply_update_on(FakeMac::default());

        assert!(update.result.is_err());
        let new_instances: Vec<bool> = update
            .mac
            .calls("/usr/bin/open")
            .iter()
            .map(|args| args[0] == "-n")
            .collect();
        assert_eq!(new_instances, [false, false, false, true, true]);
        let notifications = update.mac.calls("/usr/bin/osascript");
        assert_eq!(notifications.len(), 1);
        assert!(notifications[0][1].contains("Usine was updated. Open it from Applications."));
        assert!(update.log.contains("no process of the app shows"));
        assert_eq!(update.siblings, ["Usine.app"]);
    }

    #[test]
    fn sweeps_superseded_staging_folders_and_cleans_up_on_launch() {
        let tmp = TempDir::new().expect("temp dir");
        let updates_dir = tmp.path().join("updates");
        let installed = create_fake_bundle(tmp.path(), "Usine.app", "0.11.0");

        let old_stage = tmp.path().join(".usine-update-0.10.5");
        let active_stage = tmp.path().join(".usine-update-0.12.0");
        let backup = tmp.path().join(".usine-update-prev-abc");
        let _ = create_fake_bundle(&old_stage, "Usine.app", "0.10.5");
        let active_app = create_fake_bundle(&active_stage, "Usine.app", "0.12.0");
        let _ = create_fake_bundle(&backup, "Usine.app", "0.10.0");

        // Sweeping while keeping active_stage leaves active_stage and backup intact.
        let swept = sweep_sibling_staging_dirs(tmp.path(), Some(&active_stage));
        assert_eq!(swept, 1);
        assert!(!old_stage.exists());
        assert!(active_stage.exists());
        assert!(backup.exists());

        // Write active staged receipt for 0.12.0; launching on 0.11.0 cleans backup but keeps 0.12.0.
        save_staged_receipt(
            &updates_dir,
            &StagedUpdate {
                version: "0.12.0".to_owned(),
                channel: "stable".to_owned(),
                sha256: "0".repeat(64),
                staged_path: active_app.clone(),
                installed_path: installed.clone(),
                staged_at: "2026-12-13T12:00:00Z".to_owned(),
                notes_url: None,
            },
        )
        .expect("save receipt");

        finish_on_launch_macos_for(&installed, &updates_dir, "0.11.0", "stable");
        assert!(!backup.exists());
        assert!(active_stage.exists());
        assert!(load_staged_receipt(&updates_dir).is_some());

        // Launching on 0.12.0 stable clears the applied receipt and sweeps the staging dir.
        finish_on_launch_macos_for(&installed, &updates_dir, "0.12.0", "stable");
        assert!(!active_stage.exists());
        assert!(load_staged_receipt(&updates_dir).is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn stages_real_signed_zip_archive_with_ditto() {
        let tmp = TempDir::new().expect("temp dir");
        let apps_dir = tmp.path().join("Applications");
        let installed = create_fake_bundle(&apps_dir, "Usine.app", "0.10.0");

        // Build a real ad-hoc signed bundle for 0.11.0 and zip it with ditto.
        let build_root = tmp.path().join("build");
        let new_app = create_fake_bundle(&build_root, "Usine.app", "0.11.0");
        fs::copy("/usr/bin/true", new_app.join("Contents/MacOS/usine-rune"))
            .expect("copy executable");
        let sign = Command::new("/usr/bin/codesign")
            .args([
                "--force",
                "--deep",
                "--sign",
                "-",
                "--identifier",
                MACOS_BUNDLE_ID,
            ])
            .arg(&new_app)
            .output()
            .expect("codesign");
        assert!(sign.status.success());

        let zip_path = tmp.path().join("Usine-0.11.0-macos-arm64.zip");
        let zip = Command::new("/usr/bin/ditto")
            .args(["-c", "-k", "--keepParent"])
            .arg(&new_app)
            .arg(&zip_path)
            .output()
            .expect("ditto zip");
        assert!(zip.status.success());

        let updates_dir = tmp.path().join("updates");
        let older_dir = apps_dir.join(".usine-update-0.10.9");
        fs::create_dir_all(&older_dir).expect("create older staging dir");

        let receipt = stage_macos_update_for_bundle(
            &installed,
            &StageRequest {
                archive_path: zip_path,
                signature_bytes: None,
                version: "0.11.0".to_owned(),
                channel: "stable".to_owned(),
                sha256: "a".repeat(64),
                notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".into()),
                signing_team_id: None,
                linux_signing_key_hex: None,
                windows_publisher: None,
                check_notarized: false,
            },
        )
        .expect("stage macos zip");

        assert_eq!(receipt.version, "0.11.0");
        assert!(receipt.staged_path.is_dir());
        assert!(older_dir.exists(), "a superseded staging can still finish");

        publish_staged_update(&updates_dir, &receipt).expect("publish");
        assert!(receipt.staged_path.is_dir());
        assert!(!older_dir.exists());
        assert_eq!(load_staged_receipt(&updates_dir), Some(receipt));
    }
}
