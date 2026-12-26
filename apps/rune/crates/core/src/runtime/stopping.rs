//! The wait for a local server that stops.

use std::time::Duration;

use tracing::{debug, info};

use crate::api::client::UsineClient;
use crate::commands::{BackendEvent, ServerPhase};
use crate::runtime::actor::RuntimeActor;

/// Most stops take less, and a notice that shows for a moment only flickers.
const STOPPING_NOTICE_DELAY: Duration = Duration::from_secs(1);

/// The time between two reads of the runs that a stop waits for, and the limit of each read.
const STOPPING_READ_INTERVAL: Duration = Duration::from_secs(1);

impl RuntimeActor {
    /// Awaits the stop of a server, and tells the operator about one that takes long, with the runs
    /// that it waits for. The callers publish what follows it.
    pub(super) async fn stopping(&mut self, stop: impl Future<Output = ()>) {
        let mut stop = std::pin::pin!(stop);
        tokio::select! {
            () = &mut stop => return,
            () = tokio::time::sleep(STOPPING_NOTICE_DELAY) => {}
        }
        let client = self.client.clone();
        let mut told = None;
        loop {
            let read = tokio::select! {
                () = &mut stop => return,
                read = runs_in_short_step(client.as_deref()) => read,
            };
            // A read that fails doesn't take back the number from before it.
            let runs = read.or(told.flatten());
            if told != Some(runs) {
                info!(
                    ?runs,
                    "The local server finishes short steps before it stops"
                );
                self.sink.emit(BackendEvent::StopWaitsForRuns(runs));
            }
            if told.is_none() {
                self.snapshot.phase = ServerPhase::Stopping;
                self.emit_snapshot();
            }
            told = Some(runs);
            tokio::select! {
                () = &mut stop => return,
                () = tokio::time::sleep(STOPPING_READ_INTERVAL) => {}
            }
        }
    }
}

/// Asks a server that stops how many runs it waits for. Returns `None` when it doesn't tell.
async fn runs_in_short_step(client: Option<&UsineClient>) -> Option<usize> {
    match tokio::time::timeout(STOPPING_READ_INTERVAL, client?.upgrade()).await {
        Ok(Ok(view)) => view.runs_in_short_step(),
        Ok(Err(err)) => {
            debug!(error = %err, "The server that stops doesn't tell which runs it waits for");
            None
        }
        Err(_) => {
            debug!("The server that stops doesn't tell in time which runs it waits for");
            None
        }
    }
}
