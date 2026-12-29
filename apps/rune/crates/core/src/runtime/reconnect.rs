//! Connects again to a remote instance that a restart keeps from answering.

use std::time::{Duration, Instant};

use tracing::{debug, info, warn};

use crate::api::client::ApiError;
use crate::commands::ServerPhase;
use crate::runtime::actor::RuntimeActor;
use crate::runtime::fetch::InternalEvent;

/// When the app tries again. The delay doubles from `first` to `longest`.
#[derive(Clone, Copy)]
pub(super) struct ReconnectSchedule {
    pub first: Duration,
    pub longest: Duration,
    /// How long after the first attempt the app stops: an upgrade takes up to five minutes.
    pub period: Duration,
}

impl Default for ReconnectSchedule {
    fn default() -> Self {
        Self {
            first: Duration::from_secs(1),
            longest: Duration::from_secs(10),
            period: Duration::from_secs(5 * 60),
        }
    }
}

impl ReconnectSchedule {
    /// The delay before `attempt`, which is 1 for the first one after a failure.
    fn delay(&self, attempt: u32) -> Duration {
        let factor = 2u32.saturating_pow(attempt.saturating_sub(1));
        self.first.saturating_mul(factor).min(self.longest)
    }
}

/// The attempts to reach a remote instance, kept between two of them.
pub(super) struct Reconnect {
    /// When the first attempt started.
    pub since: Instant,
    /// What the secret store had at the first attempt. Each read of it can ask the user.
    pub saved_token: Option<String>,
}

impl RuntimeActor {
    /// Schedules another attempt to connect to `origin` when a restart can explain `err` and the
    /// schedule has time left. Shows the error otherwise.
    pub(super) fn on_remote_unreachable(
        &mut self,
        origin: &str,
        err: &ApiError,
        reconnect: Reconnect,
        failed_attempt: u32,
        gen_id: u64,
    ) {
        let elapsed = reconnect.since.elapsed();
        let restart = err.restart_explains();
        if !restart || elapsed >= self.reconnect_schedule.period {
            warn!(
                %origin, error = %err, restart, failed_attempt,
                elapsed_ms = elapsed.as_millis() as u64,
                "Could not connect to the remote instance; awaiting manual retry"
            );
            self.enter_terminal_error(
                format!("Could not connect to {origin}: {err}"),
                failed_attempt,
            );
            return;
        }

        let attempt = failed_attempt + 1;
        let delay = self.reconnect_schedule.delay(attempt);
        info!(
            %origin, error = %err, attempt,
            delay_ms = delay.as_millis() as u64,
            "Remote instance doesn't answer; scheduling another attempt"
        );
        self.reconnect = Some(reconnect);
        self.snapshot.phase = ServerPhase::Reconnecting;
        self.snapshot.restart_attempt = attempt;
        self.emit_snapshot();
        self.schedule_boot(delay, gen_id);
    }

    /// Stops the attempts to connect again, such as when the user signs out.
    pub(super) fn cancel_reconnect(&mut self) {
        if self.reconnect.take().is_none() {
            return;
        }
        info!("Stopped connecting again to the remote instance");
        self.bump_gen();
        self.snapshot.phase = ServerPhase::Idle;
        self.snapshot.restart_attempt = 0;
    }

    /// Boots the active target after `delay`, unless generation `gen_id` has ended by then.
    pub(super) fn schedule_boot(&self, delay: Duration, gen_id: u64) {
        let tx = self.internal_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if tx
                .send(InternalEvent::RestartDue { generation: gen_id })
                .is_err()
            {
                debug!("Actor closed before the scheduled boot");
            }
        });
    }
}
