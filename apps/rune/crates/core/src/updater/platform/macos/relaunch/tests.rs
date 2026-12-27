//! Whether an update leaves the user with one running app, against scripted answers of `open` and
//! `ps`.

use std::os::unix::fs::symlink;
use std::time::Duration;

use tempfile::TempDir;

use super::*;
use crate::updater::platform::helper::tests::{Answer, FakeSystem};
use crate::updater::platform::macos::tests::create_fake_bundle;
use crate::updater::platform::macos::{ApplyUpdateArgs, LSREGISTER_PATH, run_apply_update};
use crate::updater::platform::predecessor::EXIT_WAIT;

const EXECUTABLE: &str = "Contents/MacOS/usine-rune";

/// How a Mac behaves during an update. The functions get the number of calls of `open` so far and
/// the time since the update began.
struct FakeMac {
    /// When the app that the update replaces quits.
    quits_after: Duration,
    refresh_fails: bool,
    /// How many calls of `open` fail before one succeeds.
    failing_opens: usize,
    /// Whether the new app runs.
    app_runs: fn(usize, Duration) -> bool,
    ps_fails: fn(usize, Duration) -> bool,
    /// Whether the helper gets a path to the app that contains a symbolic link.
    symlinked: bool,
    /// Whether `ps` shows the new app at its path without symbolic links.
    resolved: bool,
    /// The folder of the staged bundle.
    staging: &'static str,
}

impl Default for FakeMac {
    fn default() -> Self {
        Self {
            quits_after: Duration::ZERO,
            refresh_fails: false,
            failing_opens: 0,
            app_runs: |_, _| false,
            ps_fails: |_, _| false,
            symlinked: false,
            resolved: false,
            staging: ".usine-update-0.11.0",
        }
    }
}

/// The end of an update that ran on a [`FakeMac`].
struct AppliedUpdate {
    result: Result<(), String>,
    /// The content of the installed app.
    installed: String,
    /// Whether LaunchServices was refreshed once, for the installed app.
    refreshed: bool,
    /// Whether each call of `open` forced a new instance.
    opens: Vec<bool>,
    notifications: Vec<Vec<String>>,
    took: Duration,
    log: String,
    /// What the folder of the app contains.
    siblings: Vec<String>,
}

impl FakeMac {
    fn apply_update(self) -> AppliedUpdate {
        let tmp = TempDir::new().expect("temp dir");
        let root = fs::canonicalize(tmp.path()).expect("resolve the temp dir");
        let resolved_apps = root.join("Applications");
        create_fake_bundle(&resolved_apps, "Usine.app", "0.10.0");
        create_fake_bundle(&resolved_apps.join(self.staging), "Usine.app", "0.11.0");
        let mut apps = resolved_apps.clone();
        if self.symlinked {
            apps = root.join("Linked");
            symlink(&resolved_apps, &apps).expect("link the folder of the app");
        }
        let installed = apps.join("Usine.app");
        let staged = apps.join(self.staging).join("Usine.app");
        let log_file = root.join("apply.log");

        let old_app = installed.join(EXECUTABLE);
        let new_app = if self.resolved { &resolved_apps } else { &apps }
            .join("Usine.app")
            .join(EXECUTABLE);
        let system = FakeSystem::new(move |system, program| {
            let opens = system.calls("/usr/bin/open").len();
            let time = system.elapsed();
            match program {
                "/bin/kill" => Answer {
                    code: i32::from(time >= self.quits_after),
                    ..Answer::default()
                },
                LSREGISTER_PATH if self.refresh_fails => Answer {
                    code: 1,
                    stderr: "no database",
                    ..Answer::default()
                },
                "/usr/bin/open" if opens <= self.failing_opens => Answer {
                    code: 1,
                    stderr: "application isn't running (-600)",
                    ..Answer::default()
                },
                "/bin/ps" if (self.ps_fails)(opens, time) => Answer {
                    code: 1,
                    stderr: "no process list",
                    ..Answer::default()
                },
                "/bin/ps" => {
                    // Process 41 runs from the old bundle during the whole update.
                    let mut processes = vec![(41, old_app.clone())];
                    if opens > 0 {
                        // None of these is the new app.
                        processes.extend([
                            (50, PathBuf::from("/bin/zsh")),
                            (51, apps.join("Usine.app/Contents/MacOS-neighbor/test")),
                            (52, apps.join("Other.app").join(EXECUTABLE)),
                            (std::process::id(), old_app.clone()),
                        ]);
                    }
                    if (self.app_runs)(opens, time) {
                        processes.push((4343, new_app.clone()));
                    }
                    Answer {
                        stdout: processes
                            .iter()
                            .map(|(pid, path)| format!("{pid:>5} {}\n", path.display()))
                            .collect(),
                        ..Answer::default()
                    }
                }
                _ => Answer::default(),
            }
        });
        let result = run_apply_update(
            &ApplyUpdateArgs {
                parent_pid: 40,
                installed_path: installed.clone(),
                staged_path: staged,
                relaunch: true,
            },
            &system.helper(&log_file),
        );

        let mut siblings: Vec<String> = fs::read_dir(resolved_apps)
            .expect("list the apps")
            .map(|entry| {
                let name = entry.expect("entry").file_name();
                name.into_string().expect("name")
            })
            .collect();
        siblings.sort();
        AppliedUpdate {
            result,
            installed: fs::read_to_string(installed.join(EXECUTABLE))
                .expect("read the installed app"),
            refreshed: system.calls(LSREGISTER_PATH) == [["-f", installed.to_str().expect("path")]],
            opens: system
                .calls("/usr/bin/open")
                .iter()
                .map(|args| args[0] == "-n")
                .collect(),
            notifications: system.calls("/usr/bin/osascript"),
            took: system.elapsed(),
            log: fs::read_to_string(log_file).expect("read the log"),
            siblings,
        }
    }
}

/// Catches an update that leaves the user without an app after one error of LaunchServices.
#[test]
fn an_update_opens_the_app_again_after_open_fails() {
    let update = FakeMac {
        failing_opens: 2,
        app_runs: |opens, _| opens >= 3,
        ..FakeMac::default()
    }
    .apply_update();

    assert_eq!(update.result, Ok(()));
    assert_eq!(update.installed, "binary-0.11.0");
    assert_eq!(update.opens, [false; 3]);
    assert_eq!(update.log.matches("Starting the app, attempt").count(), 3);
    assert_eq!(update.log.matches("(-600)").count(), 2, "{}", update.log);
    assert!(update.notifications.is_empty());
    assert_eq!(update.siblings, ["Usine.app"]);
}

/// Catches an update that trusts `open`, that takes another process for the new app, or that
/// doesn't find the new app when the path to it contains a symbolic link.
#[test]
fn an_update_opens_the_app_again_until_its_process_shows() {
    for (symlinked, resolved) in [(false, false), (true, false), (true, true)] {
        let update = FakeMac {
            app_runs: |opens, _| opens >= 2,
            symlinked,
            resolved,
            ..FakeMac::default()
        }
        .apply_update();

        assert_eq!(update.result, Ok(()));
        assert_eq!(update.opens, [false; 2], "{symlinked}, {resolved}");
    }
}

/// Catches an update that ends without telling the user where the app is, that gives the app less
/// time to start, or that leaves the old bundle behind.
#[test]
fn an_update_that_cannot_start_the_app_notifies_the_user() {
    let update = FakeMac::default().apply_update();

    assert_eq!(update.opens, [false, false, false, true, true]);
    // Five attempts of three seconds, and four pauses of one second.
    assert_eq!(update.took, Duration::from_secs(19));
    assert_eq!(
        update.notifications,
        [[
            "-e",
            r#"display notification "Usine was updated. Open it from Applications." with title "Usine""#
        ]]
    );
    assert_eq!(update.log.matches("with open -n").count(), 2);
    assert!(
        update
            .result
            .is_err_and(|err| err.contains("no process of the app shows"))
    );
    assert_eq!(update.siblings, ["Usine.app"]);
}

/// Catches an update that replaces an app which never quits, or opens a second one beside it.
#[test]
fn an_update_keeps_an_app_that_does_not_quit() {
    let update = FakeMac {
        quits_after: Duration::MAX,
        ..FakeMac::default()
    }
    .apply_update();

    assert!(update.result.is_err_and(|err| err.contains("timed out")));
    assert_eq!(update.took, EXIT_WAIT);
    assert_eq!(update.installed, "binary-0.10.0");
    assert_eq!(update.siblings, [".usine-update-0.11.0", "Usine.app"]);
    assert!(update.opens.is_empty());
}

/// Catches an update that leaves LaunchServices with the old version, or that doesn't start the app
/// when the refresh fails.
#[test]
fn an_update_opens_the_app_whether_or_not_launch_services_refreshes() {
    for refresh_fails in [false, true] {
        let update = FakeMac {
            refresh_fails,
            app_runs: |opens, _| opens >= 1,
            ..FakeMac::default()
        }
        .apply_update();

        assert!(update.refreshed);
        assert_eq!(update.log.contains("no database"), refresh_fails);
        assert_eq!(update.result, Ok(()));
        assert_eq!(update.opens, [false]);
    }
}

/// Catches an update that checks only once after it opens the app, and so misses an app that shows
/// later or a check that works again.
#[test]
fn an_update_finds_an_app_that_shows_during_an_attempt() {
    // The fifth attempt begins after 16 seconds.
    let update = FakeMac {
        app_runs: |_, time| time >= Duration::from_secs(17),
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.took, Duration::from_secs(17));
    assert!(update.notifications.is_empty());

    let update = FakeMac {
        app_runs: |opens, _| opens >= 1,
        ps_fails: |opens, time| opens == 1 && time < Duration::from_secs(1),
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.took, Duration::from_secs(1));
}

/// Catches an update that starts a second copy of an app that took long to start.
#[test]
fn an_update_finds_an_app_that_starts_between_two_attempts() {
    // The third attempt ends after 11 seconds, and the fourth begins after 12.
    let app_runs = |_, time| time > Duration::from_secs(11);
    let update = FakeMac {
        app_runs,
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.opens, [false; 3]);
    assert!(
        update.log.contains("this attempt doesn't open it"),
        "{}",
        update.log
    );

    // The check at the start of the fourth attempt fails.
    let update = FakeMac {
        app_runs,
        ps_fails: |opens, time| opens == 3 && time == Duration::from_secs(12),
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.opens, [false; 4]);
    assert!(update.log.contains("no process list"), "{}", update.log);
}

/// Catches an update that reports a running app without a process that proves it.
#[test]
fn an_update_does_not_take_a_failed_check_for_a_running_app() {
    // Every check of the first attempt fails after `open`.
    let update = FakeMac {
        app_runs: |opens, _| opens >= 2,
        ps_fails: |opens, _| opens == 1,
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.opens, [false; 2]);
    assert!(update.log.contains("no process list"), "{}", update.log);

    // The first checks before the swap fail, and a later one finds the process of the old app.
    let update = FakeMac {
        app_runs: |opens, _| opens >= 2,
        ps_fails: |_, time| time < Duration::from_secs(1),
        ..FakeMac::default()
    }
    .apply_update();
    assert_eq!(update.result, Ok(()));
    assert_eq!(update.opens, [false; 2]);

    // No check works before the swap, or none works at all.
    let ps_fails: [fn(usize, Duration) -> bool; 2] = [|opens, _| opens == 0, |_, _| true];
    for ps_fails in ps_fails {
        let update = FakeMac {
            ps_fails,
            ..FakeMac::default()
        }
        .apply_update();
        assert!(
            update
                .result
                .is_err_and(|err| err.contains("can't tell whether the app runs"))
        );
        assert_eq!(update.opens, [false; 5]);
        assert_eq!(update.notifications.len(), 1);
        assert_eq!(update.siblings, ["Usine.app"]);
    }
}

/// Catches an update that removes a folder of the user together with the staged bundle.
#[test]
fn an_update_keeps_a_folder_that_is_not_for_staging() {
    let update = FakeMac {
        app_runs: |opens, _| opens >= 1,
        staging: "Downloads",
        ..FakeMac::default()
    }
    .apply_update();

    assert_eq!(update.result, Ok(()));
    assert_eq!(update.siblings, ["Downloads", "Usine.app"]);
}
