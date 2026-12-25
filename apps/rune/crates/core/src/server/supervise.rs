//! Rolling crash-window supervisor and graceful `SIGTERM` termination helpers.

use std::collections::VecDeque;
#[cfg(unix)]
use std::io;
use std::process::ExitStatus;
#[cfg(unix)]
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::process::Child;
#[cfg(unix)]
use tokio::process::Command;
use tokio::sync::watch;
use tracing::{debug, info, warn};

/// Default rolling crash-window duration (`60s`).
pub const DEFAULT_CRASH_WINDOW: Duration = Duration::from_secs(60);

/// Number of crashes within `DEFAULT_CRASH_WINDOW` before entering `ServerPhase::Error`.
pub const DEFAULT_MAX_CRASHES: usize = 3;

/// Decision produced by [`CrashWindow::record_crash`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CrashDecision {
    /// Restart after `backoff` (`attempt` is 1-based within the current window).
    Restart { attempt: u32, backoff: Duration },
    /// Too many crashes occurred within the rolling window; stop retrying automatically.
    Exhausted { recent_crashes: usize },
}

/// Rolling crash-window tracker preventing tight restart loops.
#[derive(Clone, Debug)]
pub struct CrashWindow {
    timestamps: VecDeque<Instant>,
    window: Duration,
    max_crashes: usize,
}

impl Default for CrashWindow {
    fn default() -> Self {
        Self::new(DEFAULT_CRASH_WINDOW, DEFAULT_MAX_CRASHES)
    }
}

impl CrashWindow {
    pub fn new(window: Duration, max_crashes: usize) -> Self {
        Self {
            timestamps: VecDeque::new(),
            window,
            max_crashes: max_crashes.max(1),
        }
    }

    /// Records a crash at `now` and returns whether to back off and restart or enter `Error`.
    pub fn record_crash(&mut self, now: Instant) -> CrashDecision {
        while let Some(&oldest) = self.timestamps.front() {
            if now.saturating_duration_since(oldest) >= self.window {
                self.timestamps.pop_front();
            } else {
                break;
            }
        }
        self.timestamps.push_back(now);
        let recent = self.timestamps.len();
        if recent >= self.max_crashes {
            CrashDecision::Exhausted {
                recent_crashes: recent,
            }
        } else {
            let attempt = recent as u32;
            let backoff_secs = 1u64 << attempt.saturating_sub(1).min(2);
            CrashDecision::Restart {
                attempt,
                backoff: Duration::from_secs(backoff_secs),
            }
        }
    }

    /// Clears recorded crashes after a manual retry or instance switch.
    pub fn reset(&mut self) {
        self.timestamps.clear();
    }
}

/// Sends `SIGTERM` synchronously using `/bin/kill` (zero `unsafe` code).
pub fn terminate_pid_sync(pid: u32) {
    #[cfg(unix)]
    {
        let pid_str = pid.to_string();
        let attempt = std::process::Command::new("/bin/kill")
            .args(["-TERM", &pid_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        match attempt {
            Ok(status) => {
                debug!(pid, status = %status, "Sent synchronous SIGTERM to managed server");
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                if let Err(fallback_err) = std::process::Command::new("kill")
                    .args(["-TERM", &pid_str])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                {
                    warn!(pid, error = %fallback_err, "Fallback synchronous SIGTERM failed");
                }
            }
            Err(err) => {
                warn!(pid, error = %err, "Failed to invoke /bin/kill for synchronous SIGTERM");
            }
        }
    }
    #[cfg(not(unix))]
    {
        debug!(
            pid,
            "Skipping Unix SIGTERM helper on non-Unix target; child drop handles termination"
        );
    }
}

/// How long a stop waits for the server before each stronger signal.
#[derive(Clone, Copy, Debug)]
pub struct StopGrace {
    /// From the first `SIGTERM`, which starts the handover, to the second, which ends it.
    pub handover: Duration,
    /// From the second `SIGTERM` to `SIGKILL`.
    pub close: Duration,
}

impl StopGrace {
    /// For a server that didn't start: it has no work to hand over.
    pub const FAILED_START: Self = Self {
        handover: Duration::from_secs(4),
        close: Duration::from_secs(3),
    };

    /// For a server that may run attempts: as long as `usine stop` waits (`apps/server/src/stop.ts`).
    /// Windows has no signal that starts a handover, so a wait there would only delay `kill`.
    pub const HANDOVER: Self = if cfg!(unix) {
        Self {
            handover: Duration::from_secs(360),
            close: Duration::from_secs(60),
        }
    } else {
        Self::FAILED_START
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
    /// Sends the second `SIGTERM` at once. A server that hasn't started to stop gets it right
    /// after the first.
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

/// Stops `child` with `SIGTERM`, a second `SIGTERM`, and `SIGKILL`.
///
/// `@usine/server` answers the first `SIGTERM` with the handover of its attempts, and the second by
/// skipping the rest of it (`apps/server/src/shutdown.ts`). The second one follows after
/// `grace.handover`, or once `skip` changes.
pub async fn stop_child_gracefully(
    child: &mut Child,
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
    if let Some(pid) = pid {
        info!(
            pid,
            handover_ms = grace.handover.as_millis() as u64,
            "Sending initial SIGTERM to local server"
        );
        send_sigterm_async(pid).await;
    }

    let reason = tokio::select! {
        exit = child.wait() => return match exit {
            Ok(status) => {
                info!(status = %status, "Local server exited cleanly after initial SIGTERM");
                Some(status)
            }
            Err(err) => {
                warn!(error = %err, "Error awaiting local server exit after SIGTERM");
                None
            }
        },
        () = tokio::time::sleep(grace.handover) => "timeout",
        () = skipped(skip) => "skipped",
    };

    if let Some(pid) = pid {
        info!(
            pid,
            reason,
            close_ms = grace.close.as_millis() as u64,
            "Local server still hands over; sending second SIGTERM"
        );
        send_sigterm_async(pid).await;
    }

    match tokio::time::timeout(grace.close, child.wait()).await {
        Ok(Ok(status)) => {
            info!(status = %status, "Local server exited cleanly after second SIGTERM");
            Some(status)
        }
        Ok(Err(err)) => {
            warn!(error = %err, "Error awaiting local server exit after second SIGTERM");
            None
        }
        Err(_) => {
            warn!(
                close_ms = grace.close.as_millis() as u64,
                "Local server did not exit in time; escalating to SIGKILL"
            );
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
    }
}

async fn send_sigterm_async(pid: u32) {
    #[cfg(unix)]
    {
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
    #[cfg(not(unix))]
    {
        debug!(pid, "Non-Unix target skipping /bin/kill");
    }
}
