//! Async Tokio updater controller orchestrating manifest polling, verified downloads, and handoff.

use std::collections::VecDeque;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use reqwest::Client;
use thiserror::Error;
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::config::{DesktopPaths, atomic_write};
use crate::updater::http::{
    MANIFEST_REQUEST_TIMEOUT, build_http_client, download_verified_bytes, read_bounded_bytes,
    stream_and_verify_to_file,
};
use crate::updater::machine::{
    Attempt, ConnectedInstance, DownloadStagePlan, MachineState, UpdaterEffect, UpdaterEvent, step,
};
use crate::updater::platform::{
    PlatformError, PlatformTarget, StageRequest, StagedUpdate, clear_staged_receipt, handoff_apply,
    load_staged_receipt, publish_staged_update, stage_archive,
};
use crate::updater::policy::{InstallSource, PolicyDecision, StartInputs, evaluate_start_policy};
use crate::updater::protocol::{
    InstallContext, MAX_MANIFEST_BYTES, allow_http_loopback_default, channel_manifest_url, decide,
    parse_manifest, resolve_manifest_base_url, rollout_bucket,
};
use crate::updater::snapshot::UpdaterSnapshot;
use crate::version_gate::{
    BUILD_CHANNEL, CLIENT_VERSION, LINUX_SIGNING_KEY_HEX, SIGNING_TEAM_ID, UpdateChannel,
    WINDOWS_PUBLISHER, default_update_channel,
};

/// Default background check interval on the `stable` channel (4 hours).
pub const DEFAULT_STABLE_CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);

/// Default background check interval on the `next` channel (15 minutes).
pub const DEFAULT_NEXT_CHECK_INTERVAL: Duration = Duration::from_secs(15 * 60);

const INSTALL_ID_FILE: &str = "install-id";

type SnapshotCallback = Arc<dyn Fn(UpdaterSnapshot) + Send + Sync>;

#[derive(Debug, Error)]
pub enum UpdaterError {
    #[error("failed to construct updater HTTP client: {0}")]
    HttpClient(#[source] reqwest::Error),
    #[error("no verified staged update is ready to apply")]
    StagedReceiptMissing,
    #[error(transparent)]
    Platform(#[from] PlatformError),
}

/// Platform staging and apply backend injectable for integration testing.
pub trait UpdaterStageBackend: Send + Sync {
    /// Prepares the files of an update. The service publishes the receipt, because a channel switch
    /// can supersede the update before this returns.
    fn stage(&self, req: &StageRequest) -> Result<StagedUpdate, PlatformError>;
    fn handoff(&self, staged: &StagedUpdate, relaunch: bool) -> Result<(), PlatformError>;
}

/// Default production backend delegating to [`crate::updater::platform`].
#[derive(Default)]
pub struct PlatformStageBackend;

impl UpdaterStageBackend for PlatformStageBackend {
    fn stage(&self, req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
        stage_archive(req)
    }

    fn handoff(&self, staged: &StagedUpdate, relaunch: bool) -> Result<(), PlatformError> {
        handoff_apply(staged, relaunch)
    }
}

/// Configuration for [`UpdaterService`].
#[derive(Clone, Debug)]
pub struct UpdaterConfig {
    pub manifest_base_url: String,
    pub initial_channel: UpdateChannel,
    pub updates_dir: PathBuf,
    pub build_channel: String,
    pub client_version: String,
    pub installed_sha256: Option<String>,
    pub install_source: InstallSource,
    pub policy: PolicyDecision,
    pub update_target: Option<String>,
    pub download_target: Option<String>,
    pub signature_target: Option<String>,
    pub rollout_bucket: u8,
    pub allow_http_loopback: bool,
    pub auto_download: bool,
    pub check_interval_stable: Duration,
    pub check_interval_next: Duration,
    pub signing_team_id: Option<String>,
    pub linux_signing_key_hex: Option<String>,
    pub windows_publisher: Option<String>,
    pub check_notarized: bool,
}

impl UpdaterConfig {
    /// Builds an [`UpdaterConfig`] from compile-time release metadata, runtime policy inputs,
    /// and platform directories.
    pub fn from_environment(
        paths: &DesktopPaths,
        persisted_channel: Option<UpdateChannel>,
        start_inputs: StartInputs,
    ) -> Self {
        let allow_http_loopback = allow_http_loopback_default();
        let initial_channel = persisted_channel.unwrap_or_else(default_update_channel);
        let install_source = crate::updater::platform::detect_install_source();
        let policy = evaluate_start_policy(start_inputs);
        let bucket = load_or_create_rollout_bucket(&paths.updates_dir);
        let signing_team_id = non_empty(SIGNING_TEAM_ID);
        let linux_signing_key_hex = non_empty(LINUX_SIGNING_KEY_HEX);
        let windows_publisher = non_empty(WINDOWS_PUBLISHER);
        let check_notarized = signing_team_id.is_some();

        Self {
            manifest_base_url: resolve_manifest_base_url(allow_http_loopback),
            initial_channel,
            updates_dir: paths.updates_dir.clone(),
            build_channel: BUILD_CHANNEL.to_owned(),
            client_version: CLIENT_VERSION.to_owned(),
            installed_sha256: None,
            install_source,
            policy,
            update_target: PlatformTarget::update_target().map(str::to_owned),
            download_target: PlatformTarget::download_target().map(str::to_owned),
            signature_target: PlatformTarget::signature_target().map(str::to_owned),
            rollout_bucket: bucket,
            allow_http_loopback,
            auto_download: true,
            check_interval_stable: DEFAULT_STABLE_CHECK_INTERVAL,
            check_interval_next: DEFAULT_NEXT_CHECK_INTERVAL,
            signing_team_id,
            linux_signing_key_hex,
            windows_publisher,
            check_notarized,
        }
    }

    /// Returns the polling cadence for `channel` (4 hours on `stable`, 15 minutes on `next`).
    pub const fn check_interval(&self, channel: UpdateChannel) -> Duration {
        match channel {
            UpdateChannel::Stable => self.check_interval_stable,
            UpdateChannel::Next => self.check_interval_next,
        }
    }
}

/// Loads or generates a stable per-installation rollout bucket (`0..100`) persisted under
/// `<updates_dir>/install-id`.
pub fn load_or_create_rollout_bucket(updates_dir: &Path) -> u8 {
    let path = updates_dir.join(INSTALL_ID_FILE);
    if let Ok(existing) = fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return rollout_bucket(trimmed);
        }
    }
    let generated = Uuid::new_v4().to_string();
    if let Err(err) = atomic_write(&path, generated.as_bytes()) {
        debug!(
            path = %path.display(),
            error = %err,
            "Failed to persist updater install ID; using ephemeral rollout bucket"
        );
    }
    rollout_bucket(&generated)
}

/// Async updater service managing manifest fetches, streaming verification, staging, and apply.
pub struct UpdaterService {
    config: UpdaterConfig,
    client: Client,
    /// Held while the saved receipt changes, so that the receipt always matches the state.
    state: Mutex<MachineState>,
    backend: Arc<dyn UpdaterStageBackend>,
    on_snapshot: Option<SnapshotCallback>,
    /// Held from the reading of a snapshot to its delivery, so that no older one arrives last.
    delivery: Mutex<()>,
}

impl UpdaterService {
    /// Creates an [`UpdaterService`] using the default OS-native staging and apply backend.
    pub fn new(config: UpdaterConfig) -> Result<Self, UpdaterError> {
        Self::with_backend(config, Arc::new(PlatformStageBackend))
    }

    /// Creates an [`UpdaterService`] with a custom [`UpdaterStageBackend`].
    pub fn with_backend(
        config: UpdaterConfig,
        backend: Arc<dyn UpdaterStageBackend>,
    ) -> Result<Self, UpdaterError> {
        let client = build_http_client(&config.client_version, config.allow_http_loopback)
            .map_err(UpdaterError::HttpClient)?;
        let mut machine = MachineState::new(
            config.client_version.clone(),
            config.build_channel.clone(),
            config.initial_channel,
            config.install_source.clone(),
            config.policy,
            config.auto_download,
        );

        let restored_staged = load_receipt_of_channel(&config.updates_dir, config.initial_channel)
            .filter(|receipt| {
                let differs_from_running = receipt.version != config.client_version
                    || receipt.channel != config.build_channel;
                differs_from_running && receipt.staged_path.exists()
            });
        if let Some(receipt) = restored_staged {
            let is_switch = receipt.channel != config.build_channel;
            machine.needed_contract = receipt.needed_contract;
            machine =
                machine.with_preexisting_staged(receipt.version, receipt.notes_url, is_switch);
        }

        debug!(
            channel = config.initial_channel.as_str(),
            policy = ?config.policy,
            install_summary = %config.install_source.summary(),
            "Initialized desktop updater service"
        );

        Ok(Self {
            config,
            client,
            state: Mutex::new(machine),
            backend,
            on_snapshot: None,
            delivery: Mutex::new(()),
        })
    }

    /// Registers a callback invoked whenever the updater emits a new [`UpdaterSnapshot`]. The calls
    /// don't overlap, and the callback must not call a method that emits a snapshot.
    pub fn with_on_snapshot<F>(mut self, callback: F) -> Self
    where
        F: Fn(UpdaterSnapshot) + Send + Sync + 'static,
    {
        self.on_snapshot = Some(Arc::new(callback));
        self
    }

    /// Returns the latest UI-facing [`UpdaterSnapshot`].
    pub fn snapshot(&self) -> UpdaterSnapshot {
        self.lock_state().snapshot()
    }

    /// Returns the currently active update channel.
    pub fn active_channel(&self) -> UpdateChannel {
        self.lock_state().active_channel
    }

    /// Returns the configured background check cadence for the active channel.
    pub fn check_interval(&self) -> Duration {
        self.config.check_interval(self.active_channel())
    }

    /// Runs a manual update check immediately and executes any resulting download/stage effects.
    pub async fn check_now(&self) -> UpdaterSnapshot {
        let effects = self.apply_event(UpdaterEvent::CheckRequested { manual: true });
        self.drive_effects(effects).await;
        self.snapshot()
    }

    /// Runs a background update check without flickering `ReadyToRestart` status if already staged.
    pub async fn check_background(&self) -> UpdaterSnapshot {
        let effects = self.apply_event(UpdaterEvent::CheckRequested { manual: false });
        self.drive_effects(effects).await;
        self.snapshot()
    }

    /// Downloads, verifies, and stages the currently available update when `auto_download` is off
    /// or after a retryable download failure.
    pub async fn download_and_stage(&self) -> UpdaterSnapshot {
        let effects = self.apply_event(UpdaterEvent::DownloadRequested);
        self.drive_effects(effects).await;
        self.snapshot()
    }

    /// Stages a pending channel switch awaiting explicit user confirmation.
    pub fn request_channel_switch(&self, target: UpdateChannel) -> UpdaterSnapshot {
        let effects = self.apply_event(UpdaterEvent::RequestChannelSwitch { target });
        self.run_sync_effects(effects);
        self.snapshot()
    }

    /// Cancels an unconfirmed channel switch request.
    pub fn cancel_channel_switch(&self) -> UpdaterSnapshot {
        let effects = self.apply_event(UpdaterEvent::CancelChannelSwitch);
        self.run_sync_effects(effects);
        self.snapshot()
    }

    /// Confirms the pending channel switch. As with [`Self::switch_channel`], the returned future
    /// only checks the manifest.
    pub fn confirm_channel_switch(
        self: Arc<Self>,
    ) -> impl Future<Output = UpdaterSnapshot> + Send + 'static {
        self.commit_switch(UpdaterEvent::ConfirmChannelSwitch)
    }

    /// Switches to `target` without a separate confirmation. The channel changes during the call,
    /// so switches take effect in the order of the calls. The returned future checks the manifest.
    pub fn switch_channel(
        self: Arc<Self>,
        target: UpdateChannel,
    ) -> impl Future<Output = UpdaterSnapshot> + Send + 'static {
        self.commit_switch(UpdaterEvent::SwitchChannel { target })
    }

    /// Takes into account which instance the app is connected to. As with
    /// [`Self::switch_channel`], calls take effect in their order. The returned future downloads an
    /// update that no longer waits for the instance.
    pub fn follow_instance(
        self: Arc<Self>,
        instance: Option<ConnectedInstance>,
    ) -> impl Future<Output = UpdaterSnapshot> + Send + 'static {
        let effects = self.apply_event(UpdaterEvent::InstanceChanged(instance));
        async move {
            self.drive_effects(effects).await;
            self.snapshot()
        }
    }

    fn commit_switch(
        self: Arc<Self>,
        event: UpdaterEvent,
    ) -> impl Future<Output = UpdaterSnapshot> + Send + 'static {
        let effects = {
            let mut state = self.lock_state();
            let effects = advance(&mut state, event);
            // Removes the receipt of the channel that was left.
            load_receipt_of_channel(&self.config.updates_dir, state.active_channel);
            effects
        };
        async move {
            self.drive_effects(effects).await;
            self.snapshot()
        }
    }

    /// Hands off the verified staged update to the platform apply-and-relaunch flow.
    ///
    /// Returns `Ok(true)` when the handoff started and the application should now shut down its
    /// managed server and exit cleanly, or `Ok(false)` if no update is in `ReadyToRestart`.
    pub async fn apply_and_restart(&self) -> Result<bool, UpdaterError> {
        let effects = self.apply_event(UpdaterEvent::ApplyRequested);
        let mut apply_request: Option<(Attempt, UpdateChannel, String)> = None;
        for effect in effects {
            match effect {
                UpdaterEffect::EmitSnapshot => self.emit_snapshot(),
                UpdaterEffect::ApplyAndRelaunch {
                    attempt,
                    channel,
                    version,
                } => {
                    apply_request = Some((attempt, channel, version));
                }
                _ => {}
            }
        }

        let Some((attempt, channel, expected_version)) = apply_request else {
            return Ok(false);
        };

        let staged = load_receipt_of_channel(&self.config.updates_dir, channel)
            .filter(|receipt| receipt.version == expected_version);

        let Some(staged) = staged else {
            let err_effects = self.apply_event(UpdaterEvent::ApplyFailed {
                attempt,
                message: "Staged update files are no longer available.".to_owned(),
            });
            self.run_sync_effects(err_effects);
            return Err(UpdaterError::StagedReceiptMissing);
        };

        let backend = Arc::clone(&self.backend);
        let staged_for_task = staged.clone();
        let handoff_result =
            tokio::task::spawn_blocking(move || backend.handoff(&staged_for_task, true))
                .await
                .map_err(|join_err| {
                    PlatformError::InvalidStagedUpdate(format!(
                        "update handoff task failed: {join_err}"
                    ))
                })
                .and_then(|res| res);

        match handoff_result {
            Ok(()) => {
                info!(
                    version = %staged.version,
                    "Update handoff initiated; app should exit cleanly to finish apply"
                );
                Ok(true)
            }
            Err(err) => {
                let err_effects = self.apply_event(UpdaterEvent::ApplyFailed {
                    attempt,
                    message: err.to_string(),
                });
                self.run_sync_effects(err_effects);
                Err(UpdaterError::Platform(err))
            }
        }
    }

    async fn drive_effects(&self, initial: Vec<UpdaterEffect>) {
        let mut queue = VecDeque::from(initial);
        while let Some(effect) = queue.pop_front() {
            match effect {
                UpdaterEffect::EmitSnapshot => self.emit_snapshot(),
                UpdaterEffect::FetchManifest { attempt, channel } => {
                    let next = self.execute_fetch_manifest(attempt, channel).await;
                    queue.extend(next);
                }
                UpdaterEffect::DownloadAndStage(plan) => {
                    let next = self.execute_download_and_stage(*plan).await;
                    queue.extend(next);
                }
                UpdaterEffect::ApplyAndRelaunch { .. } => {}
            }
        }
    }

    fn run_sync_effects(&self, effects: Vec<UpdaterEffect>) {
        for effect in effects {
            if effect == UpdaterEffect::EmitSnapshot {
                self.emit_snapshot();
            }
        }
    }

    async fn execute_fetch_manifest(
        &self,
        attempt: Attempt,
        channel: UpdateChannel,
    ) -> Vec<UpdaterEffect> {
        let manifest_url = match channel_manifest_url(
            &self.config.manifest_base_url,
            channel,
            self.config.allow_http_loopback,
        ) {
            Ok(url) => url,
            Err(err) => {
                return self.apply_event(UpdaterEvent::CheckFailed {
                    attempt,
                    message: err.to_string(),
                });
            }
        };

        let response = match self
            .client
            .get(&manifest_url)
            .timeout(MANIFEST_REQUEST_TIMEOUT)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                warn!(
                    url = %manifest_url,
                    error = %err,
                    "Failed to fetch desktop update manifest"
                );
                return self.apply_event(UpdaterEvent::CheckFailed {
                    attempt,
                    message: format!("Failed to reach update server: {err}"),
                });
            }
        };

        if !response.status().is_success() {
            return self.apply_event(UpdaterEvent::CheckFailed {
                attempt,
                message: format!("Update server returned HTTP {}", response.status()),
            });
        }

        let raw_bytes = match read_bounded_bytes(response, MAX_MANIFEST_BYTES as u64).await {
            Ok(bytes) => bytes,
            Err(message) => {
                return self.apply_event(UpdaterEvent::CheckFailed { attempt, message });
            }
        };

        let raw_text = match String::from_utf8(raw_bytes) {
            Ok(text) => text,
            Err(_) => {
                return self.apply_event(UpdaterEvent::CheckFailed {
                    attempt,
                    message: "Update manifest is not valid UTF-8".to_owned(),
                });
            }
        };

        let manifest =
            match parse_manifest(&raw_text, &manifest_url, self.config.allow_http_loopback) {
                Ok(manifest) => manifest,
                Err(err) => {
                    warn!(
                        url = %manifest_url,
                        error = %err,
                        "Rejected invalid desktop update manifest"
                    );
                    return self.apply_event(UpdaterEvent::CheckFailed {
                        attempt,
                        message: err.to_string(),
                    });
                }
            };

        let install_ctx = InstallContext {
            current_version: self.config.client_version.clone(),
            build_channel: self.config.build_channel.clone(),
            installed_sha256: self.config.installed_sha256.clone(),
            update_target: self.config.update_target.clone().unwrap_or_default(),
            download_target: self.config.download_target.clone(),
            install_source: self.config.install_source.clone(),
            rollout_bucket: self.config.rollout_bucket,
        };
        let decision = decide(&manifest, channel, &install_ctx);
        let signature_target = self
            .config
            .signature_target
            .as_deref()
            .and_then(|key| manifest.release.targets.get(key))
            .cloned();

        self.apply_event(UpdaterEvent::CheckFinished {
            attempt,
            checked_at: Utc::now().to_rfc3339(),
            decision,
            signature_target,
            needed_contract: manifest.release.needed_contract().map(str::to_owned),
        })
    }

    async fn execute_download_and_stage(&self, plan: DownloadStagePlan) -> Vec<UpdaterEffect> {
        let DownloadStagePlan {
            attempt,
            channel,
            version,
            target,
            signature_target,
            notes_url,
            is_channel_switch,
            needed_contract,
        } = plan;

        let downloads_dir = self.config.updates_dir.join("downloads");
        if let Err(err) = fs::create_dir_all(&downloads_dir) {
            return self.apply_event(UpdaterEvent::StageFailed {
                attempt,
                message: format!("Failed to create download directory: {err}"),
            });
        }

        let ext = archive_extension_from_url(&target.url);
        let part_path = downloads_dir.join(format!(
            ".download-{}-{}{ext}",
            version,
            Uuid::new_v4().simple()
        ));

        let download_res = stream_and_verify_to_file(
            &self.client,
            &target,
            &part_path,
            || self.current_attempt() == attempt,
            |downloaded_bytes, total_bytes| {
                let progress_effects = self.apply_event(UpdaterEvent::DownloadProgress {
                    attempt,
                    downloaded_bytes,
                    total_bytes,
                });
                self.run_sync_effects(progress_effects);
            },
        )
        .await;
        if let Err(message) = download_res {
            remove_file_best_effort(&part_path);
            return self.apply_event(UpdaterEvent::StageFailed { attempt, message });
        }

        if self.current_attempt() != attempt {
            remove_file_best_effort(&part_path);
            return Vec::new();
        }

        let verify_effects = self.apply_event(UpdaterEvent::VerificationStarted { attempt });
        self.run_sync_effects(verify_effects);

        let signature_bytes = match signature_target {
            Some(sig_target) => match download_verified_bytes(&self.client, &sig_target).await {
                Ok(bytes) => Some(bytes),
                Err(message) => {
                    remove_file_best_effort(&part_path);
                    return self.apply_event(UpdaterEvent::StageFailed { attempt, message });
                }
            },
            None => None,
        };

        if self.current_attempt() != attempt {
            remove_file_best_effort(&part_path);
            return Vec::new();
        }

        let stage_req = StageRequest {
            archive_path: part_path.clone(),
            signature_bytes,
            version: version.clone(),
            channel: channel.as_str().to_owned(),
            sha256: target.sha256.clone(),
            notes_url: notes_url.clone(),
            needed_contract,
            signing_team_id: self.config.signing_team_id.clone(),
            linux_signing_key_hex: self.config.linux_signing_key_hex.clone(),
            windows_publisher: self.config.windows_publisher.clone(),
            check_notarized: self.config.check_notarized,
        };

        let backend = Arc::clone(&self.backend);
        let stage_res = tokio::task::spawn_blocking(move || backend.stage(&stage_req)).await;
        remove_file_best_effort(&part_path);

        match stage_res {
            Ok(Ok(receipt)) => {
                let mut state = self.lock_state();
                if state.attempt != attempt {
                    info!(
                        version = %version,
                        staged_channel = channel.as_str(),
                        channel = state.active_channel.as_str(),
                        "Discarded an update that was superseded while it was staged"
                    );
                    return Vec::new();
                }
                let event = match publish_staged_update(&self.config.updates_dir, &receipt) {
                    Ok(()) => UpdaterEvent::StageFinished {
                        attempt,
                        version,
                        notes_url,
                        is_channel_switch,
                    },
                    Err(err) => UpdaterEvent::StageFailed {
                        attempt,
                        message: err.to_string(),
                    },
                };
                advance(&mut state, event)
            }
            Ok(Err(err)) => self.apply_event(UpdaterEvent::StageFailed {
                attempt,
                message: err.to_string(),
            }),
            Err(join_err) => self.apply_event(UpdaterEvent::StageFailed {
                attempt,
                message: format!("Update staging task failed: {join_err}"),
            }),
        }
    }

    fn apply_event(&self, event: UpdaterEvent) -> Vec<UpdaterEffect> {
        advance(&mut self.lock_state(), event)
    }

    fn current_attempt(&self) -> Attempt {
        self.lock_state().attempt
    }

    fn emit_snapshot(&self) {
        if let Some(cb) = &self.on_snapshot {
            let _delivery = lock(&self.delivery);
            cb(self.snapshot());
        }
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, MachineState> {
        lock(&self.state)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

fn advance(state: &mut MachineState, event: UpdaterEvent) -> Vec<UpdaterEffect> {
    let (next, effects) = step(state.clone(), event);
    if next.is_held() != state.is_held() {
        info!(
            held = next.is_held(),
            status = ?next.status,
            instance = ?next.instance,
            needed_contract = ?next.needed_contract,
            "Checked whether the update waits for an upgrade of the instance"
        );
    }
    *state = next;
    effects
}

/// Loads the saved receipt of an update that `channel` staged. Removes the receipt of another
/// channel, so that no later launch offers it.
fn load_receipt_of_channel(updates_dir: &Path, channel: UpdateChannel) -> Option<StagedUpdate> {
    let receipt = load_staged_receipt(updates_dir)?;
    if receipt.channel == channel.as_str() {
        return Some(receipt);
    }
    info!(
        version = %receipt.version,
        staged_channel = %receipt.channel,
        channel = channel.as_str(),
        "Discarded an update staged on another channel"
    );
    clear_staged_receipt(updates_dir);
    None
}

fn archive_extension_from_url(url: &str) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url);
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".tar.gz") {
        ".tar.gz"
    } else if lower.ends_with(".tgz") {
        ".tgz"
    } else if lower.ends_with(".zip") {
        ".zip"
    } else if lower.ends_with(".exe") {
        ".exe"
    } else if lower.ends_with(".appimage") {
        ".AppImage"
    } else {
        ".part"
    }
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

fn remove_file_best_effort(path: &Path) {
    if let Err(err) = fs::remove_file(path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        debug!(path = %path.display(), error = %err, "Failed to remove temp download file");
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::EVENT_WAIT;
    use crate::updater::platform::save_staged_receipt;
    use crate::updater::snapshot::UpdaterStatus;
    use crate::updater::verify::sha256_hex;

    use super::*;

    struct RecordingStageBackend {
        staged_calls: AtomicUsize,
        /// The versions that were handed off.
        installed: Mutex<Vec<String>>,
    }

    impl RecordingStageBackend {
        fn new() -> Self {
            Self {
                staged_calls: AtomicUsize::new(0),
                installed: Mutex::new(Vec::new()),
            }
        }

        fn installed(&self) -> Vec<String> {
            self.installed.lock().expect("lock").clone()
        }
    }

    impl UpdaterStageBackend for RecordingStageBackend {
        fn stage(&self, req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
            self.staged_calls.fetch_add(1, Ordering::SeqCst);
            let staged_path = req
                .archive_path
                .with_file_name(format!("staged-{}.bin", req.version));
            fs::copy(&req.archive_path, &staged_path).map_err(|source| PlatformError::Io {
                path: staged_path.clone(),
                source,
            })?;
            Ok(StagedUpdate {
                version: req.version.clone(),
                channel: req.channel.clone(),
                sha256: req.sha256.clone(),
                staged_path,
                installed_path: req.archive_path.with_file_name("installed.bin"),
                staged_at: "2026-12-13T12:00:00Z".to_owned(),
                notes_url: req.notes_url.clone(),
                needed_contract: req.needed_contract.clone(),
            })
        }

        fn handoff(&self, staged: &StagedUpdate, _relaunch: bool) -> Result<(), PlatformError> {
            let version = staged.version.clone();
            self.installed.lock().expect("lock").push(version);
            Ok(())
        }
    }

    type MockRoutes = Arc<Mutex<HashMap<String, (u16, String, Vec<u8>)>>>;

    async fn spawn_mock_release_server(
        routes: MockRoutes,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let base_url = format!("http://127.0.0.1:{}", addr.port());

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let routes = Arc::clone(&routes);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req
                        .lines()
                        .next()
                        .and_then(|line| line.split_whitespace().nth(1))
                        .unwrap_or("/")
                        .to_owned();

                    let entry = routes.lock().expect("routes lock").get(&path).cloned();
                    let (status, content_type, body) = match entry {
                        Some(found) => found,
                        None => (404, "text/plain".to_owned(), b"not found".to_vec()),
                    };
                    let header = format!(
                        "HTTP/1.1 {status} OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    if socket.write_all(header.as_bytes()).await.is_ok()
                        && socket.write_all(&body).await.is_ok()
                    {
                        drop(socket.shutdown().await);
                    }
                });
            }
        });

        (base_url, handle)
    }

    fn manifest_json(
        channel: &str,
        version: &str,
        artifact_path: &str,
        size: u64,
        sha: &str,
    ) -> Vec<u8> {
        format!(
            r#"{{
              "schema": 1,
              "app": "usine",
              "artifact": "desktop",
              "channel": "{channel}",
              "release": {{
                "version": "{version}",
                "published_at": "2026-12-13T12:00:00Z",
                "notes_url": "https://github.com/basaltbytes/usine/releases/tag/desktop-v{version}",
                "rollout_percent": 100,
                "required": false,
                "targets": {{
                  "macos-arm64": {{
                    "url": "{artifact_path}",
                    "size": {size},
                    "sha256": "{sha}"
                  }}
                }},
                "distributions": [{{ "kind": "direct" }}]
              }}
            }}"#
        )
        .into_bytes()
    }

    fn test_config(
        base_url: String,
        updates_dir: PathBuf,
        version: &str,
        channel: UpdateChannel,
    ) -> UpdaterConfig {
        UpdaterConfig {
            manifest_base_url: base_url,
            initial_channel: channel,
            updates_dir,
            build_channel: channel.as_str().to_owned(),
            client_version: version.to_owned(),
            installed_sha256: None,
            install_source: InstallSource::DirectAutoUpdate,
            policy: PolicyDecision::Allowed,
            update_target: Some("macos-arm64".to_owned()),
            download_target: None,
            signature_target: None,
            rollout_bucket: 10,
            allow_http_loopback: true,
            auto_download: true,
            check_interval_stable: DEFAULT_STABLE_CHECK_INTERVAL,
            check_interval_next: DEFAULT_NEXT_CHECK_INTERVAL,
            signing_team_id: None,
            linux_signing_key_hex: None,
            windows_publisher: None,
            check_notarized: false,
        }
    }

    /// Catches a switch that shows the old channel, or a confirmation, until the server answers.
    #[tokio::test]
    async fn switch_channel_shows_the_new_channel_before_the_manifest_arrives() {
        let tmp = TempDir::new().expect("tempdir");
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&seen);
        let service = UpdaterService::with_backend(
            test_config(
                "http://127.0.0.1:1".to_owned(),
                tmp.path().join("updates"),
                "0.10.0",
                UpdateChannel::Stable,
            ),
            Arc::new(RecordingStageBackend::new()) as Arc<dyn UpdaterStageBackend>,
        )
        .expect("service")
        .with_on_snapshot(move |snapshot| record.lock().expect("lock").push(snapshot));

        Arc::new(service).switch_channel(UpdateChannel::Next).await;

        let seen = seen.lock().expect("lock");
        let first = seen.first().expect("snapshot");
        assert_eq!(first.active_channel, UpdateChannel::Next);
        assert_eq!(first.status, UpdaterStatus::Checking);
        assert!(seen.iter().all(|s| s.pending_channel_switch.is_none()));
    }

    const STABLE_VERSION: &str = "0.10.0";
    const NEXT_VERSION: &str = "0.11.0-next.1";

    fn offer(routes: &MockRoutes, channel: UpdateChannel, version: &str) {
        let archive = b"usine-archive";
        let size = archive.len() as u64;
        let sha = sha256_hex(archive);
        let manifest = manifest_json(channel.as_str(), version, "usine.zip", size, &sha);
        let mut routes = routes.lock().expect("routes lock");
        routes.insert(
            "/usine.zip".to_owned(),
            (200, "application/zip".to_owned(), archive.to_vec()),
        );
        routes.insert(
            format!("/{channel}.json"),
            (200, "application/json".to_owned(), manifest),
        );
    }

    /// Stable offers [`STABLE_VERSION`], and Next offers [`NEXT_VERSION`].
    async fn spawn_release_server() -> (String, MockRoutes, tokio::task::JoinHandle<()>) {
        let routes = MockRoutes::default();
        offer(&routes, UpdateChannel::Stable, STABLE_VERSION);
        offer(&routes, UpdateChannel::Next, NEXT_VERSION);
        let (base_url, server) = spawn_mock_release_server(Arc::clone(&routes)).await;
        (base_url, routes, server)
    }

    /// Starts the build `version` of the channel `build`, with the channel `selected`.
    fn launch(
        base_url: &str,
        updates_dir: &Path,
        backend: Arc<dyn UpdaterStageBackend>,
        (version, build): (&str, UpdateChannel),
        selected: UpdateChannel,
    ) -> Arc<UpdaterService> {
        let config = UpdaterConfig {
            initial_channel: selected,
            ..test_config(base_url.to_owned(), updates_dir.to_owned(), version, build)
        };
        Arc::new(UpdaterService::with_backend(config, backend).expect("service"))
    }

    /// The version that **Restart to update** offers.
    fn ready(snapshot: &UpdaterSnapshot) -> Option<&str> {
        match &snapshot.status {
            UpdaterStatus::ReadyToRestart { version, .. } => Some(version),
            _ => None,
        }
    }

    /// Catches a pre-release that the app installs after the operator went back to Stable.
    #[tokio::test]
    async fn an_update_of_the_channel_left_behind_is_never_installed() {
        let (next, stable) = (UpdateChannel::Next, UpdateChannel::Stable);
        let tmp = TempDir::new().expect("tempdir");
        let (base_url, _routes, server) = spawn_release_server().await;
        let backend = Arc::new(RecordingStageBackend::new());
        let build = (STABLE_VERSION, stable);
        let start = || launch(&base_url, tmp.path(), backend.clone(), build, stable);

        let service = start();
        let on_next = Arc::clone(&service).switch_channel(next).await;
        assert_eq!(ready(&on_next), Some(NEXT_VERSION));
        let pre_release = load_staged_receipt(tmp.path()).expect("receipt");

        let on_stable = Arc::clone(&service).switch_channel(stable).await;
        assert_eq!(on_stable.status, UpdaterStatus::UpToDate);
        assert_eq!(load_staged_receipt(tmp.path()), None);

        // The app can quit after it saves the channel and before it discards the update.
        save_staged_receipt(tmp.path(), &pre_release).expect("save");
        let relaunched = start();
        assert_eq!(relaunched.snapshot().status, UpdaterStatus::Idle);
        assert!(!relaunched.apply_and_restart().await.expect("apply"));
        assert_eq!(backend.installed(), [""; 0]);
        server.abort();
    }

    /// Catches a relaunch that looks for the update of the installed build's channel, and drops the
    /// one that the operator switched to.
    #[tokio::test]
    async fn an_update_of_the_selected_channel_is_installed_after_a_relaunch() {
        let (next, stable) = (UpdateChannel::Next, UpdateChannel::Stable);
        let (base_url, _routes, server) = spawn_release_server().await;
        for (build, selected, version) in [
            ((STABLE_VERSION, stable), next, NEXT_VERSION),
            ((NEXT_VERSION, next), stable, STABLE_VERSION),
        ] {
            let tmp = TempDir::new().expect("tempdir");
            let backend = Arc::new(RecordingStageBackend::new());
            let start = |channel| launch(&base_url, tmp.path(), backend.clone(), build, channel);
            let switched = start(build.1).switch_channel(selected).await;
            assert_eq!(ready(&switched), Some(version));

            let relaunched = start(selected);
            assert_eq!(ready(&relaunched.snapshot()), Some(version));
            assert!(relaunched.apply_and_restart().await.expect("apply"));
            assert_eq!(backend.installed(), [version]);
        }
        server.abort();
    }

    /// Catches a relaunch that asks for a restart into an update that waits for the instance.
    #[tokio::test]
    async fn a_staged_update_still_waits_for_the_instance_after_a_relaunch() {
        let next = UpdateChannel::Next;
        let tmp = TempDir::new().expect("tempdir");
        let receipt = StagedUpdate {
            version: NEXT_VERSION.to_owned(),
            channel: next.as_str().to_owned(),
            sha256: "0".repeat(64),
            staged_path: tmp.path().to_owned(),
            installed_path: tmp.path().to_owned(),
            staged_at: "2026-12-13T12:00:00Z".to_owned(),
            notes_url: None,
            needed_contract: Some("fedcba9876543210".to_owned()),
        };
        save_staged_receipt(tmp.path(), &receipt).expect("save");
        let backend = Arc::new(RecordingStageBackend::new());
        let build = (STABLE_VERSION, UpdateChannel::Stable);
        let service = launch("http://127.0.0.1:1", tmp.path(), backend, build, next);
        assert!(!service.snapshot().held);
        let contract = Some("0123456789abcdef".to_owned());
        let snapshot = Arc::clone(&service)
            .follow_instance(Some(ConnectedInstance { contract }))
            .await;
        assert_eq!(ready(&snapshot), Some(NEXT_VERSION));
        assert!(snapshot.held);
    }

    /// Catches a restart that installs another version than the one that the app offers.
    #[tokio::test]
    async fn a_restart_never_installs_a_version_that_the_app_does_not_offer() {
        let next = UpdateChannel::Next;
        let tmp = TempDir::new().expect("tempdir");
        let (base_url, routes, server) = spawn_release_server().await;
        let backend = Arc::new(RecordingStageBackend::new());
        let build = ("0.11.0-next.0", next);
        let start = || launch(&base_url, tmp.path(), backend.clone(), build, next);

        let (current, other) = (start(), start());
        offer(&routes, next, "0.11.0-next.2");
        assert_eq!(ready(&current.check_now().await), Some("0.11.0-next.2"));
        // Another process of the app shares the directory, and stages the obsolete release.
        offer(&routes, next, NEXT_VERSION);
        assert_eq!(ready(&other.check_now().await), Some(NEXT_VERSION));

        assert!(matches!(
            current.apply_and_restart().await,
            Err(UpdaterError::StagedReceiptMissing)
        ));
        assert_eq!(backend.installed(), [""; 0]);
        server.abort();
    }

    /// Stages like [`RecordingStageBackend`], and holds a pre-release until the test releases it.
    struct HeldStageBackend {
        started: tokio::sync::Notify,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
        inner: RecordingStageBackend,
    }

    impl UpdaterStageBackend for HeldStageBackend {
        fn stage(&self, req: &StageRequest) -> Result<StagedUpdate, PlatformError> {
            if req.channel == "next" {
                self.started.notify_one();
                let release = self.release.lock().expect("lock");
                release.recv_timeout(EVENT_WAIT).expect("release");
            }
            self.inner.stage(req)
        }

        fn handoff(&self, staged: &StagedUpdate, relaunch: bool) -> Result<(), PlatformError> {
            self.inner.handoff(staged, relaunch)
        }
    }

    /// Catches a pre-release that finishes staging after the operator went back to Stable, and
    /// replaces or removes the stable update that is ready.
    #[tokio::test]
    async fn a_staging_that_outlasts_a_channel_switch_keeps_the_ready_update() {
        let stable = UpdateChannel::Stable;
        let tmp = TempDir::new().expect("tempdir");
        let (base_url, _routes, server) = spawn_release_server().await;
        let (release, held) = std::sync::mpsc::channel();
        let backend = Arc::new(HeldStageBackend {
            started: tokio::sync::Notify::new(),
            release: Mutex::new(held),
            inner: RecordingStageBackend::new(),
        });
        let build = ("0.9.9", stable);
        let start = || launch(&base_url, tmp.path(), backend.clone(), build, stable);
        let service = start();

        let next = Arc::clone(&service).switch_channel(UpdateChannel::Next);
        let mut staging = tokio::spawn(tokio::time::timeout(EVENT_WAIT, next));
        tokio::select! {
            () = backend.started.notified() => {}
            ended = &mut staging => panic!("ended before it staged: {ended:?}"),
        }
        let on_stable = Arc::clone(&service).switch_channel(stable).await;
        assert_eq!(ready(&on_stable), Some(STABLE_VERSION));
        release.send(()).expect("backend");
        let last = staging.await.expect("staging").expect("in time");

        assert_eq!(backend.inner.staged_calls.load(Ordering::SeqCst), 2);
        assert_eq!(ready(&last), Some(STABLE_VERSION));
        let relaunched = start();
        assert_eq!(ready(&relaunched.snapshot()), Some(STABLE_VERSION));
        assert!(relaunched.apply_and_restart().await.expect("apply"));
        assert_eq!(backend.inner.installed(), [STABLE_VERSION]);
        server.abort();
    }

    /// Catches a switch that stays in **Checking** when the server accepts the request and never
    /// answers, and one that can't be checked again afterwards.
    #[tokio::test]
    async fn a_switch_whose_manifest_never_arrives_ends_in_an_error_that_can_be_retried() {
        let tmp = TempDir::new().expect("tempdir");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://{}", listener.local_addr().expect("local addr"));
        let stable = UpdateChannel::Stable;
        let backend = Arc::new(RecordingStageBackend::new());
        let build = (STABLE_VERSION, stable);
        let service = launch(&base_url, tmp.path(), backend, build, stable);
        let requested = || async {
            let mut buf = [0u8; 4096];
            let (mut socket, _) = listener.accept().await.expect("accept");
            let read = socket.read(&mut buf).await.expect("request");
            let request = String::from_utf8_lossy(&buf[..read]).into_owned();
            assert!(request.starts_with("GET /next.json"), "{request}");
            socket
        };

        let switch = tokio::spawn(Arc::clone(&service).switch_channel(UpdateChannel::Next));
        let _held = tokio::time::timeout(EVENT_WAIT, requested())
            .await
            .expect("first request");
        assert_eq!(service.snapshot().status, UpdaterStatus::Checking);
        // The paused clock jumps to the next deadline, and nothing but a deadline ends the wait.
        tokio::time::pause();
        let ended = tokio::time::timeout(MANIFEST_REQUEST_TIMEOUT * 2, switch).await;
        tokio::time::resume();
        let snapshot = ended.expect("the check stops waiting").expect("switch");
        assert_eq!(snapshot.active_channel, UpdateChannel::Next);
        assert!(matches!(snapshot.status, UpdaterStatus::Error { .. }));

        let retry = tokio::spawn(async move { service.check_now().await });
        tokio::time::timeout(EVENT_WAIT, requested())
            .await
            .expect("second request");
        retry.abort();
    }

    /// Catches two quick switches that end on the first channel, because their checks run on
    /// different threads and the second one starts first.
    #[tokio::test]
    async fn the_last_of_two_switches_wins_whichever_check_starts_first() {
        let tmp = TempDir::new().expect("tempdir");
        let backend = Arc::new(RecordingStageBackend::new());
        let (base_url, stable) = ("http://127.0.0.1:1", UpdateChannel::Stable);
        let build = (STABLE_VERSION, stable);
        let service = launch(base_url, tmp.path(), backend, build, stable);
        let first = Arc::clone(&service).switch_channel(UpdateChannel::Next);
        let second = Arc::clone(&service).switch_channel(UpdateChannel::Stable);
        second.await;
        first.await;
        assert_eq!(service.active_channel(), UpdateChannel::Stable);
    }

    #[tokio::test]
    async fn end_to_end_loopback_check_channel_switch_tamper_rejection_and_rollback() {
        let tmp = TempDir::new().expect("temp dir");
        let stable_bytes = b"usine-0.10.0-stable-archive".to_vec();
        let stable_sha = sha256_hex(&stable_bytes);
        let next_bytes = b"usine-0.11.0-next.1-archive-payload".to_vec();
        let next_sha = sha256_hex(&next_bytes);
        let mut tampered_bytes = next_bytes.clone();
        tampered_bytes[0] ^= 0xff;

        let routes = Arc::new(Mutex::new(HashMap::new()));
        {
            let mut map = routes.lock().expect("routes lock");
            map.insert(
                "/stable.json".to_owned(),
                (
                    200,
                    "application/json".to_owned(),
                    manifest_json(
                        "stable",
                        "0.10.0",
                        "artifacts/stable-0.10.0.zip",
                        stable_bytes.len() as u64,
                        &stable_sha,
                    ),
                ),
            );
            map.insert(
                "/next.json".to_owned(),
                (
                    200,
                    "application/json".to_owned(),
                    manifest_json(
                        "next",
                        "0.11.0-next.1",
                        "artifacts/next-0.11.0-next.1.zip",
                        next_bytes.len() as u64,
                        &next_sha,
                    ),
                ),
            );
            map.insert(
                "/artifacts/stable-0.10.0.zip".to_owned(),
                (200, "application/zip".to_owned(), stable_bytes.clone()),
            );
            map.insert(
                "/artifacts/next-0.11.0-next.1.zip".to_owned(),
                (200, "application/zip".to_owned(), next_bytes.clone()),
            );
            map.insert(
                "/artifacts/tampered.zip".to_owned(),
                (200, "application/zip".to_owned(), tampered_bytes),
            );
        }

        let (base_url, server_handle) = spawn_mock_release_server(Arc::clone(&routes)).await;

        // 1. Start on 0.10.0 stable -> UpToDate, check interval is 4 hours.
        let backend = Arc::new(RecordingStageBackend::new());
        let seen_snapshots = Arc::new(Mutex::new(Vec::new()));
        let snapshots_clone = Arc::clone(&seen_snapshots);

        let service = UpdaterService::with_backend(
            test_config(
                base_url.clone(),
                tmp.path().join("updates-1"),
                "0.10.0",
                UpdateChannel::Stable,
            ),
            Arc::clone(&backend) as Arc<dyn UpdaterStageBackend>,
        )
        .expect("service")
        .with_on_snapshot(move |snap| {
            snapshots_clone.lock().expect("lock").push(snap.status);
        });
        let service = Arc::new(service);

        assert_eq!(service.check_interval(), DEFAULT_STABLE_CHECK_INTERVAL);
        let snap = service.check_now().await;
        assert_eq!(snap.status, UpdaterStatus::UpToDate);
        assert_eq!(backend.staged_calls.load(Ordering::SeqCst), 0);

        // 2. Request switch to Next -> requires confirmation before fetching.
        let pending = service.request_channel_switch(UpdateChannel::Next);
        assert_eq!(pending.pending_channel_switch, Some(UpdateChannel::Next));
        assert_eq!(pending.active_channel, UpdateChannel::Stable);

        // 3. Confirm switch -> downloads & verifies 0.11.0-next.1, reaches ReadyToRestart.
        let ready = Arc::clone(&service).confirm_channel_switch().await;
        assert_eq!(ready.active_channel, UpdateChannel::Next);
        assert_eq!(service.check_interval(), DEFAULT_NEXT_CHECK_INTERVAL);
        assert_eq!(
            ready.status,
            UpdaterStatus::ReadyToRestart {
                version: "0.11.0-next.1".to_owned(),
                notes_url: Some(
                    "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.11.0-next.1"
                        .to_owned()
                ),
                is_channel_switch: true,
            }
        );
        assert_eq!(backend.staged_calls.load(Ordering::SeqCst), 1);

        // 4. apply_and_restart triggers handoff and signals clean exit.
        let should_quit = service.apply_and_restart().await.expect("apply handoff");
        assert!(should_quit);
        assert_eq!(backend.installed(), ["0.11.0-next.1"]);

        // 5. Tamper test: server returns tampered bytes for next.json -> SHA-256 fails closed, never stages!
        routes.lock().expect("routes lock").insert(
            "/next.json".to_owned(),
            (
                200,
                "application/json".to_owned(),
                manifest_json(
                    "next",
                    "0.11.0-next.2",
                    "artifacts/tampered.zip",
                    next_bytes.len() as u64,
                    &next_sha,
                ),
            ),
        );
        let tamper_backend = Arc::new(RecordingStageBackend::new());
        let tamper_svc = UpdaterService::with_backend(
            test_config(
                base_url.clone(),
                tmp.path().join("updates-tamper"),
                "0.10.0",
                UpdateChannel::Next,
            ),
            Arc::clone(&tamper_backend) as Arc<dyn UpdaterStageBackend>,
        )
        .expect("tamper service");
        let tamper_snap = tamper_svc.check_now().await;
        assert!(matches!(
            tamper_snap.status,
            UpdaterStatus::Error { ref message } if message.contains("SHA-256 mismatch")
        ));
        assert_eq!(tamper_backend.staged_calls.load(Ordering::SeqCst), 0);

        // 6. Rollback test: running 0.11.0-next.1 on Next -> confirm switch back to Stable (0.10.0).
        let rollback_backend = Arc::new(RecordingStageBackend::new());
        let rollback_svc = UpdaterService::with_backend(
            test_config(
                base_url,
                tmp.path().join("updates-rollback"),
                "0.11.0-next.1",
                UpdateChannel::Next,
            ),
            Arc::clone(&rollback_backend) as Arc<dyn UpdaterStageBackend>,
        )
        .expect("rollback service");
        let pending_rb = rollback_svc.request_channel_switch(UpdateChannel::Stable);
        assert_eq!(
            pending_rb.pending_channel_switch,
            Some(UpdateChannel::Stable)
        );
        let rolled_back = Arc::new(rollback_svc).confirm_channel_switch().await;
        assert_eq!(
            rolled_back.status,
            UpdaterStatus::ReadyToRestart {
                version: "0.10.0".to_owned(),
                notes_url: Some(
                    "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.10.0".to_owned()
                ),
                is_channel_switch: true,
            }
        );
        assert_eq!(rollback_backend.staged_calls.load(Ordering::SeqCst), 1);

        server_handle.abort();
    }
}
