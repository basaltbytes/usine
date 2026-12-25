//! Runs `usine computer` for the app: its check of the agents, their sign-in, and the link that
//! runs the member's conversations here.

use std::collections::{HashMap, VecDeque};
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

use super::logs::{LOG_RING_CAPACITY, drain_readers, open_rotated_log_file, spawn_log_reader};
use super::{append_node_dir_to_path, stop_child_gracefully};
use crate::api::types::HarnessReport;
use crate::commands::{LogLine, LogStream};
use crate::config::{Harnesses, ServerEntry};
use crate::shell_env::{EnvError, resolve_node_binary};

/// How long the check of the agents can take, on a computer that is busy.
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);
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

/// The connection that a link serves.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LinkTarget {
    pub origin: String,
    pub token: String,
    pub id: String,
    pub harnesses: Harnesses,
}

/// Why the app's own command ended without a result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum CommandEnd {
    /// The app stopped it.
    Stopped,
    Failed(String),
}

/// How the app runs the `usine` CLI, with the environment of the member's login shell.
#[derive(Clone)]
pub(crate) struct UsineCli {
    pub program: PathBuf,
    /// What comes before the command, such as the script that Node.js runs.
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub log_file: PathBuf,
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
        })
    }

    /// Checks the agents on this computer, without a model call.
    pub(crate) async fn check(&self, harnesses: &Harnesses) -> Result<Vec<HarnessReport>, String> {
        let mut args = vec!["check".to_owned()];
        args.extend(binaries(harnesses));
        let mut running = self.start(args, None).await?;
        let mut output = String::new();
        let read = async {
            let read = running.stdout.read_to_string(&mut output).await;
            (read, running.child.wait().await)
        };
        let ended = tokio::time::timeout(CHECK_TIMEOUT, read).await;
        let Ok((read, status)) = ended else {
            stop_child_gracefully(&mut running.child, STOP_TIMEOUT).await;
            return Err("The check of the agents took too long".to_owned());
        };
        if !status.is_ok_and(|status| status.success()) || read.is_err() {
            return Err(running.last_error().await);
        }
        serde_json::from_str(output.trim())
            .map_err(|error| format!("The check of the agents has no result: {error}"))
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
                stop_child_gracefully(&mut running.child, STOP_TIMEOUT).await;
                drain.abort();
                return Err(CommandEnd::Stopped);
            }
        };
        drain.abort();
        if status.is_ok_and(|status| status.success()) {
            return Ok(());
        }
        drain_readers(&mut running.readers, Duration::from_millis(250)).await;
        Err(CommandEnd::Failed(last_line(&running.stderr)))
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
                    stop_child_gracefully(&mut running.child, STOP_TIMEOUT).await;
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
        stop_child_gracefully(&mut running.child, STOP_TIMEOUT).await;
        CommandEnd::Failed(running.last_error().await)
    }

    async fn start(&self, args: Vec<String>, token: Option<&str>) -> Result<Running, String> {
        let log = open_rotated_log_file(&self.log_file).map_err(|error| error.to_string())?;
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
        let mut child = command
            .spawn()
            .map_err(|error| format!("Can't start {}: {error}", self.program.display()))?;
        let mut stdin = child.stdin.take();
        if let (Some(stdin), Some(token)) = (&mut stdin, token) {
            let line = Zeroizing::new(format!("{token}\n"));
            if let Err(error) = stdin.write_all(line.as_bytes()).await {
                warn!(%error, "usine computer didn't read its token");
            }
        }
        let stderr = Arc::new(Mutex::new(VecDeque::with_capacity(LOG_RING_CAPACITY)));
        let readers = child.stderr.take().map(|stream| {
            spawn_log_reader(stream, LogStream::Stderr, Arc::clone(&stderr), log, None)
        });
        let stdout = child.stdout.take().ok_or("Can't read usine computer")?;
        Ok(Running {
            child,
            _stdin: stdin,
            stdout,
            stderr,
            readers: readers.into_iter().collect(),
        })
    }
}

impl Running {
    async fn last_error(&mut self) -> String {
        drain_readers(&mut self.readers, Duration::from_millis(250)).await;
        last_line(&self.stderr)
    }
}

/// Returns the last line of a command's errors, which says why it failed.
fn last_line(stderr: &Mutex<VecDeque<LogLine>>) -> String {
    let lines = match stderr.lock() {
        Ok(lines) => lines,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut lines = lines.iter().rev().map(|line| line.text.trim());
    lines
        .find(|line| !line.is_empty())
        .unwrap_or("usine computer ended without a reason")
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
