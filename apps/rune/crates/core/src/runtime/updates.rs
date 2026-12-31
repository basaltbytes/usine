//! Background desktop auto-updater task and `RuntimeActor` command wiring (`#1712`).

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, watch};
use tokio::task::{JoinHandle, JoinSet};
use tracing::{debug, info, warn};

use crate::commands::{AppCommand, BackendEvent, EventSink, ServerPhase};
use crate::config::DesktopPaths;
use crate::runtime::actor::RuntimeActor;
use crate::updater::platform::{PlatformTarget, detect_install_source, finish_on_launch};
use crate::updater::policy::{
    InstallSource, StartInputs, evaluate_start_policy, updates_disabled_by_env,
    updates_disabled_by_os_policy,
};
use crate::updater::protocol::{allow_http_loopback_default, resolve_manifest_base_url};
use crate::updater::service::{
    DEFAULT_NEXT_CHECK_INTERVAL, DEFAULT_STABLE_CHECK_INTERVAL, PlatformStageBackend,
    UpdaterConfig, UpdaterService, UpdaterStageBackend,
};
use crate::updater::{ConnectedInstance, UpdaterSnapshot, UpdaterStatus};
use crate::version_gate::{BUILD_CHANNEL, UpdateChannel};

/// Delay before the initial background update check runs after startup so launch stays instant.
const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(5);

/// Commands routed from [`RuntimeActor`] to the dedicated background updater task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum UpdaterCmd {
    CheckNow,
    Download,
    RequestChannelSwitch(UpdateChannel),
    CancelChannelSwitch,
    ConfirmChannelSwitch,
    SwitchChannel(UpdateChannel),
    RestartToUpdate,
    InstanceChanged(Option<ConnectedInstance>),
}

/// Test-only override injecting a deterministic [`UpdaterConfig`] and stage backend into
/// [`RuntimeActor`].
#[cfg(test)]
pub(crate) struct UpdaterTestOverride {
    pub config: UpdaterConfig,
    pub backend: Arc<dyn UpdaterStageBackend>,
    pub startup_delay: Option<Duration>,
}

/// The app, version 0.10.0, on Stable, where each check fails at once.
#[cfg(test)]
pub(super) fn updater_config(paths: &DesktopPaths) -> UpdaterConfig {
    UpdaterConfig {
        manifest_base_url: "http://127.0.0.1:1".to_owned(),
        initial_channel: UpdateChannel::Stable,
        updates_dir: paths.updates_dir.clone(),
        build_channel: "stable".to_owned(),
        client_version: "0.10.0".to_owned(),
        installed_sha256: None,
        install_source: InstallSource::DirectAutoUpdate,
        policy: crate::updater::PolicyDecision::Allowed,
        update_target: Some("macos-arm64".to_owned()),
        download_target: Some("macos-arm64-dmg".to_owned()),
        signature_target: None,
        rollout_bucket: 0,
        allow_http_loopback: true,
        auto_download: true,
        check_interval_stable: Duration::from_secs(3600),
        check_interval_next: Duration::from_secs(900),
        signing_team_id: None,
        linux_signing_key_hex: None,
        windows_publisher: None,
        check_notarized: false,
    }
}

/// Background updater task handle owned by [`RuntimeActor`].
pub(super) struct UpdaterHandle {
    cmd_tx: mpsc::UnboundedSender<UpdaterCmd>,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
    /// The channel that the operator chose last and that was saved. The updater task can still be
    /// on its way to it.
    channel: UpdateChannel,
    /// The channel that a confirmation would switch to.
    requested_channel: Option<UpdateChannel>,
}

impl UpdaterHandle {
    pub(super) fn send(&self, cmd: UpdaterCmd) {
        if let Err(mpsc::error::SendError(cmd)) = self.cmd_tx.send(cmd) {
            debug!(?cmd, "Updater background task channel closed");
        }
    }

    pub(super) fn shutdown(self) {
        if self.shutdown_tx.send(true).is_err() {
            debug!("Updater shutdown channel already closed");
        }
        self.task.abort();
    }
}

struct UpdaterStartSpec {
    paths: DesktopPaths,
    persisted_channel: UpdateChannel,
    client_version: String,
    headless: bool,
    smoke_test: bool,
    sink: Arc<dyn EventSink>,
    #[cfg(test)]
    test_override: Option<UpdaterTestOverride>,
}

impl RuntimeActor {
    /// Launches the dedicated background updater task and emits the initial updater snapshot.
    pub(super) fn start_updater(&mut self) {
        self.stop_updater();
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let channel = self.config.values().resolved_update_channel();

        let spec = UpdaterStartSpec {
            paths: self.paths.clone(),
            persisted_channel: channel,
            client_version: self.client_version.clone(),
            headless: self.headless,
            smoke_test: self.options.smoke_test,
            sink: Arc::clone(&self.sink),
            #[cfg(test)]
            test_override: self.updater_override.take(),
        };

        let task = tokio::spawn(run_updater_loop(spec, cmd_rx, shutdown_rx));
        self.updater = Some(UpdaterHandle {
            cmd_tx,
            shutdown_tx,
            task,
            channel,
            requested_channel: None,
        });
        self.tell_updater_instance();
    }

    /// Tells the updater which instance the app is connected to. While the app starts or reconnects,
    /// the updater keeps the last answer, so a restart of the instance doesn't release an update.
    pub(super) fn tell_updater_instance(&self) {
        let Some(updater) = &self.updater else {
            return;
        };
        let instance = match self.snapshot.phase {
            ServerPhase::Ready => Some(self.connected_instance()),
            ServerPhase::Idle | ServerPhase::Error => None,
            ServerPhase::Bootstrapping
            | ServerPhase::Starting
            | ServerPhase::CheckingSavedSignIn
            | ServerPhase::Restarting
            | ServerPhase::Reconnecting
            | ServerPhase::Stopping => return,
        };
        updater.send(UpdaterCmd::InstanceChanged(instance));
    }

    /// Stops the background updater task cleanly during actor shutdown.
    pub(super) fn stop_updater(&mut self) {
        if let Some(handle) = self.updater.take() {
            handle.shutdown();
        }
    }

    /// Forwards an updater [`AppCommand`] to the background updater task without blocking the actor.
    pub(super) fn handle_updater_command(&mut self, cmd: AppCommand) {
        let mapped = match cmd {
            AppCommand::CheckForUpdates => UpdaterCmd::CheckNow,
            AppCommand::DownloadUpdate => UpdaterCmd::Download,
            AppCommand::RestartToUpdate => UpdaterCmd::RestartToUpdate,
            AppCommand::RequestUpdateChannelSwitch(channel) => {
                self.replace_requested_channel(Some(channel));
                UpdaterCmd::RequestChannelSwitch(channel)
            }
            AppCommand::CancelUpdateChannelSwitch => {
                self.replace_requested_channel(None);
                UpdaterCmd::CancelChannelSwitch
            }
            AppCommand::ConfirmUpdateChannelSwitch => {
                let requested = self.replace_requested_channel(None);
                if requested.is_none_or(|channel| self.save_update_channel(channel)) {
                    UpdaterCmd::ConfirmChannelSwitch
                } else {
                    UpdaterCmd::CancelChannelSwitch
                }
            }
            AppCommand::ToggleUpdateChannel => {
                self.replace_requested_channel(None);
                let Some(channel) = self.updater.as_ref().map(|updater| updater.channel.other())
                else {
                    debug!("Ignoring an update channel toggle with no updater running");
                    return;
                };
                if self.save_update_channel(channel) {
                    UpdaterCmd::SwitchChannel(channel)
                } else {
                    UpdaterCmd::CancelChannelSwitch
                }
            }
            other => {
                debug!(?other, "Ignoring non-updater command in updater dispatcher");
                return;
            }
        };
        if let Some(updater) = &self.updater {
            updater.send(mapped);
        }
    }

    /// Returns the channel that was requested before.
    fn replace_requested_channel(
        &mut self,
        channel: Option<UpdateChannel>,
    ) -> Option<UpdateChannel> {
        let updater = self.updater.as_mut()?;
        std::mem::replace(&mut updater.requested_channel, channel)
    }

    fn save_update_channel(&mut self, channel: UpdateChannel) -> bool {
        let saved = self.save_action("Switch update channel", |config| {
            config.update_channel = Some(channel);
        });
        if saved.is_some()
            && let Some(updater) = &mut self.updater
        {
            updater.channel = channel;
        }
        saved.is_some()
    }
}

async fn run_updater_loop(
    spec: UpdaterStartSpec,
    mut cmd_rx: mpsc::UnboundedReceiver<UpdaterCmd>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let sink = spec.sink;

    #[cfg(test)]
    let resolved = if let Some(ov) = spec.test_override {
        Some((ov.config, ov.backend, ov.startup_delay))
    } else {
        resolve_runtime_updater(
            spec.paths,
            spec.persisted_channel,
            spec.client_version,
            spec.headless,
            spec.smoke_test,
        )
        .await
    };

    #[cfg(not(test))]
    let resolved = resolve_runtime_updater(
        spec.paths,
        spec.persisted_channel,
        spec.client_version,
        spec.headless,
        spec.smoke_test,
    )
    .await;

    let Some((config, backend, startup_delay)) = resolved else {
        return;
    };

    if *shutdown_rx.borrow() {
        return;
    }

    let policy = config.policy;
    let install_source = config.install_source.clone();
    let fallback_version = config.client_version.clone();
    let fallback_build_channel = config.build_channel.clone();
    let fallback_active_channel = config.initial_channel;

    let sink_snap = Arc::clone(&sink);

    let service = match UpdaterService::with_backend(config, backend) {
        Ok(svc) => Arc::new(svc.with_on_snapshot(move |snapshot| {
            sink_snap.emit(BackendEvent::UpdaterChanged(snapshot));
        })),
        Err(err) => {
            warn!(error = %err, "Failed to initialize desktop updater service");
            sink.emit(BackendEvent::UpdaterChanged(UpdaterSnapshot {
                current_version: fallback_version,
                build_channel: fallback_build_channel,
                active_channel: fallback_active_channel,
                install_source,
                status: UpdaterStatus::Error {
                    message: err.to_string(),
                },
                last_checked_at: None,
                pending_channel_switch: None,
                held: false,
            }));
            return;
        }
    };

    sink.emit(BackendEvent::UpdaterChanged(service.snapshot()));

    let polling_enabled =
        policy.is_allowed() && !matches!(install_source, InstallSource::SourceCheckout);
    let mut next_poll_at = if polling_enabled {
        startup_delay.map(|delay| tokio::time::Instant::now() + delay)
    } else {
        None
    };

    let mut in_flight: JoinSet<()> = JoinSet::new();

    loop {
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            Some(_) = in_flight.join_next(), if !in_flight.is_empty() => {}
            () = sleep_until_optional(next_poll_at) => {
                let svc = Arc::clone(&service);
                in_flight.spawn(async move {
                    let _ = svc.check_background().await;
                });
                next_poll_at = Some(tokio::time::Instant::now() + service.check_interval());
            }
            maybe_cmd = cmd_rx.recv() => {
                let Some(cmd) = maybe_cmd else {
                    break;
                };
                match cmd {
                    UpdaterCmd::CheckNow => {
                        let svc = Arc::clone(&service);
                        in_flight.spawn(async move {
                            let _ = svc.check_now().await;
                        });
                        if polling_enabled {
                            next_poll_at = Some(tokio::time::Instant::now() + service.check_interval());
                        }
                    }
                    UpdaterCmd::Download => {
                        let svc = Arc::clone(&service);
                        in_flight.spawn(async move {
                            let _ = svc.download_and_stage().await;
                        });
                    }
                    UpdaterCmd::RequestChannelSwitch(target) => {
                        let _ = service.request_channel_switch(target);
                    }
                    UpdaterCmd::CancelChannelSwitch => {
                        let _ = service.cancel_channel_switch();
                    }
                    UpdaterCmd::ConfirmChannelSwitch => {
                        let previous = service.active_channel();
                        let check = Arc::clone(&service).confirm_channel_switch();
                        in_flight.spawn(async move {
                            let _ = check.await;
                        });
                        next_poll_at = poll_after_switch(&service, previous, next_poll_at, polling_enabled);
                    }
                    UpdaterCmd::SwitchChannel(target) => {
                        let previous = service.active_channel();
                        let check = Arc::clone(&service).switch_channel(target);
                        in_flight.spawn(async move {
                            let _ = check.await;
                        });
                        next_poll_at = poll_after_switch(&service, previous, next_poll_at, polling_enabled);
                    }
                    UpdaterCmd::InstanceChanged(instance) => {
                        let download = Arc::clone(&service).follow_instance(instance);
                        in_flight.spawn(async move {
                            let _ = download.await;
                        });
                    }
                    UpdaterCmd::RestartToUpdate => {
                        let svc = Arc::clone(&service);
                        let sink_restart = Arc::clone(&sink);
                        in_flight.spawn(async move {
                            match svc.apply_and_restart().await {
                                Ok(true) => {
                                    info!("Desktop update handoff started; requesting clean app quit");
                                    sink_restart.emit(BackendEvent::UpdaterRestartRequested);
                                }
                                Ok(false) => {
                                    debug!("RestartToUpdate ignored with no staged update ready");
                                }
                                Err(err) => {
                                    warn!(error = %err, "Failed to hand off staged desktop update");
                                }
                            }
                        });
                    }
                }
            }
        }
    }

    in_flight.abort_all();
    debug!("Background desktop updater task stopped");
}

/// Returns when the next background check runs after a request to leave the channel `previous`.
/// Only a switch that changed the channel moves the check from `scheduled`.
fn poll_after_switch(
    service: &UpdaterService,
    previous: UpdateChannel,
    scheduled: Option<tokio::time::Instant>,
    polling_enabled: bool,
) -> Option<tokio::time::Instant> {
    let channel = service.active_channel();
    let skipped = if !polling_enabled {
        "background checks are off"
    } else if channel == previous {
        "the channel did not change"
    } else {
        let interval = service.check_interval();
        info!(
            channel = channel.as_str(),
            interval_secs = interval.as_secs(),
            "Rescheduled background update checks after a channel switch"
        );
        return Some(tokio::time::Instant::now() + interval);
    };
    info!(
        channel = channel.as_str(),
        reason = skipped,
        "Kept the schedule of background update checks"
    );
    scheduled
}

async fn resolve_runtime_updater(
    paths: DesktopPaths,
    persisted_channel: UpdateChannel,
    client_version: String,
    headless: bool,
    smoke_test: bool,
) -> Option<(
    UpdaterConfig,
    Arc<dyn UpdaterStageBackend>,
    Option<Duration>,
)> {
    let built = tokio::task::spawn_blocking(move || {
        build_runtime_updater_config(
            &paths,
            persisted_channel,
            client_version,
            headless,
            smoke_test,
        )
    })
    .await;

    match built {
        Ok(config) => Some((
            config,
            Arc::new(PlatformStageBackend) as Arc<dyn UpdaterStageBackend>,
            Some(STARTUP_CHECK_DELAY),
        )),
        Err(err) => {
            warn!(error = %err, "Updater startup initialization task failed");
            None
        }
    }
}

fn build_runtime_updater_config(
    paths: &DesktopPaths,
    persisted_channel: UpdateChannel,
    client_version: String,
    headless: bool,
    smoke_test: bool,
) -> UpdaterConfig {
    // Suppress real GitHub/network checks by default in Rust unit tests so existing runtime tests
    // stay offline and deterministic unless they explicitly inject `UpdaterTestOverride`.
    let effective_headless = headless || cfg!(test);
    let rooted_scratch = crate::env::rooted_scratch();
    let disabled_by_env = updates_disabled_by_env();
    let disabled_by_os_policy =
        if effective_headless || smoke_test || rooted_scratch || disabled_by_env {
            false
        } else {
            updates_disabled_by_os_policy()
        };

    let start_inputs = StartInputs {
        headless: effective_headless,
        smoke_test,
        rooted_scratch,
        disabled_by_env,
        disabled_by_os_policy,
    };
    let policy = evaluate_start_policy(start_inputs);

    if policy.is_allowed() {
        finish_on_launch(&paths.updates_dir);
        let mut config =
            UpdaterConfig::from_environment(paths, Some(persisted_channel), start_inputs);
        config.client_version = client_version;
        config
    } else {
        let allow_http_loopback = allow_http_loopback_default();
        UpdaterConfig {
            manifest_base_url: resolve_manifest_base_url(allow_http_loopback),
            initial_channel: persisted_channel,
            updates_dir: paths.updates_dir.clone(),
            build_channel: BUILD_CHANNEL.to_owned(),
            client_version,
            installed_sha256: None,
            install_source: detect_install_source(),
            policy,
            update_target: PlatformTarget::update_target().map(str::to_owned),
            download_target: PlatformTarget::download_target().map(str::to_owned),
            signature_target: PlatformTarget::signature_target().map(str::to_owned),
            rollout_bucket: 0,
            allow_http_loopback,
            auto_download: true,
            check_interval_stable: DEFAULT_STABLE_CHECK_INTERVAL,
            check_interval_next: DEFAULT_NEXT_CHECK_INTERVAL,
            signing_team_id: None,
            linux_signing_key_hex: None,
            windows_publisher: None,
            check_notarized: false,
        }
    }
}

async fn sleep_until_optional(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(instant) => tokio::time::sleep_until(instant).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::TempDir;

    use crate::EVENT_WAIT;
    use crate::config::{PersistedConfig, SavedConnection};
    use crate::keychain::MemorySecretStore;
    use crate::runtime::{ActorStartConfig, RuntimeHandle, start_runtime_with_config};
    use crate::updater::platform::{
        PlatformError, StageRequest, StagedUpdate, save_staged_receipt,
    };

    use super::*;

    struct CollectingSink {
        events: Mutex<Vec<BackendEvent>>,
        notify: tokio::sync::Notify,
        /// The channel whose first check is delivered late, to let a newer snapshot overtake it.
        slow_check: Mutex<Option<UpdateChannel>>,
    }

    impl CollectingSink {
        fn new() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
                notify: tokio::sync::Notify::new(),
                slow_check: Mutex::new(None),
            }
        }

        fn delay(&self, event: &BackendEvent) {
            let BackendEvent::UpdaterChanged(snapshot) = event else {
                return;
            };
            let slow = self
                .slow_check
                .lock()
                .expect("lock slow check")
                .take_if(|slow| {
                    snapshot.active_channel == *slow && snapshot.status == UpdaterStatus::Checking
                });
            if let Some(slow) = slow {
                self.notify.notify_waiters();
                let until = std::time::Instant::now() + Duration::from_millis(500);
                while std::time::Instant::now() < until
                    && !settled_on(&self.snapshot(), slow.other())
                {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        }

        fn snapshot(&self) -> Vec<BackendEvent> {
            self.events.lock().expect("lock events").clone()
        }

        async fn wait_for<F>(&self, predicate: F) -> bool
        where
            F: Fn(&[BackendEvent]) -> bool,
        {
            tokio::time::timeout(EVENT_WAIT, async {
                loop {
                    // Created before the check, so that it also hears an event during the check.
                    let emitted = self.notify.notified();
                    if predicate(&self.snapshot()) {
                        return;
                    }
                    emitted.await;
                }
            })
            .await
            .is_ok()
        }
    }

    impl EventSink for CollectingSink {
        fn emit(&self, event: BackendEvent) {
            self.delay(&event);
            self.events.lock().expect("lock events").push(event);
            self.notify.notify_waiters();
        }
    }

    struct StubBackend {
        handoffs: AtomicUsize,
    }

    impl StubBackend {
        fn new() -> Self {
            Self {
                handoffs: AtomicUsize::new(0),
            }
        }
    }

    impl UpdaterStageBackend for StubBackend {
        fn stage(&self, _req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
            Err(PlatformError::UnsupportedPlatform("stub".to_owned()))
        }

        fn handoff(&self, _staged: &StagedUpdate, _relaunch: bool) -> Result<(), PlatformError> {
            self.handoffs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn temp_paths(tmp: &TempDir) -> DesktopPaths {
        let root = tmp.path();
        DesktopPaths::from_roots(
            root.join("config"),
            root.join("cache"),
            root.join("data"),
            root.join("instance"),
        )
    }

    #[tokio::test]
    async fn runtime_actor_handles_channel_switch_and_restart_handoff() {
        let tmp = TempDir::new().expect("tempdir");
        let paths = temp_paths(&tmp);

        // Seed persisted config with a connection and a pre-staged update receipt.
        let mut initial_cfg = PersistedConfig::default();
        let conn = SavedConnection::remote(
            "https://usine.example.com".to_owned(),
            Some("Prod".to_owned()),
        );
        initial_cfg.active_connection_id = Some(conn.id.clone());
        initial_cfg.connections.push(conn);
        initial_cfg.set_lane_folded("core/done".to_owned(), true);
        initial_cfg
            .save(&paths.config_file)
            .expect("save initial config");

        let staged_file = paths.updates_dir.join("Usine-0.11.0.app");
        std::fs::create_dir_all(&paths.updates_dir).expect("create updates dir");
        std::fs::write(&staged_file, b"staged-bundle").expect("write staged file");
        let receipt = StagedUpdate {
            version: "0.11.0".to_owned(),
            channel: "stable".to_owned(),
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned(),
            staged_path: staged_file,
            installed_path: PathBuf::from("/Applications/Usine.app"),
            staged_at: "2026-12-13T12:00:00Z".to_owned(),
            notes_url: Some("https://github.com/basaltbytes/usine/releases/tag/v0.11.0".to_owned()),
            needed_contract: None,
        };
        save_staged_receipt(&paths.updates_dir, &receipt).expect("save receipt");

        let backend = Arc::new(StubBackend::new());
        let sink = Arc::new(CollectingSink::new());
        let mut start_cfg = ActorStartConfig::new(
            crate::config::LaunchOptions::default(),
            Arc::clone(&sink) as Arc<dyn EventSink>,
            Arc::new(MemorySecretStore::persistent()),
        );
        start_cfg.paths_override = Some(paths.clone());
        start_cfg.updater_override = Some(UpdaterTestOverride {
            config: updater_config(&paths),
            backend: Arc::clone(&backend) as Arc<dyn UpdaterStageBackend>,
            startup_delay: None,
        });

        let handle = start_runtime_with_config(start_cfg);

        // 1. Initial snapshot restores pre-existing staged update as ReadyToRestart.
        let saw_ready = sink
            .wait_for(|events| {
                events.iter().any(|ev| {
                    matches!(
                        ev,
                        BackendEvent::UpdaterChanged(snap)
                            if matches!(&snap.status, UpdaterStatus::ReadyToRestart { version, .. } if version == "0.11.0")
                    )
                })
            })
            .await;
        assert!(saw_ready, "expected initial ReadyToRestart snapshot");

        // 2. Request and cancel channel switch without persisting.
        assert!(handle.send(AppCommand::RequestUpdateChannelSwitch(UpdateChannel::Next)));
        let saw_pending = sink
            .wait_for(|events| {
                events.iter().any(|ev| {
                    matches!(
                        ev,
                        BackendEvent::UpdaterChanged(snap)
                            if snap.pending_channel_switch == Some(UpdateChannel::Next)
                    )
                })
            })
            .await;
        assert!(saw_pending, "expected pending Next channel switch snapshot");

        assert!(handle.send(AppCommand::CancelUpdateChannelSwitch));
        let saw_canceled = sink
            .wait_for(|events| {
                events.iter().rev().find_map(|ev| match ev {
                    BackendEvent::UpdaterChanged(snap) => {
                        Some(snap.pending_channel_switch.is_none())
                    }
                    _ => None,
                }) == Some(true)
            })
            .await;
        assert!(saw_canceled, "expected pending switch cleared after cancel");
        assert_eq!(
            PersistedConfig::load(&paths.config_file)
                .expect("load config")
                .update_channel,
            None
        );

        // 3. RestartToUpdate invokes handoff and emits UpdaterRestartRequested.
        assert!(handle.send(AppCommand::RestartToUpdate));
        let saw_restart = sink
            .wait_for(|events| {
                events
                    .iter()
                    .any(|ev| matches!(ev, BackendEvent::UpdaterRestartRequested))
            })
            .await;
        assert!(saw_restart, "expected UpdaterRestartRequested event");
        assert_eq!(backend.handoffs.load(Ordering::SeqCst), 1);

        handle.shutdown_and_wait();
    }

    #[tokio::test]
    async fn runtime_actor_confirm_channel_switch_persists_channel_preserving_config() {
        let tmp = TempDir::new().expect("tempdir");
        let paths = temp_paths(&tmp);

        let mut initial_cfg = PersistedConfig::default();
        let conn = SavedConnection::remote(
            "https://usine.example.com".to_owned(),
            Some("Staging".to_owned()),
        );
        initial_cfg.active_connection_id = Some(conn.id.clone());
        initial_cfg.connections.push(conn);
        initial_cfg.set_lane_folded("core/done".to_owned(), true);
        initial_cfg
            .save(&paths.config_file)
            .expect("save initial config");

        let sink = Arc::new(CollectingSink::new());
        let mut start_cfg = ActorStartConfig::new(
            crate::config::LaunchOptions::default(),
            Arc::clone(&sink) as Arc<dyn EventSink>,
            Arc::new(MemorySecretStore::persistent()),
        );
        start_cfg.paths_override = Some(paths.clone());
        start_cfg.updater_override = Some(UpdaterTestOverride {
            config: updater_config(&paths),
            backend: Arc::new(StubBackend::new()),
            startup_delay: None,
        });

        let handle = start_runtime_with_config(start_cfg);

        assert!(
            sink.wait_for(|events| {
                events
                    .iter()
                    .any(|ev| matches!(ev, BackendEvent::UpdaterChanged(_)))
            })
            .await
        );

        assert!(handle.send(AppCommand::RequestUpdateChannelSwitch(UpdateChannel::Next)));
        assert!(
            sink.wait_for(|events| {
                events.iter().any(|ev| {
                    matches!(
                        ev,
                        BackendEvent::UpdaterChanged(snap)
                            if snap.pending_channel_switch == Some(UpdateChannel::Next)
                    )
                })
            })
            .await
        );

        assert!(handle.send(AppCommand::ConfirmUpdateChannelSwitch));
        assert!(
            sink.wait_for(|events| {
                events.iter().any(|ev| {
                    matches!(
                        ev,
                        BackendEvent::UpdaterChanged(snap)
                            if snap.active_channel == UpdateChannel::Next
                                && snap.pending_channel_switch.is_none()
                    )
                })
            })
            .await
        );

        let persisted = PersistedConfig::load(&paths.config_file).expect("reload config");
        assert_eq!(persisted.update_channel, Some(UpdateChannel::Next));
        assert_eq!(persisted.connections.len(), 1);
        assert_eq!(persisted.connections[0].name, "Staging");
        assert_eq!(persisted.folded_lanes.get("core/done"), Some(&true));

        handle.shutdown_and_wait();
    }

    fn updater_snapshots(
        events: &[BackendEvent],
    ) -> impl DoubleEndedIterator<Item = &UpdaterSnapshot> {
        events.iter().filter_map(|event| match event {
            BackendEvent::UpdaterChanged(snapshot) => Some(snapshot),
            _ => None,
        })
    }

    /// Starts the app on `channel`, saved in its file, where each check fails at once.
    fn start_on(
        tmp: &TempDir,
        channel: UpdateChannel,
    ) -> (RuntimeHandle, Arc<CollectingSink>, DesktopPaths) {
        let paths = temp_paths(tmp);
        let saved = PersistedConfig {
            update_channel: Some(channel),
            ..PersistedConfig::default()
        };
        saved.save(&paths.config_file).expect("save config");
        let sink = Arc::new(CollectingSink::new());
        let mut start_cfg = ActorStartConfig::new(
            crate::config::LaunchOptions::default(),
            Arc::clone(&sink) as Arc<dyn EventSink>,
            Arc::new(MemorySecretStore::persistent()),
        );
        start_cfg.paths_override = Some(paths.clone());
        start_cfg.updater_override = Some(UpdaterTestOverride {
            config: UpdaterConfig {
                initial_channel: channel,
                ..updater_config(&paths)
            },
            backend: Arc::new(StubBackend::new()),
            startup_delay: None,
        });
        (start_runtime_with_config(start_cfg), sink, paths)
    }

    /// Returns whether the app now follows `channel` and asked for its manifest.
    fn settled_on(events: &[BackendEvent], channel: UpdateChannel) -> bool {
        // The failed check names the manifest that it asked for.
        let manifest = format!("/{channel}.json");
        updater_snapshots(events).next_back().is_some_and(|last| {
            last.active_channel == channel
                && matches!(&last.status, UpdaterStatus::Error { message } if message.contains(&manifest))
        })
    }

    /// Catches a toggle that the saved file follows and the running app doesn't, and one that goes
    /// through, stays requested, or counts as made, when the file can't be saved.
    #[tokio::test]
    async fn a_toggle_moves_the_running_app_only_when_it_is_saved() {
        let (next, stable) = (UpdateChannel::Next, UpdateChannel::Stable);
        let tmp = TempDir::new().expect("tempdir");
        let (handle, sink, paths) = start_on(&tmp, stable);

        assert!(handle.send(AppCommand::ToggleUpdateChannel));
        assert!(sink.wait_for(|events| settled_on(events, next)).await);
        let saved = std::fs::read_to_string(&paths.config_file).expect("read config");
        assert!(saved.contains("\"next\""), "{saved}");

        std::fs::write(&paths.config_file, "{ \"update_channel\": ").expect("break config");
        assert!(handle.send(AppCommand::RequestUpdateChannelSwitch(stable)));
        let pending = |events: &[BackendEvent]| {
            updater_snapshots(events)
                .next_back()
                .and_then(|snapshot| snapshot.pending_channel_switch)
        };
        assert!(
            sink.wait_for(|events| pending(events) == Some(stable))
                .await
        );
        let from = sink.snapshot().len();
        assert!(handle.send(AppCommand::ToggleUpdateChannel));
        assert!(sink.wait_for(|events| pending(events).is_none()).await);
        let after = sink.snapshot().split_off(from);
        let failed = |event: &BackendEvent| {
            matches!(event, BackendEvent::ActionFinished { error: Some(_), .. })
        };
        assert!(after.iter().any(failed));
        assert!(updater_snapshots(&after).all(|snapshot| snapshot.active_channel == next));

        // A request that outlives the failed toggle would be saved by this confirmation, and the
        // next toggle would lead back to Pre-release.
        std::fs::write(&paths.config_file, &saved).expect("repair config");
        assert!(handle.send(AppCommand::ConfirmUpdateChannelSwitch));
        assert!(handle.send(AppCommand::ToggleUpdateChannel));
        assert!(sink.wait_for(|events| settled_on(events, stable)).await);
        handle.shutdown_and_wait();
        let config = PersistedConfig::load(&paths.config_file).expect("load config");
        assert_eq!(config.update_channel, Some(stable));
    }

    /// Catches a second press, before the app shows the result of the first one, that repeats it
    /// instead of undoing it, and a late snapshot of the first press that the app shows last.
    #[tokio::test]
    async fn two_quick_toggles_end_on_the_first_channel() {
        for first in [UpdateChannel::Stable, UpdateChannel::Next] {
            let tmp = TempDir::new().expect("tempdir");
            let (handle, sink, paths) = start_on(&tmp, first);
            *sink.slow_check.lock().expect("lock slow check") = Some(first.other());
            assert!(handle.send(AppCommand::ToggleUpdateChannel));
            let on_its_way = |_: &[BackendEvent]| {
                let slow_check = sink.slow_check.lock().expect("lock slow check");
                slow_check.is_none()
            };
            assert!(sink.wait_for(on_its_way).await, "{first}");
            assert!(handle.send(AppCommand::ToggleUpdateChannel));
            // Both checks are over once the slow snapshot and the failure of the last check, the
            // only one that isn't superseded, are delivered.
            let drained = |events: &[BackendEvent]| {
                let left = |snapshot: &UpdaterSnapshot| snapshot.active_channel != first;
                updater_snapshots(events).any(left)
                    && (1..=events.len()).any(|end| settled_on(&events[..end], first))
            };
            assert!(sink.wait_for(drained).await, "{first}");
            assert!(settled_on(&sink.snapshot(), first), "{first}");
            handle.shutdown_and_wait();
            let config = PersistedConfig::load(&paths.config_file).expect("load config");
            assert_eq!(config.update_channel, Some(first));
        }
    }

    /// Catches a switch that keeps the polling interval of the previous channel, and one that
    /// changes nothing but postpones the next check.
    #[tokio::test(start_paused = true)]
    async fn the_next_check_after_a_switch_follows_the_interval_of_the_new_channel() {
        let tmp = TempDir::new().expect("tempdir");
        let paths = temp_paths(&tmp);
        let sink = Arc::new(CollectingSink::new());
        let config = UpdaterConfig {
            // A refused address fails each check without a socket, which the paused clock would
            // not wait for.
            manifest_base_url: "http://refused.example".to_owned(),
            ..updater_config(&paths)
        };
        let intervals = [config.check_interval_next, config.check_interval_stable];
        let spec = UpdaterStartSpec {
            paths,
            persisted_channel: UpdateChannel::Stable,
            client_version: "0.10.0".to_owned(),
            headless: false,
            smoke_test: false,
            sink: Arc::clone(&sink) as Arc<dyn EventSink>,
            test_override: Some(UpdaterTestOverride {
                config,
                backend: Arc::new(StubBackend::new()),
                startup_delay: None,
            }),
        };
        let (commands, cmd_rx) = mpsc::unbounded_channel();
        let (_shutdown, shutdown_rx) = watch::channel(false);
        let updater = tokio::spawn(run_updater_loop(spec, cmd_rx, shutdown_rx));

        // Each check publishes its failure, and nothing else runs between two checks.
        let published = || sink.snapshot().len();
        let second = Duration::from_secs(1);
        for direct in [true, false] {
            for (target, interval) in [UpdateChannel::Next, UpdateChannel::Stable]
                .into_iter()
                .zip(intervals)
            {
                let switch = if direct {
                    vec![UpdaterCmd::SwitchChannel(target)]
                } else {
                    vec![
                        UpdaterCmd::RequestChannelSwitch(target),
                        UpdaterCmd::ConfirmChannelSwitch,
                    ]
                };
                for cmd in switch {
                    commands.send(cmd).expect("updater");
                }
                tokio::time::sleep(interval / 2).await;
                let switched = published();
                commands
                    .send(UpdaterCmd::SwitchChannel(target))
                    .expect("updater");
                tokio::time::sleep(interval / 2 - second).await;
                assert_eq!(published(), switched, "{target}, direct: {direct}: early");
                tokio::time::sleep(second * 2).await;
                assert!(published() > switched, "{target}, direct: {direct}: late");
            }
        }
        updater.abort();
    }

    #[tokio::test]
    async fn runtime_actor_suppresses_network_by_default_in_tests() {
        let tmp = TempDir::new().expect("tempdir");
        let paths = temp_paths(&tmp);

        let sink = Arc::new(CollectingSink::new());
        let mut start_cfg = ActorStartConfig::new(
            crate::config::LaunchOptions::default(),
            Arc::clone(&sink) as Arc<dyn EventSink>,
            Arc::new(MemorySecretStore::persistent()),
        );
        start_cfg.paths_override = Some(paths);

        let handle = start_runtime_with_config(start_cfg);
        let saw_disabled = sink
            .wait_for(|events| {
                events.iter().any(|ev| {
                    matches!(
                        ev,
                        BackendEvent::UpdaterChanged(snap)
                            if matches!(snap.status, UpdaterStatus::Disabled { .. })
                    )
                })
            })
            .await;
        assert!(
            saw_disabled,
            "default test actor must disable updater network checks via PolicyDecision::Headless"
        );
        handle.shutdown_and_wait();
    }
}
