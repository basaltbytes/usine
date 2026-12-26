//! Background Tokio runtime controller and headless live smoke test.

mod actor;
mod browser_auth;
mod computer;
mod connections;
mod fetch;
mod freshness;
mod invalidation;
mod lifecycle;
mod mutations;
mod reads;
mod refresh;
mod setup_flow;
mod smoke;
mod stopping;
mod task_order;
mod tokens;
mod updates;
#[cfg(test)]
mod wave_b1_tests;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use tokio::sync::mpsc;
use tracing::{debug, error, info, warn};

use crate::commands::{AppCommand, EventSink};
use crate::config::{DesktopPaths, LaunchOptions};
use crate::keychain::{OsKeychainStore, SecretStore};
use crate::server::{HandoverSkip, StopGrace, terminate_pid_sync};
use crate::version_gate::{API_CONTRACT, CLIENT_VERSION};

pub use fetch::is_valid_github_owner;
pub use smoke::{SmokePluginSummary, SmokeTestSummary, run_smoke_test};

/// The longest that [`RuntimeHandle::shutdown_and_wait`] takes: a stop of the managed server, and
/// time to read its last output and to end the runtime.
const SHUTDOWN_LIMIT: Duration = StopGrace::HANDOVER
    .total()
    .saturating_add(Duration::from_secs(10));

/// The longest that the app takes to quit.
pub const QUIT_LIMIT: Duration = SHUTDOWN_LIMIT.saturating_add(Duration::from_secs(5));

const DEFAULT_SETUP_POLL_INTERVAL: Duration = Duration::from_secs(2);

pub(crate) struct ActorStartConfig {
    pub options: LaunchOptions,
    pub sink: Arc<dyn EventSink>,
    pub secret_store: Arc<dyn SecretStore>,
    pub paths_override: Option<DesktopPaths>,
    pub client_version: String,
    pub client_contract: Option<&'static str>,
    pub supported_api_major: Option<u64>,
    pub setup_poll_interval: Duration,
    pub headless: bool,
    #[cfg(test)]
    pub preconnected_local: Option<(String, String)>,
    #[cfg(test)]
    pub computer_cli: Option<(crate::server::UsineCli, computer::Restart)>,
    #[cfg(test)]
    pub updater_override: Option<updates::UpdaterTestOverride>,
}

impl ActorStartConfig {
    pub(crate) fn new(
        options: LaunchOptions,
        sink: Arc<dyn EventSink>,
        secret_store: Arc<dyn SecretStore>,
    ) -> Self {
        Self {
            options,
            sink,
            secret_store,
            paths_override: None,
            client_version: CLIENT_VERSION.to_owned(),
            client_contract: API_CONTRACT,
            supported_api_major: None,
            setup_poll_interval: DEFAULT_SETUP_POLL_INTERVAL,
            headless: false,
            #[cfg(test)]
            preconnected_local: None,
            #[cfg(test)]
            computer_cli: None,
            #[cfg(test)]
            updater_override: None,
        }
    }
}

/// Handle to the background Tokio runtime thread managing the local `@usine/server`,
/// HTTP client, and SSE change stream.
pub struct RuntimeHandle {
    cmd_tx: mpsc::UnboundedSender<AppCommand>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
    active_pid: Arc<AtomicU32>,
    handover_skip: HandoverSkip,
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

    /// Lets the operator skip the handover of a managed server that stops.
    pub fn handover_skip(&self) -> HandoverSkip {
        self.handover_skip.clone()
    }

    /// Shuts down as [`RuntimeHandle::shutdown_and_wait`] does, but within seconds: the local server
    /// gets both stop requests at once, and is killed when it doesn't end soon after.
    pub fn end_session(&self) {
        self.handover_skip.end_session();
        self.shutdown_and_wait();
    }

    /// Signals graceful shutdown and waits for the background runtime and local server to exit.
    ///
    /// Safe to call multiple times (for example from `App::on_quit_cleanup` and `Drop`), also at
    /// once: each call returns after the exit.
    pub fn shutdown_and_wait(&self) {
        if self.cmd_tx.send(AppCommand::Shutdown).is_err() {
            debug!("Runtime actor channel already closed during shutdown");
        }

        // Held until the thread ended, so that another caller waits for it too.
        let mut handle = match self.join_handle.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };

        if let Some(join) = handle.take() {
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

/// Starts the background Tokio runtime on a dedicated OS thread using the platform OS keychain.
pub fn start_runtime(options: LaunchOptions, sink: Arc<dyn EventSink>) -> RuntimeHandle {
    start_runtime_with_headless(options, sink, false)
}

/// Starts the background Tokio runtime on a dedicated OS thread, forwarding whether the host
/// launch is headless (for example `--snap` or `--tree`) so background update checks are disabled.
pub fn start_runtime_with_headless(
    options: LaunchOptions,
    sink: Arc<dyn EventSink>,
    headless: bool,
) -> RuntimeHandle {
    let mut cfg = ActorStartConfig::new(options, sink, Arc::new(OsKeychainStore::new()));
    cfg.headless = headless;
    start_runtime_with_config(cfg)
}

/// Starts the runtime of a headless launch that keeps its files in `paths` and its secrets in
/// `secret_store`, apart from those of the operator.
pub fn start_isolated_runtime(
    options: LaunchOptions,
    sink: Arc<dyn EventSink>,
    secret_store: Arc<dyn SecretStore>,
    paths: DesktopPaths,
) -> RuntimeHandle {
    let mut cfg = ActorStartConfig::new(options, sink, secret_store);
    cfg.paths_override = Some(paths);
    cfg.headless = true;
    start_runtime_with_config(cfg)
}

/// Starts the background Tokio runtime with `paths` in place of the platform's own folders.
pub fn start_runtime_at(
    paths: DesktopPaths,
    options: LaunchOptions,
    sink: Arc<dyn EventSink>,
    secret_store: Arc<dyn SecretStore>,
) -> RuntimeHandle {
    let mut config = ActorStartConfig::new(options, sink, secret_store);
    config.paths_override = Some(paths);
    config.headless = true;
    start_runtime_with_config(config)
}

pub(crate) fn start_runtime_with_config(config: ActorStartConfig) -> RuntimeHandle {
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
    let active_pid = Arc::new(AtomicU32::new(0));
    let pid_for_thread = Arc::clone(&active_pid);
    let handover_skip = HandoverSkip::default();
    let skip_for_thread = handover_skip.clone();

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
            rt.block_on(actor::run_actor(
                config,
                cmd_rx,
                pid_for_thread,
                skip_for_thread,
            ));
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
        handover_skip,
    }
}
