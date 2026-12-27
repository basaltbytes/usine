//! What the detached update helpers of macOS and Linux share: their log, their commands, and how
//! often they try to start the updated app.

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use tracing::{info, warn};

use crate::config::{DesktopPaths, atomic_write};

/// Filename of the helper's log inside `DesktopPaths::updates_dir`.
const APPLY_LOG_FILE: &str = "apply.log";
const APPLY_LOG_LINES: usize = 200;

pub(super) const RELAUNCH_ATTEMPTS: u32 = 5;
const POLL_INTERVAL: Duration = Duration::from_millis(100);

type RunCommand = Box<dyn Fn(&mut Command) -> io::Result<Output>>;

/// How the helper spaces its attempts to start the app.
pub(super) struct Pace {
    /// How long an attempt watches for the app.
    pub(super) watch: Duration,
    /// How long the helper waits after a failed attempt.
    pub(super) pause: Duration,
}

impl Pace {
    /// Five attempts take about 20 seconds.
    const DEFAULT: Self = Self {
        watch: Duration::from_secs(3),
        pause: Duration::from_secs(1),
    };
}

/// The process that installs an update while the app is closed.
pub(super) struct ApplyHelper {
    log_file: Option<PathBuf>,
    run: RunCommand,
    pace: Pace,
}

impl ApplyHelper {
    /// Creates the helper that logs to the app's cache folder.
    pub(super) fn discover() -> Self {
        let log_file = match DesktopPaths::discover() {
            Ok(paths) => Some(paths.updates_dir.join(APPLY_LOG_FILE)),
            Err(err) => {
                warn!(error = %err, "The update helper has no folder for its log");
                None
            }
        };
        Self {
            log_file,
            run: Box::new(Command::output),
            pace: Pace::DEFAULT,
        }
    }

    /// Appends `message` to the log as one line, with the time.
    pub(super) fn log(&self, message: &str) {
        info!("{message}");
        let Some(path) = &self.log_file else {
            return;
        };
        if let Err(err) = append_line(path, message) {
            warn!(path = %path.display(), error = %err, "Failed to write the log of the update helper");
        }
    }

    /// Runs `command` to its end.
    pub(super) fn output(&self, command: &mut Command) -> io::Result<Output> {
        (self.run)(command.stdin(Stdio::null()))
    }

    /// Runs `command` and returns what it printed. An exit status other than zero is an error.
    pub(super) fn run(&self, command: &mut Command) -> Result<String, String> {
        let output = self
            .output(command)
            .map_err(|err| format!("{command:?} didn't run: {err}"))?;
        if output.status.success() {
            return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
        }
        let mut error = format!("{command:?} failed with {}", output.status);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stderr.trim().is_empty() {
            // Writing to a string can't fail.
            write!(error, ": {}", stderr.trim()).ok();
        }
        Err(error)
    }

    pub(super) fn remove_dir(&self, path: &Path) {
        if let Err(err) = fs::remove_dir_all(path)
            && err.kind() != io::ErrorKind::NotFound
        {
            self.log(&format!("Failed to remove {}: {err}", path.display()));
        }
    }

    /// Calls `attempt` with its number, from 1, until it succeeds, [`RELAUNCH_ATTEMPTS`] times at
    /// most. Returns the error of the last attempt.
    pub(super) fn relaunch(
        &self,
        mut attempt: impl FnMut(u32) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut number = 1;
        loop {
            self.log(&format!(
                "Starting the app, attempt {number} of {RELAUNCH_ATTEMPTS}"
            ));
            let Err(err) = attempt(number) else {
                self.log("The app is running");
                return Ok(());
            };
            self.log(&format!("Attempt {number} failed: {err}"));
            if number == RELAUNCH_ATTEMPTS {
                return Err(format!("the updated app didn't start: {err}"));
            }
            number += 1;
            thread::sleep(self.pace.pause);
        }
    }

    /// Polls `check` until it returns a value or the time of one attempt is over.
    pub(super) fn watch<T>(&self, mut check: impl FnMut() -> Option<T>) -> Option<T> {
        let deadline = Instant::now() + self.pace.watch;
        loop {
            let found = check();
            if found.is_some() || Instant::now() >= deadline {
                return found;
            }
            thread::sleep(POLL_INTERVAL);
        }
    }
}

fn append_line(path: &Path, message: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let time = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let message = message.lines().collect::<Vec<_>>().join(" ");
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(format!("{time} {message}\n").as_bytes())?;

    let content = fs::read(path)?;
    let content = String::from_utf8_lossy(&content);
    let lines: Vec<&str> = content.lines().collect();
    if let Some(excess) = lines.len().checked_sub(APPLY_LOG_LINES)
        && excess > 0
    {
        let kept = lines[excess..].join("\n") + "\n";
        atomic_write(path, kept.as_bytes()).map_err(io::Error::other)?;
    }
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use tempfile::TempDir;

    use super::*;

    /// A helper that logs to `log_file` and runs its commands through `run`.
    pub(in crate::updater::platform) fn helper(
        log_file: &Path,
        pace: Pace,
        run: impl Fn(&mut Command) -> io::Result<Output> + 'static,
    ) -> ApplyHelper {
        ApplyHelper {
            log_file: Some(log_file.to_owned()),
            run: Box::new(run),
            pace,
        }
    }

    /// Catches a log that grows with every update, or that drops its newest lines.
    #[test]
    fn the_log_keeps_its_last_200_lines() {
        let tmp = TempDir::new().expect("temp dir");
        let log_file = tmp.path().join("updates").join(APPLY_LOG_FILE);
        let helper = helper(&log_file, Pace::DEFAULT, Command::output);

        for number in 1..=203 {
            helper.log(&format!("step {number}\nof the update"));
        }

        let log = fs::read_to_string(&log_file).expect("read the log");
        let lines: Vec<&str> = log.lines().collect();
        assert_eq!(lines.len(), 200);
        assert!(lines[0].ends_with(" step 4 of the update"), "{}", lines[0]);
        assert!(lines[199].ends_with(" step 203 of the update"));
    }
}
