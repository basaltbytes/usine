//! What the detached update helpers of macOS and Linux share: their log, their commands, and how
//! often they try to start the updated app.

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use tracing::{info, warn};

use crate::config::{DesktopPaths, atomic_write};
use crate::updater::platform::remove_dir_if_exists;

/// Filename of the helper's log inside `DesktopPaths::updates_dir`.
const APPLY_LOG_FILE: &str = "apply.log";
const APPLY_LOG_LINES: usize = 200;

pub(super) const RELAUNCH_ATTEMPTS: u32 = 5;
/// How long an attempt watches the app.
pub(super) const ATTEMPT_WATCH: Duration = Duration::from_secs(3);
/// How long the helper waits after a failed attempt.
const ATTEMPT_PAUSE: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// Returns the exit status of a started process once it has ended.
pub(super) type PollExit = Box<dyn FnMut() -> io::Result<Option<ExitStatus>>>;

/// The commands and the clock of an [`ApplyHelper`]. Tests replace them.
pub(super) trait System {
    /// Runs `command` to its end.
    fn output(&self, command: &mut Command) -> io::Result<Output>;
    /// Starts `command`, which keeps running after the helper ends.
    fn start(&self, command: &mut Command) -> io::Result<PollExit>;
    fn now(&self) -> Instant;
    fn sleep(&self, time: Duration);
}

struct HostSystem;

impl System for HostSystem {
    fn output(&self, command: &mut Command) -> io::Result<Output> {
        command.output()
    }

    fn start(&self, command: &mut Command) -> io::Result<PollExit> {
        let mut child = command.spawn()?;
        Ok(Box::new(move || child.try_wait()))
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    fn sleep(&self, time: Duration) {
        thread::sleep(time);
    }
}

/// The process that installs an update while the app is closed.
pub(super) struct ApplyHelper {
    log_file: Option<PathBuf>,
    system: Box<dyn System>,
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
            system: Box::new(HostSystem),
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
        self.system.output(command.stdin(Stdio::null()))
    }

    /// Starts `command` without waiting for its end.
    pub(super) fn start(&self, command: &mut Command) -> io::Result<PollExit> {
        self.system.start(
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null()),
        )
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
        if let Err(err) = remove_dir_if_exists(path) {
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
            self.system.sleep(ATTEMPT_PAUSE);
        }
    }

    /// Polls `check` until it finds a value or `limit` is over. Returns the result of the last
    /// check, so a failed check is never taken for one that found nothing.
    pub(super) fn watch<T>(
        &self,
        limit: Duration,
        mut check: impl FnMut() -> Result<Option<T>, String>,
    ) -> Result<Option<T>, String> {
        let deadline = self.system.now() + limit;
        let mut logged = None;
        loop {
            let result = check();
            if let Err(err) = &result
                && logged.as_ref() != Some(err)
            {
                self.log(&format!("Failed to check the app: {err}"));
                logged = Some(err.clone());
            }
            if matches!(result, Ok(Some(_))) || self.system.now() >= deadline {
                return result;
            }
            self.system.sleep(POLL_INTERVAL);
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
    #[cfg(unix)]
    use std::cell::{Cell, RefCell};
    #[cfg(unix)]
    use std::rc::Rc;

    use tempfile::TempDir;

    use super::*;

    /// What a command of a [`FakeSystem`] prints, and how it ends.
    #[cfg(unix)]
    #[derive(Clone, Default)]
    pub(in crate::updater::platform) struct Answer {
        pub(in crate::updater::platform) code: i32,
        pub(in crate::updater::platform) stdout: String,
        pub(in crate::updater::platform) stderr: &'static str,
        /// How long a started command runs.
        pub(in crate::updater::platform) runs_for: Duration,
        /// Why the command can't run.
        pub(in crate::updater::platform) spawn_error: Option<io::ErrorKind>,
        /// Why every check of a started command fails.
        pub(in crate::updater::platform) poll_error: Option<io::ErrorKind>,
    }

    #[cfg(unix)]
    type Respond = Box<dyn Fn(&FakeSystem, &str) -> Answer>;

    /// A system that starts no process, and whose clock moves only while the helper sleeps.
    #[cfg(unix)]
    pub(in crate::updater::platform) struct FakeSystem {
        started: Instant,
        elapsed: Rc<Cell<Duration>>,
        commands: RefCell<Vec<Vec<String>>>,
        respond: Respond,
    }

    #[cfg(unix)]
    impl FakeSystem {
        /// Creates a system where `respond` answers each command, given its program.
        pub(in crate::updater::platform) fn new(
            respond: impl Fn(&Self, &str) -> Answer + 'static,
        ) -> Rc<Self> {
            Rc::new(Self {
                started: Instant::now(),
                elapsed: Rc::default(),
                commands: RefCell::default(),
                respond: Box::new(respond),
            })
        }

        /// Creates the helper that runs on this system and logs to `log_file`.
        pub(in crate::updater::platform) fn helper(
            self: &Rc<Self>,
            log_file: &Path,
        ) -> ApplyHelper {
            ApplyHelper {
                log_file: Some(log_file.to_owned()),
                system: Box::new(Rc::clone(self)),
            }
        }

        pub(in crate::updater::platform) fn elapsed(&self) -> Duration {
            self.elapsed.get()
        }

        /// Returns the arguments of each call of `program`.
        pub(in crate::updater::platform) fn calls(&self, program: &str) -> Vec<Vec<String>> {
            self.commands
                .borrow()
                .iter()
                .filter(|command| command[0] == program)
                .map(|command| command[1..].to_vec())
                .collect()
        }

        fn answer(&self, command: &Command) -> io::Result<Answer> {
            let command: Vec<String> = std::iter::once(command.get_program())
                .chain(command.get_args())
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect();
            let program = command[0].clone();
            self.commands.borrow_mut().push(command);
            let answer = (self.respond)(self, &program);
            answer
                .spawn_error
                .map_or(Ok(answer), |kind| Err(kind.into()))
        }
    }

    #[cfg(unix)]
    fn exit_status(code: i32) -> ExitStatus {
        use std::os::unix::process::ExitStatusExt as _;

        ExitStatus::from_raw(code << 8)
    }

    #[cfg(unix)]
    impl System for Rc<FakeSystem> {
        fn output(&self, command: &mut Command) -> io::Result<Output> {
            let answer = self.answer(command)?;
            Ok(Output {
                status: exit_status(answer.code),
                stdout: answer.stdout.into_bytes(),
                stderr: answer.stderr.as_bytes().to_vec(),
            })
        }

        fn start(&self, command: &mut Command) -> io::Result<PollExit> {
            let answer = self.answer(command)?;
            let elapsed = Rc::clone(&self.elapsed);
            let end = elapsed.get().saturating_add(answer.runs_for);
            Ok(Box::new(move || {
                if let Some(kind) = answer.poll_error {
                    return Err(kind.into());
                }
                Ok((elapsed.get() >= end).then(|| exit_status(answer.code)))
            }))
        }

        fn now(&self) -> Instant {
            self.started + self.elapsed.get()
        }

        fn sleep(&self, time: Duration) {
            self.elapsed.set(self.elapsed.get() + time);
        }
    }

    /// Catches a log that grows with every update, or that drops its newest lines.
    #[test]
    fn the_log_keeps_its_last_200_lines() {
        let tmp = TempDir::new().expect("temp dir");
        let log_file = tmp.path().join("updates").join(APPLY_LOG_FILE);
        let helper = ApplyHelper {
            log_file: Some(log_file.clone()),
            system: Box::new(HostSystem),
        };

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
