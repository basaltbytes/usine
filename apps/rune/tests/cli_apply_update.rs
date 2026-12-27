//! Executable-level CLI dispatch tests for detached desktop update helpers.

#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::io;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
use std::process::Command;
#[cfg(unix)]
use std::process::{Output, Stdio};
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

/// The end of an update to version 0.11.0 that the binary installed.
#[cfg(unix)]
struct AppliedUpdate {
    data_dir: TempDir,
    output: Output,
    /// How often the helper started the new version.
    launches: usize,
    /// The lines in the log of the helper.
    log: Vec<String>,
}

/// Returns the log of an update helper that runs with its folders in `home`.
#[cfg(unix)]
fn apply_log(home: &Path) -> PathBuf {
    let cache = if cfg!(target_os = "macos") {
        "Library/Caches"
    } else {
        ".cache"
    };
    home.join(cache).join("usine-rune/updates/apply.log")
}

/// Runs the update helper in `home`, with a shell script in place of the new version. The script runs `body`,
/// which finds the number of its launch in `$launch`.
#[cfg(unix)]
fn apply_linux_update(home: &Path, body: &str, options: &[&str]) -> io::Result<AppliedUpdate> {
    use std::os::unix::fs::{PermissionsExt, symlink};

    let data_dir = TempDir::new_in(home)?;
    let old_dir = data_dir.path().join("versions/0.10.0");
    let new_dir = data_dir.path().join("versions/0.11.0");
    fs::create_dir_all(&old_dir)?;
    fs::create_dir_all(&new_dir)?;
    let current = data_dir.path().join("current");
    symlink("versions/0.10.0", &current)?;

    let launches = data_dir.path().join("launches");
    fs::write(&launches, "")?;
    let new_bin = new_dir.join("usine-rune");
    let script = format!(
        "#!/bin/sh\necho >> '{launches}'\nlaunch=$(wc -l < '{launches}')\n{body}\n",
        launches = launches.display()
    );
    fs::write(&new_bin, script)?;
    fs::set_permissions(&new_bin, fs::Permissions::from_mode(0o755))?;

    let mut old_app = Command::new("/bin/sleep").arg("60").spawn()?;
    let helper = app_command(home)
        .args([APPLY_LINUX_UPDATE_FLAG, "--pid", &old_app.id().to_string()])
        .args(["--version", "0.11.0", "--channel", "stable", "--sha256"])
        .arg("a".repeat(64))
        .arg("--data-dir")
        .arg(data_dir.path())
        .args(options)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    std::thread::sleep(Duration::from_secs(1));
    let version_beside_old_app = fs::read_link(&current)?;
    old_app.kill()?;
    old_app.wait()?;
    let output = helper.wait_with_output()?;
    assert_eq!(version_beside_old_app, Path::new("versions/0.10.0"));

    let log = fs::read_to_string(apply_log(home))?;
    let launches = fs::read_to_string(launches)?;
    Ok(AppliedUpdate {
        data_dir,
        output,
        launches: launches.lines().count(),
        log: log.lines().map(str::to_owned).collect(),
    })
}

#[cfg(unix)]
#[test]
fn binary_dispatches_apply_linux_update_and_activates_staged_version() {
    use usine_rune_core::updater::platform::linux::load_linux_install_receipt;

    let home = TempDir::new().expect("temp dir");
    let update = apply_linux_update(home.path(), "exit 0", &[]).expect("run the helper");

    assert!(
        update.output.status.success(),
        "expected --apply-linux-update to succeed; status={:?}, stderr={}",
        update.output.status,
        String::from_utf8_lossy(&update.output.stderr)
    );
    let data_dir = update.data_dir.path();
    assert_eq!(
        fs::read_link(data_dir.join("current")).expect("read updated current symlink"),
        Path::new("versions/0.11.0")
    );
    let receipt = load_linux_install_receipt(data_dir).expect("load updated install.json");
    assert_eq!(receipt.version, "0.11.0");
    assert_eq!(receipt.channel.as_deref(), Some("stable"));
    assert_eq!(receipt.sha256, Some("a".repeat(64)));
    assert_eq!(update.launches, 0);
    for line in &update.log {
        let (time, _) = line.split_once(' ').expect("a time and a message");
        chrono::DateTime::parse_from_rfc3339(time).expect("the time of a log line");
    }
    let log = update.log.join("\n");
    assert!(log.contains(" Installed version 0.11.0\n"), "{log}");
    assert!(log.ends_with(" The update is complete"), "{log}");
}

/// Catches an update on Linux that doesn't start the new version, that gives up after one failure,
/// or that reports an app which never ran.
#[cfg(unix)]
#[test]
fn an_update_starts_the_new_version_until_it_keeps_running() {
    for (body, launches, succeeds) in [
        ("[ $launch -lt 3 ] && exit 1\nexec sleep 10", 3, true),
        // The app does this when another one already runs.
        ("exit 0", 1, true),
        ("exit 1", 5, false),
    ] {
        let home = TempDir::new().expect("temp dir");
        let update =
            apply_linux_update(home.path(), body, &["--relaunch"]).expect("run the helper");

        assert_eq!(update.launches, launches, "{body}: {:?}", update.log);
        assert_eq!(update.output.status.success(), succeeds, "{body}");
        let attempts = update
            .log
            .iter()
            .filter(|line| line.contains(" Starting the app, attempt "));
        assert_eq!(attempts.count(), launches, "{body}");
        let end = if succeeds {
            "The update is complete"
        } else {
            "The update ended with an error: the updated app didn't start"
        };
        let last = update.log.last().expect("a line");
        assert!(last.contains(end), "{body}: {last}");
    }
}

/// Catches an update that clears the log of the updates before it.
#[cfg(unix)]
#[test]
fn an_update_keeps_the_log_of_earlier_updates() {
    let home = TempDir::new().expect("temp dir");
    let log_file = apply_log(home.path());
    fs::create_dir_all(log_file.parent().expect("folder")).expect("create the log folder");
    let earlier: String = (1..=200).map(|line| format!("line {line}\n")).collect();
    fs::write(&log_file, earlier).expect("write the log");

    let first = apply_linux_update(home.path(), "exit 0", &[]).expect("run the helper");
    let second = apply_linux_update(home.path(), "exit 0", &[]).expect("run the helper again");

    let added = first
        .log
        .iter()
        .filter(|line| !line.starts_with("line "))
        .count();
    assert_eq!(second.log.len(), 200);
    assert_eq!(second.log[0], format!("line {}", 2 * added + 1));
    let ends = second
        .log
        .iter()
        .filter(|line| line.ends_with(" The update is complete"));
    assert_eq!(ends.count(), 2, "{:?}", second.log);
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
