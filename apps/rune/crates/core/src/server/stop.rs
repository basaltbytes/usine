//! How the app asks its managed server to stop: the requests, and how long it waits after each.

#[cfg(unix)]
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::watch;
use tracing::{debug, info, warn};

/// Has the server take stop requests from its standard input (`apps/server/src/input-requests.ts`).
const STOP_REQUESTS_VARIABLE: &str = "USINE_STOP_REQUESTS";

/// How long the server has at most to record the first request on its standard input. It does so
/// before its handover. A release from before these requests, or a server that still starts and has
/// no work, doesn't.
const RECORDED_WITHIN: Duration = Duration::from_secs(10);

/// How long a stop waits for the server before each stronger step.
#[derive(Clone, Copy, Debug)]
pub struct StopGrace {
    /// From the first request, which starts the handover, to the second, which ends it.
    pub handover: Duration,
    /// From the second request to `SIGKILL`.
    pub close: Duration,
}

impl StopGrace {
    /// For a server that didn't start: it has no work to hand over.
    pub const FAILED_START: Self = Self {
        handover: Duration::from_secs(4),
        close: Duration::from_secs(3),
    };

    /// For a server that may run attempts: as long as `usine stop` waits (`apps/server/src/stop.ts`).
    pub const HANDOVER: Self = Self {
        handover: Duration::from_secs(360),
        close: Duration::from_secs(60),
    };

    /// The longest that a stop waits before `SIGKILL`.
    pub const fn total(self) -> Duration {
        self.handover.saturating_add(self.close)
    }
}

/// Ends the handover of the server that stops, on the operator's request.
#[derive(Clone, Debug)]
pub struct HandoverSkip(watch::Sender<()>);

impl Default for HandoverSkip {
    fn default() -> Self {
        Self(watch::Sender::new(()))
    }
}

impl HandoverSkip {
    /// Sends the second request at once. A server that hasn't started to stop gets it right after
    /// the first.
    pub fn skip(&self) {
        info!("Skipping the handover of the local server");
        self.0.send_replace(());
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<()> {
        self.0.subscribe()
    }
}

/// Resolves once the operator skips the handover, and never for a server that nobody can skip.
async fn skipped(skip: Option<&mut watch::Receiver<()>>) {
    if let Some(rx) = skip
        && rx.changed().await.is_ok()
    {
        return;
    }
    std::future::pending::<()>().await;
}

/// How a stop request reaches the server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopChannel {
    /// `SIGTERM`.
    #[cfg(unix)]
    Signal,
    /// A line on its standard input. Windows has no signal that the server can answer with a
    /// handover.
    Input,
}

impl StopChannel {
    #[cfg(unix)]
    pub const PLATFORM: Self = Self::Signal;
    #[cfg(not(unix))]
    pub const PLATFORM: Self = Self::Input;

    /// Gives the server that `command` spawns the input that this channel needs.
    pub(super) fn prepare(self, command: &mut Command) {
        match self {
            #[cfg(unix)]
            Self::Signal => command.stdin(Stdio::null()),
            Self::Input => command
                .stdin(Stdio::piped())
                .env(STOP_REQUESTS_VARIABLE, "stdin"),
        };
    }

    /// Takes over the requests to `child`, whose instance is in `instance_dir`.
    pub(super) fn open(self, child: &mut Child, instance_dir: &Path) -> StopRequests {
        match self {
            #[cfg(unix)]
            Self::Signal => StopRequests::Signal { pid: child.id() },
            Self::Input => StopRequests::Input {
                stdin: child.stdin.take(),
                record: instance_dir.join(".usine").join("instance.json"),
            },
        }
    }
}

/// The open channel to a server.
pub(super) enum StopRequests {
    #[cfg(unix)]
    Signal { pid: Option<u32> },
    Input {
        stdin: Option<ChildStdin>,
        /// Where the server records when it got the first request.
        record: PathBuf,
    },
}

impl StopRequests {
    async fn send(&mut self) {
        match self {
            #[cfg(unix)]
            Self::Signal { pid } => {
                if let Some(pid) = pid {
                    send_sigterm(*pid).await;
                }
            }
            Self::Input { stdin, .. } => {
                let Some(stdin) = stdin else {
                    warn!("The local server has no input for a stop request");
                    return;
                };
                let sent = match stdin.write_all(b"stop\n").await {
                    Ok(()) => stdin.flush().await,
                    Err(err) => Err(err),
                };
                match sent {
                    Ok(()) => debug!("Wrote a stop request to the local server"),
                    Err(err) => warn!(error = %err, "Failed to write a stop request"),
                }
            }
        }
    }

    /// Resolves once it's clear that the server doesn't take the request that was sent.
    async fn unanswered(&self) {
        let record = match self {
            #[cfg(unix)]
            Self::Signal { .. } => return std::future::pending().await,
            Self::Input { record, .. } => record,
        };
        if tokio::time::timeout(RECORDED_WITHIN, recorded(record))
            .await
            .is_ok()
        {
            std::future::pending::<()>().await;
        }
    }
}

/// Resolves once the server's record says that it stops.
async fn recorded(record: &Path) {
    loop {
        if let Ok(raw) = tokio::fs::read(record).await
            && let Ok(value) = serde_json::from_slice::<serde_json::Value>(&raw)
            && value.get("stoppingSince").is_some()
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Stops `child` with a request, a second request, and `SIGKILL`.
///
/// `@usine/server` answers the first request with the handover of its attempts, and the second by
/// skipping the rest of it (`apps/server/src/shutdown.ts`). The second one follows after
/// `grace.handover`, or once `skip` changes. A server that takes no request is killed.
pub(super) async fn stop_child_gracefully(
    child: &mut Child,
    requests: &mut StopRequests,
    grace: StopGrace,
    skip: Option<&mut watch::Receiver<()>>,
) -> Option<ExitStatus> {
    match child.try_wait() {
        Ok(Some(status)) => {
            debug!(status = %status, "Managed server already exited before stop");
            return Some(status);
        }
        Ok(None) => {}
        Err(err) => {
            warn!(error = %err, "Failed to poll child exit status before stop");
        }
    }

    let pid = child.id();
    info!(
        ?pid,
        handover_ms = grace.handover.as_millis() as u64,
        "Asking the local server to stop"
    );
    requests.send().await;

    let reason = tokio::select! {
        exit = child.wait() => return match exit {
            Ok(status) => {
                info!(status = %status, "Local server exited cleanly after the first request");
                Some(status)
            }
            Err(err) => {
                warn!(error = %err, "Error awaiting local server exit after the first request");
                None
            }
        },
        () = tokio::time::sleep(grace.handover) => "timeout",
        () = skipped(skip) => "skipped",
        () = requests.unanswered() => {
            warn!(?pid, "The local server takes no stop request; killing it");
            return kill(child).await;
        }
    };

    info!(
        ?pid,
        reason,
        close_ms = grace.close.as_millis() as u64,
        "Local server still hands over; sending the second request"
    );
    requests.send().await;

    match tokio::time::timeout(grace.close, child.wait()).await {
        Ok(Ok(status)) => {
            info!(status = %status, "Local server exited cleanly after the second request");
            Some(status)
        }
        Ok(Err(err)) => {
            warn!(error = %err, "Error awaiting local server exit after the second request");
            None
        }
        Err(_) => {
            warn!(
                close_ms = grace.close.as_millis() as u64,
                "Local server did not exit in time; escalating to SIGKILL"
            );
            kill(child).await
        }
    }
}

async fn kill(child: &mut Child) -> Option<ExitStatus> {
    if let Err(err) = child.kill().await {
        warn!(error = %err, "SIGKILL failed on local server");
    }
    match child.wait().await {
        Ok(status) => Some(status),
        Err(err) => {
            warn!(error = %err, "Failed to reap local server after SIGKILL");
            None
        }
    }
}

#[cfg(unix)]
async fn send_sigterm(pid: u32) {
    let pid_str = pid.to_string();
    let attempt = Command::new("/bin/kill")
        .args(["-TERM", &pid_str])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
    match attempt {
        Ok(status) => debug!(pid, status = %status, "Sent async SIGTERM to managed server"),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            if let Err(fallback_err) = Command::new("kill")
                .args(["-TERM", &pid_str])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await
            {
                warn!(pid, error = %fallback_err, "Fallback async SIGTERM failed");
            }
        }
        Err(err) => warn!(pid, error = %err, "Failed to run /bin/kill for SIGTERM"),
    }
}
