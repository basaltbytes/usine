//! Upgrades an instance that is too old for this app, from the screen that says so.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::api::client::{ApiError, UsineClient};
use crate::api::types::UpgradeProgressView;
use crate::commands::{AppCommand, BackendEvent, InstanceUpgrade, UpgradePhase};
use crate::runtime::actor::RuntimeActor;
use crate::runtime::connections::ActiveTarget;
use crate::runtime::fetch::InternalEvent;
use crate::runtime::reconnect::PERIOD;
use crate::version_gate::VersionGateState;

const POLL_INTERVAL: Duration = Duration::from_secs(2);

/// An instance that is too old for this app, and a sign-in to upgrade it with.
pub(super) struct InstanceUpgradeFlow {
    client: Arc<UsineClient>,
    /// The release that the instance runs before the upgrade.
    release: String,
    state: InstanceUpgrade,
    /// The requests of the flow, which end with it.
    tasks: JoinSet<()>,
}

/// What a request of an [`InstanceUpgradeFlow`] found.
#[derive(Debug)]
pub(crate) enum UpgradeStep {
    Show(InstanceUpgrade),
    SignInRefused,
    /// The instance runs another release, or doesn't answer any more.
    CheckAgain,
}

impl RuntimeActor {
    /// Ends the flow of the gate before `gate`. Starts one, without a request, when `gate` says
    /// that the instance is too old.
    pub(super) fn offer_instance_upgrade(
        &mut self,
        gate: &VersionGateState,
        signed_in: Option<&UsineClient>,
    ) {
        self.instance_upgrade = None;
        let Some(release) = gate
            .instance_release()
            .filter(|_| gate.requires_instance_upgrade())
        else {
            return;
        };
        // The admin token of a local server doesn't outlive it.
        let client = signed_in
            .filter(|client| client.is_remote())
            .and_then(|client| self.with_saved_sign_in(client))
            .map(Arc::new);
        info!(
            release,
            signed_in = client.is_some(),
            "The instance is too old for this app"
        );
        let state = match client {
            Some(_) => InstanceUpgrade::Available,
            None => InstanceUpgrade::NoSignIn,
        };
        self.instance_upgrade = client.map(|client| InstanceUpgradeFlow {
            client,
            release: release.to_owned(),
            state: state.clone(),
            tasks: JoinSet::new(),
        });
        self.sink.emit(BackendEvent::InstanceUpgradeChanged(state));
    }

    /// Returns a client like `client`, which names no version, with the saved sign-in of the running
    /// connection. A token from the command line stands in for that sign-in, but isn't one.
    fn with_saved_sign_in(&mut self, client: &UsineClient) -> Option<UsineClient> {
        let token = match self.active_target.clone() {
            ActiveTarget::Remote {
                connection_id,
                origin,
                cli_token: Some(_),
                ..
            } => match self.token_for(&connection_id?, &origin) {
                Ok(token) => token?,
                Err(err) => {
                    warn!(error = %err, "Could not read the sign-in to upgrade the instance");
                    return None;
                }
            },
            _ => client.active_bearer(),
        };
        match client.with_device_token(token) {
            Ok(client) => Some(client.with_client_version(None)),
            Err(err) => {
                warn!(error = %err, "Could not use the sign-in to upgrade the instance");
                None
            }
        }
    }

    /// Ends the flow because its sign-in is gone.
    pub(super) fn end_instance_upgrade(&mut self) {
        if self.instance_upgrade.take().is_some() {
            info!("The app has no sign-in to upgrade the instance any more");
            self.sink.emit(BackendEvent::InstanceUpgradeChanged(
                InstanceUpgrade::NoSignIn,
            ));
        }
    }

    pub(super) fn read_instance_upgrade(&mut self) {
        let Some((requests, flow)) = self
            .upgrade_requests()
            .filter(|(_, flow)| flow.state == InstanceUpgrade::Available)
        else {
            info!("Skipped the read of the instance upgrade, because none is offered");
            return;
        };
        info!(release = %flow.release, "Reading what an upgrade of the instance does");
        flow.tasks.spawn(requests.read());
        self.show_instance_upgrade(InstanceUpgrade::Reading);
    }

    pub(super) fn upgrade_instance(&mut self) {
        let Some((requests, flow)) = self.upgrade_requests() else {
            info!("Skipped the instance upgrade, because none is offered");
            return;
        };
        let InstanceUpgrade::Confirming {
            version,
            effect,
            sent: false,
        } = flow.state.clone()
        else {
            info!(state = ?flow.state, "Skipped the instance upgrade, because it doesn't wait for a confirmation");
            return;
        };
        info!(release = %flow.release, %version, "Requesting the confirmed instance upgrade");
        flow.tasks.spawn(requests.upgrade(version.clone()));
        self.show_instance_upgrade(InstanceUpgrade::Confirming {
            version,
            effect,
            sent: true,
        });
    }

    /// Returns `false` when the app shuts down.
    pub(super) async fn on_instance_upgrade_step(
        &mut self,
        step: UpgradeStep,
        cmd_rx: &mut mpsc::UnboundedReceiver<AppCommand>,
    ) -> bool {
        let Some(flow) = &self.instance_upgrade else {
            info!(
                ?step,
                "Dropped a step of an instance upgrade, because the upgrade ended"
            );
            return true;
        };
        info!(release = %flow.release, ?step, "The instance upgrade goes on");
        match step {
            UpgradeStep::Show(state) => self.show_instance_upgrade(state),
            UpgradeStep::SignInRefused => {
                let refused = flow.client.active_bearer();
                self.end_instance_upgrade();
                self.forget_refused_token(&refused);
                self.emit_connections_updated();
            }
            UpgradeStep::CheckAgain => return self.boot_loop(0, cmd_rx).await,
        }
        true
    }

    fn show_instance_upgrade(&mut self, state: InstanceUpgrade) {
        if let Some(flow) = &mut self.instance_upgrade {
            flow.state = state.clone();
            self.sink.emit(BackendEvent::InstanceUpgradeChanged(state));
        }
    }

    fn upgrade_requests(&mut self) -> Option<(UpgradeRequests, &mut InstanceUpgradeFlow)> {
        let generation = self.current_gen();
        let flow = self.instance_upgrade.as_mut()?;
        let requests = UpgradeRequests {
            client: Arc::clone(&flow.client),
            release: flow.release.clone(),
            generation,
            steps: self.internal_tx.clone(),
        };
        Some((requests, flow))
    }
}

/// What a poll of an upgrade found.
enum Poll {
    /// The instance runs another release.
    Restarted,
    Progress(UpgradeProgressView),
    /// The instance refused the sign-in of the flow.
    Refused(ApiError),
    Unanswered(ApiError),
}

/// The requests of a flow, which run outside the actor and report their steps to it.
struct UpgradeRequests {
    client: Arc<UsineClient>,
    release: String,
    generation: u64,
    steps: mpsc::UnboundedSender<InternalEvent>,
}

impl UpgradeRequests {
    async fn read(self) {
        let progress = match self.client.upgrade_progress().await {
            Ok(progress) => progress,
            Err(err) => return self.report(refusal(&err)),
        };
        // Another admin, or the instance itself, can have started an upgrade.
        if matches!(progress.phase.as_deref(), Some("waiting" | "installing")) {
            return self.watch(progress.available, None).await;
        }
        let effect = progress.effect.and_then(|effect| effect.now);
        self.report(UpgradeStep::Show(match progress.available {
            Some(version) => InstanceUpgrade::Confirming {
                version,
                effect,
                sent: false,
            },
            None => InstanceUpgrade::NoNewerRelease,
        }));
    }

    async fn upgrade(self, version: String) {
        let unanswered = match self.client.upgrade_to_available().await {
            Ok(()) => None,
            Err(err) if err.leaves_request_in_doubt() => {
                warn!(error = %err, "The instance can have taken the upgrade request without an answer");
                Some(err.to_string())
            }
            Err(err) => return self.report(refusal(&err)),
        };
        self.watch(Some(version), unanswered).await;
    }

    /// Reports the progress of the upgrade to `target` until the instance runs another release, the
    /// upgrade fails, or the instance doesn't answer for `PERIOD`. `unanswered` is the error of a
    /// request that the instance didn't answer.
    async fn watch(self, target: Option<String>, unanswered: Option<String>) {
        let mut answered = Instant::now();
        let mut retrying = false;
        let mut shown = None;
        loop {
            match self.poll().await {
                Poll::Restarted => return self.report(UpgradeStep::CheckAgain),
                Poll::Progress(progress) => {
                    answered = Instant::now();
                    retrying = false;
                    let phase = match progress.phase.as_deref() {
                        // Only a waiting upgrade can be canceled.
                        Some("idle") if shown.as_ref().is_some_and(is_waiting) => {
                            return self.report(UpgradeStep::Show(InstanceUpgrade::Available));
                        }
                        Some("idle" | "failed") => {
                            // An upgrade that was shown did get its request.
                            let unanswered = unanswered.filter(|_| shown.is_none());
                            let message = progress.message.clone().or(unanswered);
                            let message = message
                                .unwrap_or_else(|| self.failure(&progress, target.as_deref()));
                            let failed = InstanceUpgrade::Failed { message };
                            return self.report(UpgradeStep::Show(failed));
                        }
                        Some("waiting") => Some(UpgradePhase::Waiting),
                        Some("installing") => Some(UpgradePhase::Installing),
                        _ => None,
                    };
                    let running = InstanceUpgrade::Running {
                        phase,
                        message: progress.message,
                    };
                    if shown.as_ref() != Some(&running) {
                        self.report(UpgradeStep::Show(running.clone()));
                        shown = Some(running);
                    }
                }
                Poll::Refused(err) => return self.report(refusal(&err)),
                Poll::Unanswered(err) if answered.elapsed() >= PERIOD => {
                    warn!(release = %self.release, error = %err, "The instance doesn't come back from its upgrade");
                    return self.report(UpgradeStep::CheckAgain);
                }
                Poll::Unanswered(err) if retrying => {
                    debug!(release = %self.release, error = %err, "The instance that upgrades still doesn't answer");
                }
                Poll::Unanswered(err) => {
                    retrying = true;
                    info!(
                        release = %self.release, error = %err,
                        retry_delay_ms = POLL_INTERVAL.as_millis() as u64,
                        "The instance that upgrades doesn't answer; asking again until it does"
                    );
                }
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    }

    async fn poll(&self) -> Poll {
        let progress = self.client.upgrade_progress().await;
        // The instance can restart between the two reads. Read last, its release tells that the
        // progress isn't from the new one, which is idle.
        match self.client.versions().await {
            Ok(versions) if versions.release != self.release => return Poll::Restarted,
            Ok(_) => {}
            // This read is public, so not even a 401 is about the sign-in.
            Err(err) => return Poll::Unanswered(err),
        }
        match progress {
            Ok(progress) => Poll::Progress(progress),
            Err(
                err @ ApiError::Http {
                    status: 401 | 403, ..
                },
            ) => Poll::Refused(err),
            Err(err) => Poll::Unanswered(err),
        }
    }

    /// An instance that is back on its release after a failed upgrade tells no message.
    fn failure(&self, progress: &UpgradeProgressView, target: Option<&str>) -> String {
        let running = progress.running.as_deref().unwrap_or(&self.release);
        let to = target.map(|target| format!(" to {target}"));
        format!("Upgrade from {running}{} failed", to.unwrap_or_default())
    }

    fn report(&self, step: UpgradeStep) {
        let event = InternalEvent::InstanceUpgradeStep {
            generation: self.generation,
            step,
        };
        if self.steps.send(event).is_err() {
            debug!("Actor closed before a step of the instance upgrade");
        }
    }
}

fn is_waiting(state: &InstanceUpgrade) -> bool {
    matches!(
        state,
        InstanceUpgrade::Running {
            phase: Some(UpgradePhase::Waiting),
            ..
        }
    )
}

fn refusal(err: &ApiError) -> UpgradeStep {
    warn!(error = %err, "The instance refused a request of its upgrade");
    match err {
        ApiError::Http { status: 401, .. } => UpgradeStep::SignInRefused,
        ApiError::Http { status: 403, .. } => UpgradeStep::Show(InstanceUpgrade::NotAdmin),
        ApiError::Http { message, .. } => UpgradeStep::Show(InstanceUpgrade::Failed {
            message: message.clone(),
        }),
        err => UpgradeStep::Show(InstanceUpgrade::Failed {
            message: err.to_string(),
        }),
    }
}
