//! How the app asks its managed server to stop: the requests, and how long it waits after each.

#[cfg(unix)]
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::watch;
use tokio::time::Instant;
use tracing::{debug, info, warn};

/// Has the server take stop requests from its standard input (`apps/server/src/input-requests.ts`).
const STOP_REQUESTS_VARIABLE: &str = "USINE_STOP_REQUESTS";

/// How long the server has at most to record the first request on its standard input. It does so
/// before its handover. A release from before these requests, or a server that still starts and has
/// no work, doesn't.
const RECORDED_WITHIN: Duration = Duration::from_secs(10);

/// How long the second `SIGTERM` waits at most for the server to record the first. The system merges
/// a signal into the same one that the server didn't take yet, and the server then gets only one.
#[cfg(unix)]
const SIGNAL_RECORDED_WITHIN: Duration = Duration::from_secs(2);

/// From the second request to `SIGKILL` when the system's session ends, which waits only seconds for
/// the app.
const SESSION_END_CLOSE: Duration = Duration::from_secs(3);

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

/// How long a server that stops can still take.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StopUrgency {
    /// Its whole [`StopGrace`].
    #[default]
    HandOver,
    /// The operator skipped the handover of the server that stopped then.
    Skip,
    /// The system's session ends, for every server from then on.
    SessionEnd,
}

/// Ends the handover of the server that stops, on the operator's request or with the session.
#[derive(Clone, Debug)]
pub struct HandoverSkip(watch::Sender<StopUrgency>);

impl Default for HandoverSkip {
    fn default() -> Self {
        Self(watch::Sender::new(StopUrgency::default()))
    }
}

impl HandoverSkip {
    /// Sends the second request without waiting for the handover. A server that hasn't started to
    /// stop gets it as soon as it took the first.
    pub fn skip(&self) {
        info!("Skipping the handover of the local server");
        self.0.send_modify(|urgency| {
            if *urgency != StopUrgency::SessionEnd {
                *urgency = StopUrgency::Skip;
            }
        });
    }

    /// Skips the handover as [`HandoverSkip::skip`] does, and has the server killed when it still
    /// runs seconds later.
    pub(crate) fn end_session(&self) {
        info!("The session ends; stopping the local server within seconds");
        self.0.send_replace(StopUrgency::SessionEnd);
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<StopUrgency> {
        self.0.subscribe()
    }
}

/// Resolves once the operator skips the handover or the session ends, and never for a server that
/// nobody can skip.
async fn skipped(skip: Option<&mut watch::Receiver<StopUrgency>>) {
    if let Some(rx) = skip {
        // The session can have ended before this server started, which `changed` doesn't report.
        let ended = *rx.borrow() == StopUrgency::SessionEnd;
        if ended || rx.changed().await.is_ok() {
            return;
        }
    }
    std::future::pending::<()>().await;
}

/// Resolves once a server that got the second request has no time left, with the reason.
async fn out_of_time(
    close: Duration,
    skip: Option<&mut watch::Receiver<StopUrgency>>,
) -> &'static str {
    let session_end = async {
        if let Some(rx) = skip
            && rx
                .wait_for(|urgency| *urgency == StopUrgency::SessionEnd)
                .await
                .is_ok()
        {
            return tokio::time::sleep(SESSION_END_CLOSE).await;
        }
        std::future::pending::<()>().await;
    };
    tokio::select! {
        () = tokio::time::sleep(close) => "timeout",
        () = session_end => "session end",
    }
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
        let record = instance_dir.join(".usine").join("instance.json");
        match self {
            #[cfg(unix)]
            Self::Signal => StopRequests::Signal {
                pid: child.id(),
                record,
            },
            Self::Input => StopRequests::Input {
                stdin: child.stdin.take(),
                record,
            },
        }
    }
}

/// The open channel to a server.
pub(super) enum StopRequests {
    #[cfg(unix)]
    Signal {
        pid: Option<u32>,
        /// Where the server records when it got the first request.
        record: PathBuf,
    },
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
            Self::Signal { pid, .. } => {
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

    /// Resolves once it's clear that the server doesn't take the request that was just sent. The
    /// time that it has starts with the first poll.
    fn unanswered(&self) -> impl Future<Output = ()> + use<> {
        let record = match self {
            #[cfg(unix)]
            Self::Signal { .. } => None,
            Self::Input { record, .. } => Some(record.clone()),
        };
        async move {
            if let Some(record) = record
                && tokio::time::timeout(RECORDED_WITHIN, recorded(&record))
                    .await
                    .is_err()
            {
                return;
            }
            std::future::pending::<()>().await;
        }
    }

    /// Resolves once the server can tell another request from the one that was just sent. The time
    /// that it has starts with the call.
    fn distinct(&self) -> impl Future<Output = ()> + use<> {
        let record: Option<(PathBuf, Instant)> = match self {
            #[cfg(unix)]
            Self::Signal { record, .. } => {
                Some((record.clone(), Instant::now() + SIGNAL_RECORDED_WITHIN))
            }
            // Its input keeps every line.
            Self::Input { .. } => None,
        };
        async move {
            if let Some((record, deadline)) = record
                && tokio::time::timeout_at(deadline, recorded(&record))
                    .await
                    .is_err()
            {
                warn!("The local server didn't record the first stop request in time");
            }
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
/// `grace.handover`, or once `skip` changes, but not before the server can tell it from the first.
/// A server that takes no request is killed, whether or not it got the second one, and so is one
/// that outlives the end of the session by seconds.
pub(super) async fn stop_child_gracefully(
    child: &mut Child,
    requests: &mut StopRequests,
    grace: StopGrace,
    mut skip: Option<&mut watch::Receiver<StopUrgency>>,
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
    // One deadline for both requests, so that a skip never extends it.
    let mut unanswered = std::pin::pin!(requests.unanswered());
    let distinct = requests.distinct();
    let handover_ends = async {
        let reason = tokio::select! {
            () = tokio::time::sleep(grace.handover) => "timeout",
            () = skipped(skip.as_deref_mut()) => "skipped",
        };
        distinct.await;
        reason
    };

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
        reason = handover_ends => reason,
        () = &mut unanswered => return kill(child, "no answer").await,
    };

    info!(
        ?pid,
        reason,
        close_ms = grace.close.as_millis() as u64,
        "Local server still hands over; sending the second request"
    );
    requests.send().await;

    let reason = tokio::select! {
        exit = child.wait() => return match exit {
            Ok(status) => {
                info!(status = %status, "Local server exited cleanly after the second request");
                Some(status)
            }
            Err(err) => {
                warn!(error = %err, "Error awaiting local server exit after the second request");
                None
            }
        },
        reason = out_of_time(grace.close, skip) => reason,
        () = &mut unanswered => "no answer",
    };
    kill(child, reason).await
}

async fn kill(child: &mut Child, reason: &'static str) -> Option<ExitStatus> {
    warn!(pid = ?child.id(), reason, "The local server didn't stop when asked; killing it");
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
pub(super) async fn send_sigterm(pid: u32) {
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
