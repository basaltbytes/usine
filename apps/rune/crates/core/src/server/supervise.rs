//! Rolling crash-window supervisor, and the last `SIGTERM` for a server that the app leaves.

use std::collections::VecDeque;
#[cfg(unix)]
use std::io;
#[cfg(unix)]
use std::process::Stdio;
use std::time::{Duration, Instant};

use tracing::debug;
#[cfg(unix)]
use tracing::warn;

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
