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

/// Stops `child` gracefully with two-stage `SIGTERM` up to `timeout`, falling back to `SIGKILL`.
///
/// `@usine/server` treats the 1st `SIGTERM` as graceful drain and the 2nd `SIGTERM` as
/// cancel-and-close (`apps/server/src/shutdown.ts`), so escalating at ~55% of `timeout` lets the
/// server cancel active attempts and release its instance lock cleanly before `SIGKILL`.
pub async fn stop_child_gracefully(child: &mut Child, timeout: Duration) -> Option<ExitStatus> {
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
            timeout_ms = timeout.as_millis() as u64,
            "Sending initial SIGTERM to local server"
        );
        send_sigterm_async(pid).await;
    }

    let first_wait = timeout.mul_f32(0.55);
    let second_wait = timeout.saturating_sub(first_wait);

    match tokio::time::timeout(first_wait, child.wait()).await {
        Ok(Ok(status)) => {
            info!(status = %status, "Local server exited cleanly after initial SIGTERM");
            return Some(status);
        }
        Ok(Err(err)) => {
            warn!(error = %err, "Error awaiting local server exit after SIGTERM");
            return None;
        }
        Err(_) => {}
    }

    if let Some(pid) = pid {
        info!(
            pid,
            remaining_ms = second_wait.as_millis() as u64,
            "Local server still draining; sending second SIGTERM to cancel and close"
        );
        send_sigterm_async(pid).await;
    }

    match tokio::time::timeout(second_wait, child.wait()).await {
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
                timeout_ms = timeout.as_millis() as u64,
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
