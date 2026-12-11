//! Background Tokio runtime controller and headless live smoke test.

mod actor;
mod fetch;
mod invalidation;
mod lifecycle;
mod mutations;
mod refresh;
mod smoke;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::commands::{AppCommand, EventSink};
use crate::config::LaunchOptions;
use crate::server::terminate_pid_sync;

pub use fetch::is_valid_github_owner;
pub use smoke::{SmokeTestSummary, run_smoke_test};

/// Handle to the background Tokio runtime thread managing the local `@usine/server`,
/// HTTP client, and SSE change stream.
pub struct RuntimeHandle {
    cmd_tx: mpsc::UnboundedSender<AppCommand>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
    active_pid: Arc<AtomicU32>,
}

impl RuntimeHandle {
    /// Sends an [`AppCommand`] to the background actor without blocking the UI thread.
    pub fn send(&self, cmd: AppCommand) -> bool {
        self.cmd_tx.send(cmd).is_ok()
    }

    /// Returns a cloneable sender for dispatching commands from UI callbacks.
    pub fn sender(&self) -> mpsc::UnboundedSender<AppCommand> {
        self.cmd_tx.clone()
    }

    /// Signals graceful shutdown and waits for the background runtime and local server to exit.
    ///
    /// Safe to call multiple times (for example from `App::on_quit_cleanup` and `Drop`).
    pub fn shutdown_and_wait(&self) {
        if self.cmd_tx.send(AppCommand::Shutdown).is_err() {
            debug!("Runtime actor channel already closed during shutdown");
        }

        let handle = match self.join_handle.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };

        if let Some(join) = handle {
            info!("Waiting for background runtime thread to stop");
            if join.join().is_err() {
                warn!("Background runtime thread panicked during shutdown");
            }
        }

        let remaining_pid = self.active_pid.swap(0, Ordering::SeqCst);
        if remaining_pid != 0 {
            warn!(
                pid = remaining_pid,
                "Sending fallback SIGTERM to managed server after runtime exit"
            );
            terminate_pid_sync(remaining_pid);
        }
    }
}

impl Drop for RuntimeHandle {
    fn drop(&mut self) {
        self.shutdown_and_wait();
    }
}

/// Starts the background Tokio runtime on a dedicated OS thread so the GUI main thread stays free.
pub fn start_runtime(options: LaunchOptions, sink: Arc<dyn EventSink>) -> RuntimeHandle {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let active_pid = Arc::new(AtomicU32::new(0));
    let pid_for_thread = Arc::clone(&active_pid);

    let thread = std::thread::Builder::new()
        .name("usine-rune-runtime".to_owned())
        .spawn(move || {
            let rt = match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(rt) => rt,
                Err(err) => {
                    error!(error = %err, "Failed to initialize Tokio runtime");
                    return;
                }
            };
            rt.block_on(actor::run_actor(options, sink, cmd_rx, pid_for_thread));
        });

    let join_handle = match thread {
        Ok(handle) => Some(handle),
        Err(err) => {
            error!(error = %err, "Failed to spawn background runtime OS thread");
            None
        }
    };

    RuntimeHandle {
        cmd_tx,
        join_handle: Mutex::new(join_handle),
        active_pid,
    }
}
