//! Runs `usine computer` for the app: its check of the agents, their sign-in, and the link that
//! runs the member's conversations here.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{debug, info, warn};
use zeroize::Zeroizing;

use super::append_node_dir_to_path;
use super::logs::{
    LOG_RING_CAPACITY, drain_readers, hide_sign_in, open_rotated_log_file, spawn_log_reader,
};
#[cfg(unix)]
use super::stop::send_sigterm;
use crate::api::types::HarnessReport;
use crate::commands::{CommandFailure, LogLine, LogStream};
use crate::config::{Harnesses, ServerEntry};
use crate::shell_env::{EnvError, is_executable_file, resolve_node_binary};

/// How long the check of the agents can take, on a computer that is busy.
pub(crate) const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// Why a link ended for good (`apps/server/src/computer/errors.ts::LinkEndReason`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LinkEndReason {
    Replaced,
    Removed,
    Limit,
    UpdateComputer,
    UpdateInstance,
    Refused,
}

/// A line that `usine computer --report` writes (`apps/server/src/computer/report.ts`).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "_tag")]
pub(crate) enum ComputerReport {
    Connected {
        name: String,
    },
    Disconnected,
    Turns {
        open: u64,
    },
    Ended {
        reason: LinkEndReason,
        message: String,
    },
}

/// The token of a link, for the command's standard input and for requests to the link's instance.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LinkToken(Zeroizing<String>);

impl LinkToken {
    pub(crate) fn new(token: String) -> Self {
        Self(Zeroizing::new(token))
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for LinkToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// The connection that a link serves.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LinkTarget {
    pub origin: String,
    pub token: LinkToken,
    pub id: String,
    pub harnesses: Harnesses,
}

/// Why the app's own command ended without a result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum CommandEnd {
    /// The app stopped it.
    Stopped,
    Failed(CommandFailure),
}

/// How the app runs the `usine` CLI, with the environment of the member's login shell.
#[derive(Clone)]
pub(crate) struct UsineCli {
    pub program: PathBuf,
    /// What comes before the command, such as the script that Node.js runs.
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub log_file: PathBuf,
    /// How long the check of the agents can take.
    pub check_timeout: Duration,
}

/// A command that runs. Standard input stays open while it does: the CLI ends a link when it
/// closes, and an agent's sign-in can read it.
struct Running {
    child: Child,
    _stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    stderr: Arc<Mutex<VecDeque<LogLine>>>,
    readers: Vec<JoinHandle<()>>,
}

impl UsineCli {
    pub(crate) fn new(
        entry: ServerEntry,
        mut env: HashMap<String, String>,
        log_file: PathBuf,
    ) -> Result<Self, EnvError> {
        let (program, args) = match entry {
            ServerEntry::Executable(program) => (program, Vec::new()),
            ServerEntry::NodeScript(script) => {
                let node = resolve_node_binary(&env)?;
                append_node_dir_to_path(&mut env, &node);
                (node, vec![script.to_string_lossy().into_owned()])
            }
        };
        Ok(Self {
            program,
            args,
            env,
            log_file,
            check_timeout: CHECK_TIMEOUT,
        })
    }

    /// Checks the agents on this computer, without a model call.
    pub(crate) async fn check(
        &self,
        harnesses: &Harnesses,
    ) -> Result<Vec<HarnessReport>, CommandFailure> {
        let mut args = vec!["check".to_owned()];
        args.extend(binaries(harnesses));
        let mut running = self.start(args, None).await?;
        let mut output = String::new();
        let read = async {
            let read = running.stdout.read_to_string(&mut output).await;
            (read, running.child.wait().await)
        };
        let ended = tokio::time::timeout(self.check_timeout, read).await;
        let Ok((read, status)) = ended else {
            stop_command(&mut running.child).await;
            return Err(CommandFailure::TimedOut);
        };
        if !status.is_ok_and(|status| status.success()) || read.is_err() {
            return Err(failure(&mut running.readers, &running.stderr, harnesses).await);
        }
        serde_json::from_str(output.trim()).map_err(|error| {
            warn!(%error, "The check of the agents has no result");
            CommandFailure::Ended
        })
    }

    /// Runs the sign-in of `harness`, which opens the browser, until it ends or `stop` says so.
    pub(crate) async fn sign_in(
        &self,
        harness: &str,
        harnesses: &Harnesses,
        mut stop: watch::Receiver<bool>,
    ) -> Result<(), CommandEnd> {
        let mut args = vec!["sign-in".to_owned(), harness.to_owned()];
        args.extend(binaries(harnesses));
        let mut running = self.start(args, None).await.map_err(CommandEnd::Failed)?;
        // The agent writes the address of its sign-in page here, and stops when nothing reads it.
        let mut output = BufReader::new(running.stdout).lines();
        let drain =
            tokio::spawn(async move { while let Ok(Some(_)) = output.next_line().await {} });
        let status = tokio::select! {
            status = running.child.wait() => status,
            () = stopped(&mut stop) => {
                stop_command(&mut running.child).await;
                drain.abort();
                return Err(CommandEnd::Stopped);
            }
        };
        drain.abort();
        if status.is_ok_and(|status| status.success()) {
            return Ok(());
        }
        let failure = failure(&mut running.readers, &running.stderr, harnesses).await;
        Err(CommandEnd::Failed(failure))
    }

    /// Runs the link of `target` until it ends or `stop` says so, and passes on what it reports.
    pub(crate) async fn link(
        &self,
        target: &LinkTarget,
        name: &str,
        stop: &mut watch::Receiver<bool>,
        mut report: impl FnMut(ComputerReport),
    ) -> CommandEnd {
        let mut args = vec![target.origin.clone()];
        args.extend(["--id", &target.id, "--name", name, "--report"].map(str::to_owned));
        args.extend(binaries(&target.harnesses));
        let mut running = match self.start(args, Some(&target.token)).await {
            Ok(running) => running,
            Err(error) => return CommandEnd::Failed(error),
        };
        let mut lines = BufReader::new(&mut running.stdout).lines();
        loop {
            let line = tokio::select! {
                line = lines.next_line() => line,
                () = stopped(stop) => {
                    stop_command(&mut running.child).await;
                    return CommandEnd::Stopped;
                }
            };
            match line {
                Ok(Some(line)) => match serde_json::from_str(&line) {
                    Ok(read) => report(read),
                    Err(error) => debug!(%error, "Ignoring an unknown report of usine computer"),
                },
                Ok(None) | Err(_) => break,
            }
        }
        stop_command(&mut running.child).await;
        let harnesses = &target.harnesses;
        CommandEnd::Failed(failure(&mut running.readers, &running.stderr, harnesses).await)
    }

    async fn start(
        &self,
        args: Vec<String>,
        token: Option<&LinkToken>,
    ) -> Result<Running, CommandFailure> {
        let log = open_rotated_log_file(&self.log_file).map_err(|error| {
            warn!(%error, "The log of usine computer can't be opened");
            CommandFailure::NoCommand
        })?;
        let mut command = Command::new(&self.program);
        command
            .args(&self.args)
            .arg("computer")
            .args(&args)
            .env_clear()
            .envs(&self.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        info!(program = %self.program.display(), command = ?args.first(), "Starting usine computer");
        let mut child = command.spawn().map_err(|error| {
            warn!(program = %self.program.display(), %error, "usine computer can't start");
            CommandFailure::NoCommand
        })?;
        let mut stdin = child.stdin.take();
        if let (Some(stdin), Some(LinkToken(token))) = (&mut stdin, token) {
            let line = Zeroizing::new(format!("{}\n", token.as_str()));
            if let Err(error) = stdin.write_all(line.as_bytes()).await {
                warn!(%error, "usine computer didn't read its token");
            }
        }
        let stderr = Arc::new(Mutex::new(VecDeque::with_capacity(LOG_RING_CAPACITY)));
        let readers = child.stderr.take().map(|stream| {
            let buffer = Arc::clone(&stderr);
            spawn_log_reader(stream, LogStream::Stderr, buffer, log, None, hide_sign_in)
        });
        let stdout = child.stdout.take().ok_or(CommandFailure::NoCommand)?;
        Ok(Running {
            child,
            _stdin: stdin,
            stdout,
            stderr,
            readers: readers.into_iter().collect(),
        })
    }
}

/// Asks a command that still runs to end, and kills it after [`STOP_TIMEOUT`]. Windows has no signal
/// to ask with.
async fn stop_command(child: &mut Child) {
    if let Ok(Some(status)) = child.try_wait() {
        debug!(%status, "usine computer already ended");
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        send_sigterm(pid).await;
    }
    match tokio::time::timeout(STOP_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => info!(%status, "usine computer ended"),
        Ok(Err(error)) => warn!(%error, "The end of usine computer can't be read"),
        Err(_) => {
            warn!("usine computer didn't end when asked; killing it");
            if let Err(error) = child.kill().await {
                warn!(%error, "usine computer can't be killed");
            }
        }
    }
}

/// Returns why a command failed, as far as the member can act on it, and logs its last error.
async fn failure(
    readers: &mut Vec<JoinHandle<()>>,
    stderr: &Mutex<VecDeque<LogLine>>,
    harnesses: &Harnesses,
) -> CommandFailure {
    drain_readers(readers, Duration::from_millis(250)).await;
    warn!(reason = %last_line(stderr), "usine computer failed");
    broken_path(harnesses).unwrap_or(CommandFailure::Ended)
}

/// Returns the member's own path of an agent that has no program, if there is one.
fn broken_path(harnesses: &Harnesses) -> Option<CommandFailure> {
    harnesses.iter().find_map(|(harness, settings)| {
        let path = settings.path.as_ref()?;
        (!is_executable_file(path)).then(|| CommandFailure::BrokenPath {
            harness: harness.clone(),
            path: path.clone(),
        })
    })
}

/// Returns the last line of a command's errors.
fn last_line(stderr: &Mutex<VecDeque<LogLine>>) -> String {
    let lines = match stderr.lock() {
        Ok(lines) => lines,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut lines = lines.iter().rev().map(|line| line.text.trim());
    lines
        .find(|line| !line.is_empty())
        .unwrap_or("It wrote no error")
        .to_owned()
}

async fn stopped(stop: &mut watch::Receiver<bool>) {
    if stop.wait_for(|stop| *stop).await.is_err() {
        debug!("The app no longer waits for usine computer");
    }
}

/// Returns the flags for the member's own binaries.
fn binaries(harnesses: &Harnesses) -> Vec<String> {
    let path = |harness: &str| -> Option<&Path> { harnesses.get(harness)?.path.as_deref() };
    ["claude", "codex"]
        .into_iter()
        .filter_map(|harness| Some((harness, path(harness)?)))
        .flat_map(|(harness, path)| [format!("--{harness}"), path.to_string_lossy().into_owned()])
        .collect()
}
