//! Whether an update leaves the user with one running app, against scripted answers of `open` and
//! `ps`.

use std::os::unix::fs::symlink;
use std::time::Duration;

use tempfile::TempDir;

use super::*;
use crate::updater::platform::helper::tests::{Answer, FakeSystem};
use crate::updater::platform::macos::tests::create_fake_bundle;
use crate::updater::platform::macos::{ApplyUpdateArgs, run_apply_update};

const EXECUTABLE: &str = "Contents/MacOS/usine-rune";

/// How a Mac behaves during an update. The functions get the number of calls of `open` so far and
/// the time since the update began.
struct FakeMac {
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
                // The app that the update replaces is gone.
                "/bin/kill" => Answer {
                    code: 1,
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

        assert_eq!(
            fs::read_to_string(installed.join(EXECUTABLE)).expect("read the installed app"),
            "binary-0.11.0"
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

    assert!(update.result.is_err());
    assert_eq!(update.opens, [false, false, false, true, true]);
    // Five attempts of three seconds, and four pauses of one second.
    assert_eq!(update.took, Duration::from_secs(19));
    assert_eq!(update.notifications.len(), 1);
    assert!(update.notifications[0][1].contains("Usine was updated. Open it from Applications."));
    assert!(update.log.contains("no process of the app shows"));
    assert_eq!(update.siblings, ["Usine.app"]);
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
        assert!(update.result.is_err());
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
