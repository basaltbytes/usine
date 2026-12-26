//! One link of this computer, which starts again each time that it ends.

use std::path::PathBuf;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;
use tracing::{info, warn};

use crate::commands::CommandFailure;
use crate::config::{ServerCompatibility, discover_server_entry_for_instance};
use crate::server::{CommandEnd, ComputerReport, LinkTarget, UsineCli};
use crate::shell_env::load_runtime_env;

/// How long the app waits before it starts `usine computer` again, first and at most.
#[derive(Clone, Copy)]
pub(crate) struct Restart {
    pub first: Duration,
    pub most: Duration,
}

impl Default for Restart {
    fn default() -> Self {
        Self {
            first: Duration::from_secs(2),
            most: Duration::from_secs(60),
        }
    }
}

/// Finds the `usine` CLI that belongs to this app each time that a command starts, since an update
/// can replace it.
pub(super) struct CliSource {
    pub(super) server_entry: Option<PathBuf>,
    pub(super) env_cache: PathBuf,
    pub(super) log_file: PathBuf,
    pub(super) client_version: String,
    pub(super) client_contract: Option<&'static str>,
    pub(super) supported_api_major: Option<u64>,
    pub(super) allow_version_mismatch: bool,
    #[cfg(test)]
    pub(super) cli: Option<UsineCli>,
}

impl CliSource {
    pub(super) async fn find(&self) -> Result<UsineCli, CommandFailure> {
        #[cfg(test)]
        if let Some(cli) = &self.cli {
            return Ok(cli.clone());
        }
        let env = load_runtime_env(&self.env_cache).await;
        let compat = ServerCompatibility {
            client_version: &self.client_version,
            client_contract: self.client_contract,
            supported_api_major: self.supported_api_major,
            allow_version_mismatch: self.allow_version_mismatch,
        };
        let entry =
            discover_server_entry_for_instance(self.server_entry.as_deref(), None, &env, compat);
        let found = entry.map_err(|error| error.to_string()).and_then(|entry| {
            let cli = UsineCli::new(entry, env, self.log_file.clone());
            cli.map_err(|error| error.to_string())
        });
        found.map_err(|error| {
            warn!(%error, "The app has no usine command for this computer");
            CommandFailure::NoCommand
        })
    }
}

/// Runs the link of `target` again each time that it ends, until it ended for good or `stop` says so.
pub(super) async fn keep_link(
    source: CliSource,
    target: LinkTarget,
    name: String,
    Restart { first, most }: Restart,
    mut stop: watch::Receiver<bool>,
    previous: Option<JoinHandle<()>>,
    send: impl Fn(Result<ComputerReport, CommandFailure>) + Send + Sync,
) {
    if let Some(previous) = previous
        && previous.await.is_err()
    {
        warn!("The earlier link of this computer panicked");
    }
    let origin = &target.origin;
    let mut delay = first;
    while !*stop.borrow() {
        let mut ended = false;
        let end = match source.find().await {
            Err(failure) => CommandEnd::Failed(failure),
            Ok(cli) => {
                let report = |report: ComputerReport| {
                    match report {
                        ComputerReport::Connected { .. } if delay != first => {
                            info!(%origin, "The link works, so the next restart is quick again");
                            delay = first;
                        }
                        ComputerReport::Ended { .. } => ended = true,
                        _ => {}
                    }
                    send(Ok(report));
                };
                cli.link(&target, &name, &mut stop, report).await
            }
        };
        match end {
            CommandEnd::Failed(failure) if !ended => send(Err(failure)),
            end => {
                info!(%origin, stopped = end == CommandEnd::Stopped, "Not starting the link again");
                return;
            }
        }
        info!(%origin, wait_ms = delay.as_millis() as u64, "Starting the link again after a wait");
        tokio::select! {
            () = tokio::time::sleep(delay) => delay = (delay * 2).min(most),
            _ = stop.changed() => {}
        }
    }
}
