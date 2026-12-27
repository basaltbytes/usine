//! Executable-level CLI dispatch tests for detached desktop update helpers.

use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use usine_rune_core::updater::platform::linux::APPLY_LINUX_UPDATE_FLAG;
use usine_rune_core::updater::platform::predecessor::spawn_successor;

/// A command that runs the app with its folders in `home`.
fn app_command(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_usine-rune"));
    command
        .env("HOME", home)
        .env("XDG_CACHE_HOME", home.join(".cache"));
    command
}

#[cfg(unix)]
#[test]
fn binary_dispatches_apply_linux_update_and_activates_staged_version() {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::PathBuf;
    use usine_rune_core::updater::platform::linux::load_linux_install_receipt;

    let tmp = TempDir::new().expect("temp dir");
    let data_dir = tmp.path().join("data");
    let old_dir = data_dir.join("versions/0.10.0");
    let new_dir = data_dir.join("versions/0.11.0");
    fs::create_dir_all(&old_dir).expect("create old version dir");
    fs::create_dir_all(&new_dir).expect("create new version dir");

    let new_bin = new_dir.join("usine-rune");
    fs::write(&new_bin, b"#!/bin/sh\nexit 0\n").expect("write staged binary");
    fs::set_permissions(&new_bin, fs::Permissions::from_mode(0o755)).expect("chmod staged binary");
    symlink("versions/0.10.0", data_dir.join("current")).expect("create initial current symlink");

    // Spawn and reap a trivial child so we pass an already-exited PID to --pid.
    let mut child = Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .spawn()
        .expect("spawn short-lived process");
    let dead_pid = child.id().to_string();
    assert!(child.wait().expect("reap short-lived process").success());

    let sha = "a".repeat(64);
    let output = app_command(tmp.path())
        .args([
            APPLY_LINUX_UPDATE_FLAG,
            "--pid",
            &dead_pid,
            "--version",
            "0.11.0",
            "--channel",
            "stable",
            "--sha256",
            &sha,
        ])
        .arg("--data-dir")
        .arg(&data_dir)
        .output()
        .expect("run usine-rune --apply-linux-update");

    assert!(
        output.status.success(),
        "expected --apply-linux-update to succeed; status={:?}, stderr={}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read_link(data_dir.join("current")).expect("read updated current symlink"),
        PathBuf::from("versions/0.11.0")
    );
    let receipt = load_linux_install_receipt(&data_dir).expect("load updated install.json");
    assert_eq!(receipt.version, "0.11.0");
    assert_eq!(receipt.channel.as_deref(), Some("stable"));
    assert_eq!(receipt.sha256.as_deref(), Some(sha.as_str()));
    let cache = if cfg!(target_os = "macos") {
        "Library/Caches"
    } else {
        ".cache"
    };
    let log = fs::read_to_string(tmp.path().join(cache).join("usine-rune/updates/apply.log"))
        .expect("read the log of the helper");
    assert!(log.contains("Installed version 0.11.0"), "{log}");
}

#[test]
fn binary_rejects_incomplete_apply_linux_update_without_starting_gui() {
    let home = TempDir::new().expect("temp dir");
    let output = app_command(home.path())
        .arg(APPLY_LINUX_UPDATE_FLAG)
        .output()
        .expect("run usine-rune with incomplete --apply-linux-update");

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("requires --pid"),
        "expected --apply-linux-update argument error, got stderr: {stderr}"
    );
}

/// Catches an updated app that starts beside the one it replaces, which still hands its server
/// over.
#[test]
fn an_updated_app_starts_once_the_one_it_replaces_ends() {
    // It ends at once when it starts, over the arguments that are missing.
    let home = TempDir::new().expect("temp dir");
    let mut command = app_command(home.path());
    let (mut app, input) =
        spawn_successor(command.arg(APPLY_LINUX_UPDATE_FLAG)).expect("spawn the updated app");
    std::thread::sleep(Duration::from_secs(1));
    assert!(app.try_wait().expect("poll").is_none(), "it didn't wait");

    drop(input);
    let deadline = Instant::now() + Duration::from_secs(20);
    while app.try_wait().expect("poll").is_none() {
        assert!(Instant::now() < deadline, "it still waits");
        std::thread::sleep(Duration::from_millis(20));
    }
}
